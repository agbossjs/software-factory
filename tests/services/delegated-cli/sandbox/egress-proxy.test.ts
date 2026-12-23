import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEgressProxy,
  decide,
  hostAllowed,
  isPrivateAddress,
  readClientHello,
  settingsOf,
  targetOf,
  type EgressSettings,
} from "../../../../src/services/delegated-cli/sandbox/egress-proxy.js";

const settings = (over: Partial<EgressSettings> = {}): EgressSettings => ({
  hosts: ["api.anthropic.com"],
  ports: [443],
  listenPort: 3128,
  allowPrivate: false,
  ...over,
});
const resolvesTo =
  (...addresses: string[]) =>
  (): Promise<readonly string[]> =>
    Promise.resolve(addresses);

describe("what the egress proxy lets through", () => {
  it.each([
    ["127.0.0.1"],
    ["10.1.2.3"],
    ["172.16.0.1"],
    ["172.31.255.255"],
    ["192.168.1.1"],
    ["169.254.169.254"],
    ["100.64.0.1"],
    ["0.0.0.0"],
    ["224.0.0.1"],
    ["255.255.255.255"],
    ["::1"],
    ["::"],
    ["fc00::1"],
    ["fd12:3456::1"],
    ["fe80::1"],
    ["ff02::1"],
    ["::ffff:127.0.0.1"],
    ["::ffff:169.254.169.254"],
    ["64:ff9b::a9fe:a9fe"],
    ["2002:7f00:1::"],
    ["::7f00:1"],
    ["not-an-address"],
  ])("%s is not a public address", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([["8.8.8.8"], ["160.79.104.10"], ["172.32.0.1"], ["2607:6bc0::10"]])(
    "%s is a public address",
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );

  it("matches hosts exactly, a wildcard only below its domain, an IP literal only when listed", () => {
    expect(hostAllowed("api.anthropic.com", ["api.anthropic.com"])).toBe(true);
    expect(hostAllowed("evil-api.anthropic.com", ["api.anthropic.com"])).toBe(false);
    expect(hostAllowed("api.anthropic.com.evil.test", ["api.anthropic.com"])).toBe(false);
    expect(hostAllowed("a.googleapis.com", ["*.googleapis.com"])).toBe(true);
    expect(hostAllowed("googleapis.com", ["*.googleapis.com"])).toBe(false);
    expect(hostAllowed("evilgoogleapis.com", ["*.googleapis.com"])).toBe(false);
    expect(hostAllowed("1.2.3.4", ["api.anthropic.com"])).toBe(false);
    // an IP literal cannot match a TLS server name: never, even when listed
    expect(hostAllowed("1.2.3.4", ["1.2.3.4"])).toBe(false);
    expect(hostAllowed("", [""])).toBe(false);
  });

  it("refuses a port, a host, a private resolution; allows the checked address", async () => {
    expect(await decide("api.anthropic.com", 80, settings(), resolvesTo("8.8.8.8"))).toMatchObject({
      allowed: false,
    });
    expect(await decide("example.com", 443, settings(), resolvesTo("8.8.8.8"))).toMatchObject({
      allowed: false,
    });
    // a listed name that resolves to the metadata service (DNS rebinding) is refused
    expect(
      await decide("api.anthropic.com", 443, settings(), resolvesTo("8.8.8.8", "169.254.169.254")),
    ).toMatchObject({ allowed: false });
    expect(
      await decide("api.anthropic.com", 443, settings(), resolvesTo("8.8.8.8", "169.254.169.254")),
    ).toHaveProperty(
      "reason",
      "host api.anthropic.com resolves to the non-public address 169.254.169.254",
    );
    expect(await decide("API.Anthropic.com.", 443, settings(), resolvesTo("8.8.8.8"))).toEqual({
      allowed: true,
      address: "8.8.8.8",
    });
    expect(
      await decide("api.anthropic.com", 443, settings(), () =>
        Promise.reject(new Error("NXDOMAIN")),
      ),
    ).toMatchObject({ allowed: false });
    expect(await decide("api.anthropic.com", 443, settings(), resolvesTo())).toMatchObject({
      allowed: false,
    });
    expect(
      await decide(
        "10.0.0.5",
        443,
        settings({ hosts: ["10.0.0.5"], allowPrivate: true }),
        resolvesTo("10.0.0.5"),
      ),
    ).toMatchObject({ allowed: false });
    expect(
      await decide(
        "internal.test",
        443,
        settings({ hosts: ["internal.test"], allowPrivate: true }),
        resolvesTo("10.0.0.5"),
      ),
    ).toEqual({ allowed: true, address: "10.0.0.5" });
  });

  it("reads its settings strictly", () => {
    expect(settingsOf({ EGRESS_ALLOW_HOSTS: "A.example.com, b.example.com." })).toEqual({
      hosts: ["a.example.com", "b.example.com"],
      ports: [443],
      listenPort: 3128,
      allowPrivate: false,
    });
    expect(() => settingsOf({})).toThrow(/EGRESS_ALLOW_HOSTS/u);
    expect(() => settingsOf({ EGRESS_ALLOW_HOSTS: "a", EGRESS_ALLOW_PORTS: "443,x" })).toThrow();
    expect(() => settingsOf({ EGRESS_ALLOW_HOSTS: "a", EGRESS_ALLOW_PRIVATE: "true" })).toThrow();
    expect(() => settingsOf({ EGRESS_ALLOW_HOSTS: "a", EGRESS_LISTEN_PORT: "0" })).toThrow();
  });

  it("parses CONNECT targets", () => {
    expect(targetOf("api.anthropic.com:443")).toEqual({ host: "api.anthropic.com", port: 443 });
    expect(targetOf("[::1]:443")).toEqual({ host: "[::1]", port: 443 });
    expect(targetOf("api.anthropic.com")).toBeUndefined();
    expect(targetOf("a:99999")).toBeUndefined();
    expect(targetOf(undefined)).toBeUndefined();
  });
});

/** The first bytes a TLS client sends for `servername`: its ClientHello. */
async function clientHelloFor(servername: string | undefined): Promise<Buffer> {
  const sink = createServer();
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const port = (sink.address() as AddressInfo).port;
  const received = once(sink, "connection").then(async ([socket]) => {
    (socket as Socket).on("error", () => undefined);
    const [chunk] = (await once(socket as Socket, "data")) as [Buffer];
    (socket as Socket).destroy();
    return chunk;
  });
  const client = tlsConnect({
    host: "127.0.0.1",
    port,
    ...(servername === undefined ? {} : { servername }),
  });
  client.on("error", () => undefined);
  const hello = await received;
  client.destroy();
  sink.close();
  return hello;
}

/**
 * `hello` with one more extension of `type` (4 bytes of payload) appended: the record, handshake
 * and extensions lengths all grow by its 8 bytes.
 */
function withExtension(hello: Buffer, type: number): Buffer {
  const extension = Buffer.from([type >> 8, type & 0xff, 0x00, 0x04, 1, 2, 3, 4]);
  const out = Buffer.concat([hello, extension]);
  out.writeUInt16BE(out.readUInt16BE(3) + extension.length, 3);
  const handshakeLength = out.readUIntBE(6, 3) + extension.length;
  out.writeUIntBE(handshakeLength, 6, 3);
  // the extensions length: after version, random, session id, suites, compression
  let at = 9 + 2 + 32;
  at += 1 + (out[at] ?? 0);
  at += 2 + out.readUInt16BE(at);
  at += 1 + (out[at] ?? 0);
  out.writeUInt16BE(out.readUInt16BE(at) + extension.length, at);
  return out;
}

describe("the TLS server name the proxy reads", () => {
  it("still reads a ClientHello grown by an extension it ignores (the helper below is right)", async () => {
    expect(
      readClientHello(withExtension(await clientHelloFor("api.anthropic.com"), 0x0a0a)),
    ).toEqual({
      status: "ok",
      serverName: "api.anthropic.com",
    });
  });

  it("is the ClientHello's SNI, lower-cased", async () => {
    expect(readClientHello(await clientHelloFor("API.Anthropic.com"))).toEqual({
      status: "ok",
      serverName: "api.anthropic.com",
    });
  });

  it.each([
    ["ECH", 0xfe0d],
    ["ESNI", 0xffce],
  ])("refuses a ClientHello with %s: its server name is a cover name", async (_name, type) => {
    expect(readClientHello(withExtension(await clientHelloFor("api.anthropic.com"), type))).toEqual(
      {
        status: "invalid",
        reason: "encrypted ClientHello is not allowed",
      },
    );
  });

  it("waits for a ClientHello cut short, refuses one without SNI, and plain bytes", async () => {
    const hello = await clientHelloFor("api.anthropic.com");
    expect(readClientHello(hello.subarray(0, 3))).toEqual({ status: "incomplete" });
    expect(readClientHello(hello.subarray(0, hello.length - 1))).toEqual({ status: "incomplete" });
    expect(readClientHello(await clientHelloFor(undefined))).toMatchObject({ status: "invalid" });
    expect(readClientHello(Buffer.from("GET / HTTP/1.1\r\n"))).toMatchObject({ status: "invalid" });
    // a record that says it is a handshake but carries no ClientHello
    expect(
      readClientHello(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x04, 0x02, 0, 0, 0])),
    ).toMatchObject({
      status: "invalid",
    });
  });
});

describe("the egress proxy as a server", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });
  const listen = async (server: Server): Promise<number> => {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };

  /** An upstream that records the first bytes of each connection. */
  const recordingUpstream = async () => {
    const firstBytes: Buffer[] = [];
    const upstream = createServer((socket) => {
      socket.once("data", (chunk: Buffer) => firstBytes.push(chunk));
      socket.on("error", () => undefined);
    });
    return { port: await listen(upstream), firstBytes };
  };

  /** CONNECTs through the proxy, then sends `payload`; gives the proxy's first line and whether it closed. */
  const tunnelThrough = async (proxyPort: number, target: string, payload?: Buffer) => {
    const socket = connect(proxyPort, "127.0.0.1");
    socket.on("error", () => undefined);
    await once(socket, "connect");
    socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
    const [chunk] = (await once(socket, "data")) as [Buffer];
    const line = chunk.toString("utf8").split("\r\n")[0] ?? "";
    if (payload !== undefined) socket.write(payload);
    const closed = await Promise.race([
      once(socket, "close").then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, 1_000);
      }),
    ]);
    socket.destroy();
    return { line, closed };
  };

  const proxyFor = async (upstreamPort: number, over: Partial<EgressSettings> = {}) =>
    listen(
      createEgressProxy(
        settings({ hosts: ["model.test"], ports: [upstreamPort], allowPrivate: true, ...over }),
        resolvesTo("127.0.0.1"),
      ),
    );

  it("tunnels a TLS ClientHello for the CONNECT host to the checked address", async () => {
    const upstream = await recordingUpstream();
    const proxyPort = await proxyFor(upstream.port);
    const hello = await clientHelloFor("model.test");
    const result = await tunnelThrough(proxyPort, `model.test:${String(upstream.port)}`, hello);
    expect(result.line).toBe("HTTP/1.1 200 Connection Established");
    expect(result.closed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstream.firstBytes[0]?.equals(hello)).toBe(true);
  });

  it("closes a tunnel whose SNI is another host, or that carries plain bytes, before the upstream sees anything", async () => {
    const upstream = await recordingUpstream();
    const proxyPort = await proxyFor(upstream.port);
    const fronted = await tunnelThrough(
      proxyPort,
      `model.test:${String(upstream.port)}`,
      await clientHelloFor("evil.test"),
    );
    expect(fronted).toEqual({ line: "HTTP/1.1 200 Connection Established", closed: true });
    const plain = await tunnelThrough(
      proxyPort,
      `model.test:${String(upstream.port)}`,
      Buffer.from("GET / HTTP/1.1\r\n\r\n"),
    );
    expect(plain.closed).toBe(true);
    expect(upstream.firstBytes).toEqual([]);
  });

  it("refuses another host, another port, plain HTTP, and a loopback upstream not allowed explicitly", async () => {
    const upstream = await recordingUpstream();
    const proxyPort = await proxyFor(upstream.port);
    expect((await tunnelThrough(proxyPort, `other.test:${String(upstream.port)}`)).line).toBe(
      "HTTP/1.1 403 Forbidden",
    );
    expect((await tunnelThrough(proxyPort, "model.test:22")).line).toBe("HTTP/1.1 403 Forbidden");
    const plain = connect(proxyPort, "127.0.0.1");
    await once(plain, "connect");
    plain.write("GET http://model.test/ HTTP/1.1\r\nhost: model.test\r\n\r\n");
    const [answer] = (await once(plain, "data")) as [Buffer];
    expect(answer.toString("utf8")).toMatch(/^HTTP\/1\.1 405/u);
    plain.destroy();
    const strict = await proxyFor(upstream.port, { allowPrivate: false });
    expect((await tunnelThrough(strict, `model.test:${String(upstream.port)}`)).line).toBe(
      "HTTP/1.1 403 Forbidden",
    );
    expect(upstream.firstBytes).toEqual([]);
  });
});
