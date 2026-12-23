// The egress proxy of IsolationMode.Container (software-factory#7). It runs in a container of its
// own, the only way out of the session container's internal network, as `node /egress-proxy.ts` on
// a stock Node image (Node strips the types: erasable syntax only, node: imports only, no
// node_modules). It speaks HTTP CONNECT only (the model APIs are HTTPS) and lets a tunnel through
// when, and only when:
//   - the port is an allowed one (443 by default);
//   - the host is a name on the allowlist exactly (a `*.example.com` entry matches its subdomains,
//     not the name itself); an IP literal never;
//   - every address the name resolves to is public: loopback, private, link-local (the cloud
//     metadata 169.254.169.254 among them), CGNAT, unique-local, multicast and unspecified
//     addresses are refused unless EGRESS_ALLOW_PRIVATE=1 says so explicitly.
//   - the first bytes through the tunnel are a TLS ClientHello whose server name (SNI) is the
//     CONNECT host: no plain bytes, no SNI that differs from the line the proxy checked, no
//     encrypted ClientHello (ECH, ESNI: its readable server name is only a cover name).
// The tunnel connects to the address that was checked, never to the name again (no DNS rebinding).
// What it cannot see: the HTTP Host header inside the TLS session. A server that routes on it
// (domain fronting on a shared front end) could be asked for another site under an allowed name.
// Settings, all from the environment: EGRESS_ALLOW_HOSTS (comma-separated, required),
// EGRESS_ALLOW_PORTS (default "443"), EGRESS_ALLOW_PRIVATE ("1" or unset), EGRESS_LISTEN_PORT
// (default 3128).
import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { fileURLToPath } from "node:url";

export interface EgressSettings {
  readonly hosts: readonly string[];
  readonly ports: readonly number[];
  readonly listenPort: number;
  readonly allowPrivate: boolean;
}

export type Verdict =
  | { readonly allowed: true; readonly address: string }
  | { readonly allowed: false; readonly reason: string };

/** Every address of a name. */
export type Resolve = (name: string) => Promise<readonly string[]>;

const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65_535;

/** Lower-cased, without IPv6 brackets or a trailing dot. */
export function normalizeHost(host: string): string {
  let name = host.trim().toLowerCase();
  if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
  while (name.endsWith(".")) name = name.slice(0, -1);
  return name;
}

/** The proxy's settings from its environment; throws on a setting it cannot use. */
export function settingsOf(env: Readonly<Record<string, string | undefined>>): EgressSettings {
  const hosts = (env["EGRESS_ALLOW_HOSTS"] ?? "")
    .split(",")
    .map(normalizeHost)
    .filter((host) => host !== "");
  if (hosts.length === 0) throw new Error("EGRESS_ALLOW_HOSTS is empty: nothing could be reached");
  const ports = (env["EGRESS_ALLOW_PORTS"] ?? "443").split(",").map((port) => Number(port.trim()));
  if (!ports.every(isPort)) {
    throw new Error(
      `EGRESS_ALLOW_PORTS is not a list of ports: ${env["EGRESS_ALLOW_PORTS"] ?? ""}`,
    );
  }
  const listenPort = Number(env["EGRESS_LISTEN_PORT"] ?? "3128");
  if (!isPort(listenPort)) {
    throw new Error(`EGRESS_LISTEN_PORT is not a port: ${env["EGRESS_LISTEN_PORT"] ?? ""}`);
  }
  const allowPrivate = env["EGRESS_ALLOW_PRIVATE"] ?? "";
  if (allowPrivate !== "" && allowPrivate !== "1") {
    throw new Error(`EGRESS_ALLOW_PRIVATE must be "1" or unset, got ${allowPrivate}`);
  }
  return { hosts, ports, listenPort, allowPrivate: allowPrivate === "1" };
}

/** Whether the normalized `host` is on the allowlist. */
export function hostAllowed(host: string, allowlist: readonly string[]): boolean {
  // an IP literal cannot be matched by a TLS server name: it never passes
  if (host === "" || isIP(host) !== 0) return false;
  return allowlist.some((entry) =>
    entry.startsWith("*.")
      ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1
      : entry === host,
  );
}

/** Whether an IPv4 address is anything but a public unicast one. */
function privateV4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  return (
    a === 0 || // "this network", 0.0.0.0
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local: the cloud metadata service
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // protocol assignments, documentation
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Whether an address (v4 or v6) is anything but a public unicast one; a non-address is too. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return privateV4(address);
  if (kind !== 6) return true;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(lower);
  if (mapped?.[1] !== undefined) return privateV4(mapped[1]);
  if (lower === "::" || lower === "::1") return true;
  const first = parseInt(lower.split(":")[0] ?? "0", 16) || 0;
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    lower.startsWith("64:ff9b:") || // NAT64 reaches any v4, private ones too
    lower.startsWith("2002:") || // 6to4 embeds a v4
    lower.startsWith("::") || // v4-compatible and other reserved ::/8 forms
    first === 0
  );
}

const resolveAll: Resolve = async (name) =>
  (await lookup(name, { all: true, order: "verbatim" })).map((entry) => entry.address);

/** Where a CONNECT to `host:port` may go, or why it may not. */
export async function decide(
  host: string,
  port: number,
  settings: EgressSettings,
  resolve: Resolve = resolveAll,
): Promise<Verdict> {
  const name = normalizeHost(host);
  if (!settings.ports.includes(port)) {
    return { allowed: false, reason: `port ${String(port)} is not allowed` };
  }
  if (!hostAllowed(name, settings.hosts)) {
    return { allowed: false, reason: `host ${name} is not allowed` };
  }
  let addresses: readonly string[];
  try {
    addresses = await resolve(name);
  } catch (error) {
    return {
      allowed: false,
      reason: `host ${name} does not resolve: ${error instanceof Error ? error.message : "?"}`,
    };
  }
  const [first] = addresses;
  if (first === undefined) return { allowed: false, reason: `host ${name} has no address` };
  if (!settings.allowPrivate) {
    const bad = addresses.find(isPrivateAddress);
    if (bad !== undefined) {
      return { allowed: false, reason: `host ${name} resolves to the non-public address ${bad}` };
    }
  }
  return { allowed: true, address: first };
}

/** `host` and `port` of a CONNECT target (`host:port`, `[v6]:port`), or `undefined`. */
export function targetOf(url: string | undefined): { host: string; port: number } | undefined {
  const match = /^(\[[^\]]+\]|[^:[\]]+):(\d{1,5})$/u.exec(url ?? "");
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const port = Number(match[2]);
  return isPort(port) ? { host: match[1], port } : undefined;
}

/** What the bytes so far say. */
export type ClientHelloRead =
  | { readonly status: "incomplete" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ok"; readonly serverName: string };

/** The most a ClientHello may take before the proxy gives up on it. */
export const MAX_CLIENT_HELLO_BYTES = 16 * 1024;

const HANDSHAKE = 0x16;
const CLIENT_HELLO = 0x01;
const SERVER_NAME_EXTENSION = 0x0000;
/** Encrypted ClientHello and its draft, ESNI: the outer server name is then a cover name. */
const ENCRYPTED_HELLO_EXTENSIONS: readonly number[] = [0xfe0d, 0xffce];
const HOST_NAME = 0x00;

const invalid = (reason: string): ClientHelloRead => ({ status: "invalid", reason });

/** The handshake bytes carried by the TLS records at the start of `data`, or why not yet / never. */
function handshakeBytes(data: Uint8Array): Uint8Array | ClientHelloRead {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  let needed: number | undefined;
  while (needed === undefined || total < needed) {
    if (data.length < offset + 5) return { status: "incomplete" };
    if (data[offset] !== HANDSHAKE) return invalid("not a TLS handshake record");
    if (data[offset + 1] !== 0x03) return invalid("not a TLS record version");
    const length = ((data[offset + 3] ?? 0) << 8) | (data[offset + 4] ?? 0);
    if (length === 0) return invalid("an empty TLS record");
    if (data.length < offset + 5 + length) return { status: "incomplete" };
    const fragment = data.subarray(offset + 5, offset + 5 + length);
    parts.push(fragment);
    total += fragment.length;
    offset += 5 + length;
    if (needed === undefined) {
      const first = parts[0] ?? new Uint8Array();
      if (first.length < 4) return invalid("a handshake header split across records");
      if (first[0] !== CLIENT_HELLO)
        return invalid("the first handshake message is not a ClientHello");
      needed = 4 + (((first[1] ?? 0) << 16) | ((first[2] ?? 0) << 8) | (first[3] ?? 0));
      if (needed > MAX_CLIENT_HELLO_BYTES) return invalid("a ClientHello larger than allowed");
    }
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined.subarray(0, needed);
}

/** A bounds-checked reader over a byte range (plain fields: Node strips the types, nothing else). */
interface Reader {
  readonly left: () => number;
  readonly skip: (count: number) => boolean;
  readonly u8: () => number | undefined;
  readonly u16: () => number | undefined;
  readonly take: (count: number) => Uint8Array | undefined;
}

function readerOf(bytes: Uint8Array): Reader {
  let at = 0;
  const left = (): number => bytes.length - at;
  const take = (count: number): Uint8Array | undefined => {
    if (count > left()) return undefined;
    const slice = bytes.subarray(at, at + count);
    at += count;
    return slice;
  };
  return {
    left,
    take,
    skip: (count) => take(count) !== undefined,
    u8: () => take(1)?.[0],
    u16: () => {
      const two = take(2);
      return two === undefined ? undefined : ((two[0] ?? 0) << 8) | (two[1] ?? 0);
    },
  };
}

/** The single host name of a server_name extension's data, or why not. */
function hostNameOf(data: Uint8Array): ClientHelloRead {
  const reader = readerOf(data);
  const listLength = reader.u16();
  if (listLength === undefined || listLength !== reader.left())
    return invalid("a malformed server_name list");
  const names: string[] = [];
  while (reader.left() > 0) {
    const type = reader.u8();
    const length = reader.u16();
    const name = length === undefined ? undefined : reader.take(length);
    if (type === undefined || name === undefined) return invalid("a malformed server_name entry");
    if (type === HOST_NAME) names.push(new TextDecoder("utf-8", { fatal: false }).decode(name));
  }
  const [only] = names;
  if (only === undefined || names.length !== 1) return invalid("not exactly one server name");
  if (!/^[a-z0-9.-]{1,253}$/iu.test(only)) return invalid("a server name that is not a DNS name");
  return { status: "ok", serverName: only.toLowerCase() };
}

/** Reads the server name of the ClientHello at the start of `data`. */
export function readClientHello(data: Uint8Array): ClientHelloRead {
  if (data.length > 0 && data[0] !== HANDSHAKE) return invalid("not a TLS handshake record");
  const handshake = handshakeBytes(data);
  if (!(handshake instanceof Uint8Array)) return handshake;
  const reader = readerOf(handshake);
  // type (1) and length (3), checked above; then version (2) and random (32)
  if (!reader.skip(4 + 2 + 32)) return invalid("a truncated ClientHello");
  const sessionId = reader.u8();
  if (sessionId === undefined || !reader.skip(sessionId)) return invalid("a truncated session id");
  const suites = reader.u16();
  if (suites === undefined || !reader.skip(suites)) return invalid("truncated cipher suites");
  const compression = reader.u8();
  if (compression === undefined || !reader.skip(compression))
    return invalid("truncated compression methods");
  const extensionsLength = reader.u16();
  if (extensionsLength === undefined || extensionsLength !== reader.left())
    return invalid("malformed extensions");
  let found: ClientHelloRead | undefined;
  while (reader.left() > 0) {
    const type = reader.u16();
    const length = reader.u16();
    const data2 = length === undefined ? undefined : reader.take(length);
    if (type === undefined || data2 === undefined) return invalid("a malformed extension");
    // with ECH the server name the proxy can read is not the one the server is asked for
    if (ENCRYPTED_HELLO_EXTENSIONS.includes(type))
      return invalid("encrypted ClientHello is not allowed");
    if (type === SERVER_NAME_EXTENSION) {
      if (found !== undefined) return invalid("two server_name extensions");
      found = hostNameOf(data2);
    }
  }
  return found ?? invalid("no server name (SNI)");
}

const log = (fields: Readonly<Record<string, unknown>>): void => {
  process.stdout.write(`${JSON.stringify(fields)}\n`);
};

function refuse(client: Socket, status: string, target: string | undefined, reason: string): void {
  log({ decision: "refused", target, reason });
  client.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
}

/** How long a client may stay silent before its ClientHello is complete. */
const CLIENT_HELLO_MS = 10_000;

/**
 * Waits for the client's ClientHello (at most `MAX_CLIENT_HELLO_BYTES`, silent for at most
 * `CLIENT_HELLO_MS`) and gives every byte read so far with its server name, or why the tunnel must not open.
 */
function clientHelloOf(
  client: Socket,
  head: Buffer,
): Promise<{ bytes: Buffer; read: ClientHelloRead }> {
  return new Promise((resolve) => {
    let bytes = head;
    let settled = false;
    const finish = (read: ClientHelloRead): void => {
      if (settled) return;
      settled = true;
      client.setTimeout(0);
      client.off("timeout", onIdle);
      client.off("data", onData);
      client.pause();
      resolve({ bytes, read });
    };
    const check = (): void => {
      if (bytes.length > MAX_CLIENT_HELLO_BYTES + 5 * 4) {
        finish({ status: "invalid", reason: "a ClientHello larger than allowed" });
        return;
      }
      const read = readClientHello(bytes);
      if (read.status !== "incomplete") finish(read);
    };
    const onData = (chunk: Buffer): void => {
      bytes = Buffer.concat([bytes, chunk]);
      check();
    };
    // silence ends it; a client trickling bytes runs into the size cap
    const onIdle = (): void => {
      finish({ status: "invalid", reason: "no ClientHello in time" });
    };
    client.setTimeout(CLIENT_HELLO_MS, onIdle);
    client.on("data", onData);
    client.once("close", () => {
      finish({ status: "invalid", reason: "the client closed before its ClientHello" });
    });
    if (bytes.length > 0) check();
  });
}

/**
 * Opens the tunnel only for a TLS ClientHello whose server name is the CONNECT host: what the
 * proxy checked is what the upstream server will be asked for (no SNI that differs from the
 * CONNECT line, no plain bytes). The upstream is the address checked, never the name again.
 */
async function tunnel(
  client: Socket,
  head: Buffer,
  target: string,
  host: string,
  address: string,
  port: number,
): Promise<void> {
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const { bytes, read } = await clientHelloOf(client, head);
  if (read.status !== "ok" || read.serverName !== normalizeHost(host)) {
    log({
      decision: "refused",
      target,
      reason:
        read.status === "ok"
          ? `the TLS server name ${read.serverName} is not ${normalizeHost(host)}`
          : read.status === "invalid"
            ? read.reason
            : "an unfinished ClientHello",
    });
    client.destroy();
    return;
  }
  const upstream = connect({ host: address, port });
  upstream.once("connect", () => {
    log({ decision: "allowed", target, address });
    upstream.write(bytes);
    upstream.pipe(client);
    client.pipe(upstream);
    client.resume();
  });
  upstream.on("error", (error) => {
    log({ decision: "failed", target, reason: error.message });
    client.destroy();
  });
  client.on("close", () => upstream.destroy());
}

/** The proxy server, not yet listening. */
export function createEgressProxy(settings: EgressSettings, resolve: Resolve = resolveAll): Server {
  const server = createServer((request, response) => {
    // plain HTTP and absolute-form requests never leave: the model APIs are HTTPS
    log({ decision: "refused", method: request.method, reason: "only CONNECT is served" });
    response.writeHead(405, { connection: "close" }).end();
  });
  server.on("connect", (request: { url?: string }, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const target = targetOf(request.url);
    if (target === undefined) {
      refuse(client, "400 Bad Request", request.url, "not host:port");
      return;
    }
    void decide(target.host, target.port, settings, resolve).then((verdict) => {
      if (verdict.allowed)
        void tunnel(client, head, request.url ?? "", target.host, verdict.address, target.port);
      else refuse(client, "403 Forbidden", request.url, verdict.reason);
    });
  });
  return server;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  let settings: EgressSettings;
  try {
    settings = settingsOf(process.env);
  } catch (error) {
    process.stderr.write(`egress-proxy: ${error instanceof Error ? error.message : "?"}\n`);
    process.exit(2);
  }
  createEgressProxy(settings).listen(settings.listenPort, "0.0.0.0", () => {
    log({
      ready: true,
      listening: settings.listenPort,
      hosts: settings.hosts,
      ports: settings.ports,
    });
  });
}
