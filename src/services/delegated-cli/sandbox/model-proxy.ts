// The model API proxy of the sandboxes (software-factory#7). The vendor CLI inside a sandbox never
// holds the real credential and never reaches the internet itself: it is pointed at this proxy
// (ANTHROPIC_BASE_URL / OPENAI_BASE_URL) with a per-run token in place of its key. The proxy
//   - serves only the model endpoints of its route list (`POST /v1/messages`, …); everything else
//     is 403 — no Files, Batches or other storage API that could hold data for another account;
//   - accepts a request only with the run's token (x-api-key or Authorization: Bearer), compared in
//     constant time; then drops every credential header the client sent and adds the real one;
//   - forwards to one fixed HTTPS origin (certificate checked by Node, redirects not followed),
//     a curated set of headers, a body of bounded size, at most a few requests at once;
//   - streams the answer back, without cookies.
// It runs in the factory's process (os-sandbox) or in a container of its own (container), as
// `node /model-proxy.ts` on a stock Node image: erasable TypeScript, node: imports only.
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { fileURLToPath } from "node:url";
// the .ts extension: the proxy container runs these files with Node's type stripping
import { allowedBetas, checkedRequest, type ModelFlavor } from "./model-request-policy.ts";

/** How the proxy presents the real credential upstream. */
export type UpstreamAuth = "x-api-key" | "bearer" | "bearer-oauth";

export interface ModelProxySettings {
  /** The one origin requests go to: `https://api.anthropic.com`. */
  readonly upstream: string;
  /** `METHOD /path` pairs served; the query string is free, the path exact. */
  readonly routes: readonly string[];
  /** The token the sandboxed CLI presents instead of a key. */
  readonly runToken: string;
  readonly auth: UpstreamAuth;
  /** The real credential: never sent to, nor readable from, the sandbox. */
  readonly credential: string;
  /** Which API the bodies are for: what a body may ask is checked per API. */
  readonly flavor: ModelFlavor;
  /** The session's model, when the factory knows its exact id: any other is refused. */
  readonly model?: string;
  /** Bytes of bodies held at once across the requests in flight; default MAX_BUFFERED_BYTES. */
  readonly bufferBudget?: number;
}

/** The largest body one request may have: a protocol bound (the vendors' own request limit). */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_IN_FLIGHT = 8;
/**
 * The bytes of bodies one proxy holds at once, every request in flight together: what bounds the
 * proxy's memory (a body is held a few times while it is checked). Past it a request is refused
 * with 413, and the session can send it again when others are done.
 */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 5 * 60_000;

/** Request headers passed upstream: content negotiation and the vendor's own protocol headers. */
const FORWARDED_HEADER =
  /^(?:accept|accept-encoding|user-agent|anthropic-version|anthropic-beta|x-stainless-[a-z0-9-]+|idempotency-key|x-request-id)$/u;

/** Response headers never passed back. */
const DROPPED_RESPONSE_HEADER =
  /^(?:set-cookie|connection|keep-alive|transfer-encoding|proxy-.+|upgrade|trailer|te)$/u;

const ROUTE = /^(GET|POST|PUT|PATCH|DELETE) (\/[A-Za-z0-9._~\-/]*)$/u;

/** The proxy's settings from its environment; throws on a setting it cannot use. */
export function proxySettingsOf(
  env: Readonly<Record<string, string | undefined>>,
): ModelProxySettings {
  const upstream = env["MODEL_PROXY_UPSTREAM"] ?? "";
  const url = URL.canParse(upstream) ? new URL(upstream) : undefined;
  if (
    url?.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.username !== ""
  ) {
    throw new Error(`MODEL_PROXY_UPSTREAM must be an https origin, got "${upstream}"`);
  }
  const routes = (env["MODEL_PROXY_ROUTES"] ?? "")
    .split(",")
    .map((route) => route.trim())
    .filter(Boolean);
  if (routes.length === 0 || !routes.every((route) => ROUTE.test(route))) {
    throw new Error(
      `MODEL_PROXY_ROUTES must list "METHOD /path" pairs, got "${env["MODEL_PROXY_ROUTES"] ?? ""}"`,
    );
  }
  const runToken = env["MODEL_PROXY_RUN_TOKEN"] ?? "";
  if (runToken.length < 32) throw new Error("MODEL_PROXY_RUN_TOKEN must be at least 32 characters");
  const auth = env["MODEL_PROXY_AUTH"];
  if (auth !== "x-api-key" && auth !== "bearer" && auth !== "bearer-oauth") {
    throw new Error(
      `MODEL_PROXY_AUTH must be x-api-key, bearer or bearer-oauth, got "${auth ?? ""}"`,
    );
  }
  const credential = env["MODEL_PROXY_CREDENTIAL"] ?? "";
  if (credential === "") throw new Error("MODEL_PROXY_CREDENTIAL is empty");
  const flavor = env["MODEL_PROXY_FLAVOR"];
  if (flavor !== "anthropic" && flavor !== "openai") {
    throw new Error(`MODEL_PROXY_FLAVOR must be anthropic or openai, got "${flavor ?? ""}"`);
  }
  const model = env["MODEL_PROXY_MODEL"];
  return {
    upstream: url.origin,
    routes,
    runToken,
    auth,
    credential,
    flavor,
    ...(model === undefined || model === "" ? {} : { model }),
  };
}

/** The token a client presented: its x-api-key, else its Authorization bearer. */
function presentedToken(request: IncomingMessage): string {
  const key = request.headers["x-api-key"];
  if (typeof key === "string") return key;
  const authorization = request.headers.authorization ?? "";
  return /^Bearer (.+)$/iu.exec(authorization)?.[1] ?? "";
}

/** Constant-time equality of two strings. */
function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Whether `METHOD /path?query` is one of the routes (the path exact, the query free). */
export function routeAllowed(
  method: string | undefined,
  url: string | undefined,
  routes: readonly string[],
): boolean {
  if (method === undefined || url === undefined || !url.startsWith("/") || url.startsWith("//"))
    return false;
  const path = url.split("?", 1)[0] ?? "";
  if (path.includes("%") || path.includes("..") || path.includes("\\")) return false;
  return routes.includes(`${method} ${path}`);
}

/** The headers sent upstream: the curated client headers and the real credential. */
export function upstreamHeaders(
  incoming: IncomingMessage["headers"],
  settings: Pick<ModelProxySettings, "auth" | "credential">,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || !FORWARDED_HEADER.test(name)) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  // the body is the proxy's own serialization: its type is the proxy's to say
  headers["content-type"] = "application/json";
  // only the betas of the model call itself (MCP connectors, code execution, files are betas)
  const beta = allowedBetas(headers["anthropic-beta"]);
  if (beta === undefined) delete headers["anthropic-beta"];
  else headers["anthropic-beta"] = beta;
  if (settings.auth === "x-api-key") headers["x-api-key"] = settings.credential;
  else headers["authorization"] = `Bearer ${settings.credential}`;
  if (settings.auth === "bearer-oauth") {
    const kept = headers["anthropic-beta"];
    headers["anthropic-beta"] =
      kept === undefined ? "oauth-2025-04-20" : `${kept},oauth-2025-04-20`;
  }
  return headers;
}

const log = (fields: Readonly<Record<string, unknown>>): void => {
  process.stdout.write(`${JSON.stringify(fields)}\n`);
};

/** Refusals logged per minute at most: a flood of bad requests must not flood the log. */
const REFUSAL_LOG_BUDGET = 60;

type Logger = (fields: Readonly<Record<string, unknown>>) => void;

/** A refusal log of one server, with its own per-minute budget. */
function refusalLogger(): Logger {
  const window = { minute: 0, count: 0, dropped: 0 };
  return (fields) => {
    const minute = Math.floor(process.uptime() / 60);
    if (minute !== window.minute) {
      if (window.dropped > 0) log({ decision: "refused", dropped: window.dropped });
      window.minute = minute;
      window.count = 0;
      window.dropped = 0;
    }
    if (window.count >= REFUSAL_LOG_BUDGET) {
      window.dropped += 1;
      return;
    }
    window.count += 1;
    log(fields);
  };
}

/** A request path as logged: no query, at most 120 characters. */
const loggedPath = (url: string | undefined): string => (url?.split("?", 1)[0] ?? "").slice(0, 120);

function refuse(
  response: ServerResponse,
  status: number,
  reason: string,
  request: IncomingMessage,
  logRefusal: Logger,
): void {
  const shownReason = reason.slice(0, 200);
  logRefusal({
    decision: "refused",
    status,
    method: request.method?.slice(0, 10),
    path: loggedPath(request.url),
    reason: shownReason,
  });
  response.writeHead(status, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ error: { type: "factory_proxy", message: shownReason } }));
}

/** How a request goes upstream: `https.request` (a test passes one to a local server). */
export type SendUpstream = typeof httpsRequest;

/** The bytes one proxy holds across its requests in flight. */
interface BufferBudget {
  take(bytes: number): boolean;
  give(bytes: number): void;
}

function bufferBudgetOf(limit: number): BufferBudget {
  const held = { bytes: 0 };
  return {
    take: (bytes) => {
      if (held.bytes + bytes > limit) return false;
      held.bytes += bytes;
      return true;
    },
    give: (bytes) => {
      held.bytes -= bytes;
    },
  };
}

function forward(
  logRefusal: Logger,
  budget: BufferBudget,
  request: IncomingMessage,
  response: ServerResponse,
  settings: ModelProxySettings,
  send: SendUpstream,
  done: () => void,
): void {
  let released = false;
  let taken = 0;
  const release = (): void => {
    if (released) return;
    released = true;
    budget.give(taken);
    taken = 0;
    done();
  };
  response.on("close", release);
  // the whole body first (bounded): what it asks the vendor to do is checked before it leaves
  const chunks: Buffer[] = [];
  let size = 0;
  request.on("data", (chunk: Buffer) => {
    if (size > MAX_BODY_BYTES) return;
    size += chunk.length;
    const tooLarge = size > MAX_BODY_BYTES;
    if (tooLarge || !budget.take(chunk.length)) {
      size = MAX_BODY_BYTES + 1;
      if (!response.headersSent) {
        refuse(
          response,
          413,
          tooLarge
            ? "the request body is too large"
            : "the proxy's budget for bodies in flight is spent: send it again when others are done",
          request,
          logRefusal,
        );
      }
      request.destroy();
      release();
      return;
    }
    taken += chunk.length;
    chunks.push(chunk);
  });
  request.on("error", () => response.destroy());
  request.on("end", () => {
    if (size > MAX_BODY_BYTES) return;
    // nothing a request holds may throw out of here: in os-sandbox this is the factory's process
    try {
      const path = (request.url ?? "/").split("?", 1)[0] ?? "/";
      const checked = checkedRequest(settings.flavor, path, Buffer.concat(chunks), settings.model);
      if ("problem" in checked) {
        refuse(
          response,
          403,
          `the request asks the model API for ${checked.problem}`,
          request,
          logRefusal,
        );
        return;
      }
      sendUpstreamRequest(logRefusal, request, response, settings, send, checked.forward);
    } catch {
      if (!response.headersSent) {
        refuse(response, 400, "the request could not be checked", request, logRefusal);
      } else response.destroy();
    }
  });
}

function sendUpstreamRequest(
  logRefusal: Logger,
  request: IncomingMessage,
  response: ServerResponse,
  settings: ModelProxySettings,
  send: SendUpstream,
  body: Buffer,
): void {
  // the path the route matched, and of the query only the SDK's `beta=true`
  const [path = "/", query = ""] = (request.url ?? "/").split("?", 2);
  const beta = new URLSearchParams(query).get("beta") === "true";
  const target = new URL(`${path}${beta ? "?beta=true" : ""}`, settings.upstream);
  const upstream = send(
    target,
    {
      method: request.method,
      headers: {
        ...upstreamHeaders(request.headers, settings),
        "content-length": String(body.length),
      },
    },
    (answer) => {
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (value !== undefined && !DROPPED_RESPONSE_HEADER.test(name)) headers[name] = value;
      }
      response.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    },
  );
  upstream.setTimeout(IDLE_MS, () => upstream.destroy(new Error("upstream idle")));
  upstream.on("error", (error) => {
    logRefusal({
      decision: "failed",
      path: loggedPath(target.pathname),
      reason: error.message.slice(0, 200),
    });
    if (!response.headersSent)
      refuse(response, 502, "the model API could not be reached", request, logRefusal);
    else response.destroy();
  });
  response.on("close", () => upstream.destroy());
  upstream.end(body);
}

/** The proxy server, not yet listening. */
export function createModelProxy(
  settings: ModelProxySettings,
  send: SendUpstream = httpsRequest,
): Server {
  let inFlight = 0;
  const logRefusal = refusalLogger();
  const budget = bufferBudgetOf(settings.bufferBudget ?? MAX_BUFFERED_BYTES);
  const server = createServer(
    { requestTimeout: IDLE_MS, headersTimeout: 30_000 },
    (request, response) => {
      if (!routeAllowed(request.method, request.url, settings.routes)) {
        refuse(
          response,
          403,
          "this endpoint is not a model endpoint the factory serves",
          request,
          logRefusal,
        );
        return;
      }
      if (!sameToken(presentedToken(request), settings.runToken)) {
        refuse(response, 401, "the run's token is missing or wrong", request, logRefusal);
        return;
      }
      const type = (request.headers["content-type"] ?? "").split(";", 1)[0]?.trim().toLowerCase();
      if (type !== "application/json") {
        refuse(response, 415, "a model call's body is JSON", request, logRefusal);
        return;
      }
      if (inFlight >= MAX_IN_FLIGHT) {
        refuse(response, 429, "too many requests at once", request, logRefusal);
        return;
      }
      inFlight += 1;
      let released = false;
      forward(logRefusal, budget, request, response, settings, send, () => {
        if (released) return;
        released = true;
        inFlight -= 1;
      });
    },
  );
  server.on("connection", (socket) => {
    socket.setTimeout(IDLE_MS, () => socket.destroy());
  });
  return server;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  let settings: ModelProxySettings;
  try {
    settings = proxySettingsOf(process.env);
  } catch (error) {
    process.stderr.write(`model-proxy: ${error instanceof Error ? error.message : "?"}\n`);
    process.exit(2);
  }
  const socket = process.env["MODEL_PROXY_SOCKET"];
  const port = Number(process.env["MODEL_PROXY_PORT"] ?? "3128");
  const host = process.env["MODEL_PROXY_HOST"] ?? "0.0.0.0";
  // the factory holds this process's stdin: when it is gone, so is the proxy
  if (process.env["MODEL_PROXY_EXIT_ON_STDIN_END"] === "1") {
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("close", () => process.exit(0));
    process.stdin.resume();
  }
  const server = createModelProxy(settings);
  const ready = (): void => {
    const address = server.address();
    log({
      ready: true,
      listening: typeof address === "object" && address !== null ? address.port : socket,
      upstream: settings.upstream,
      routes: settings.routes,
      // with no exact model id the session's alias is resolved by its CLI: any chat model of the vendor
      model: settings.model ?? "any chat model of the vendor (no exact id to pin)",
    });
  };
  if (socket !== undefined && socket !== "") server.listen(socket, ready);
  else server.listen(port, host, ready);
}
