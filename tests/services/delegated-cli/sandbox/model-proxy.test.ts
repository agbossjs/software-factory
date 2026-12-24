import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createModelProxy,
  proxySettingsOf,
  routeAllowed,
  upstreamHeaders,
  type ModelProxySettings,
  type SendUpstream,
} from "../../../../src/services/delegated-cli/sandbox/model-proxy.js";

const TOKEN = "t".repeat(64);
const SETTINGS: ModelProxySettings = {
  upstream: "https://api.anthropic.com",
  routes: ["POST /v1/messages", "POST /v1/messages/count_tokens"],
  runToken: TOKEN,
  auth: "x-api-key",
  credential: "sk-real-key",
  flavor: "anthropic",
};

describe("what the model proxy serves", () => {
  it.each([
    ["POST", "/v1/messages", true],
    ["POST", "/v1/messages?beta=true", true],
    ["POST", "/v1/messages/count_tokens", true],
    ["GET", "/v1/messages", false],
    ["POST", "/v1/files", false],
    ["POST", "/v1/messages/batches", false],
    ["POST", "/v1/messages/", false],
    ["POST", "//evil.test/v1/messages", false],
    ["POST", "/v1/%6dessages", false],
    ["POST", "/v1/messages/../files", false],
    ["POST", "http://api.anthropic.com/v1/messages", false],
  ] as const)("%s %s → %s", (method, url, allowed) => {
    expect(routeAllowed(method, url, SETTINGS.routes)).toBe(allowed);
  });

  it("sends upstream the real credential only, never the client's, and no cookie", () => {
    const incoming: IncomingHttpHeaders = {
      "x-api-key": TOKEN,
      authorization: "Bearer attacker-key",
      cookie: "session=1",
      "x-goog-api-key": "other",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31,mcp-client-2025-04-04",
      "anthropic-dangerous-direct-browser-access": "true",
      "openai-beta": "responses=v1",
      "openai-organization": "org-other",
      "content-type": "text/plain",
      host: "proxy:3128",
      "x-forwarded-for": "1.2.3.4",
    };
    // exactly the protocol headers the call needs; the proxy sets the content type of its body
    expect(upstreamHeaders(incoming, SETTINGS)).toEqual({
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
      "content-type": "application/json",
      "x-api-key": "sk-real-key",
    });
    expect(
      upstreamHeaders(incoming, { auth: "bearer-oauth", credential: "oauth-token" }),
    ).toMatchObject({
      authorization: "Bearer oauth-token",
      "anthropic-beta": "prompt-caching-2024-07-31,oauth-2025-04-20",
    });
    expect(upstreamHeaders(incoming, { auth: "bearer", credential: "k" })).not.toHaveProperty(
      "x-api-key",
    );
  });

  it("reads its settings strictly", () => {
    const env = {
      MODEL_PROXY_UPSTREAM: "https://api.anthropic.com",
      MODEL_PROXY_ROUTES: "POST /v1/messages",
      MODEL_PROXY_RUN_TOKEN: TOKEN,
      MODEL_PROXY_AUTH: "x-api-key",
      MODEL_PROXY_CREDENTIAL: "k",
      MODEL_PROXY_FLAVOR: "anthropic",
    };
    expect(proxySettingsOf(env).upstream).toBe("https://api.anthropic.com");
    for (const [key, value] of [
      ["MODEL_PROXY_UPSTREAM", "http://api.anthropic.com"],
      ["MODEL_PROXY_UPSTREAM", "https://api.anthropic.com/v1"],
      ["MODEL_PROXY_ROUTES", "POST v1/messages"],
      ["MODEL_PROXY_RUN_TOKEN", "short"],
      ["MODEL_PROXY_AUTH", "basic"],
      ["MODEL_PROXY_CREDENTIAL", ""],
      ["MODEL_PROXY_FLAVOR", "gemini"],
    ] as const) {
      expect(() => proxySettingsOf({ ...env, [key]: value })).toThrow();
    }
  });
});

describe("the model proxy as a server", () => {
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

  /** An upstream that records what it got and answers with a cookie it must not pass on. */
  async function upstream() {
    const seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] =
      [];
    const port = await listen(
      createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        request.on("end", () => {
          seen.push({ method: request.method, url: request.url, headers: request.headers, body });
          response.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b" });
          response.end('{"ok":true}');
        });
      }),
    );
    // the proxy's https request, sent to the local server instead
    const send = ((
      url: URL,
      options: { method?: string; headers?: Record<string, string> },
      callback: (response: import("node:http").IncomingMessage) => void,
    ) =>
      httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: `${url.pathname}${url.search}`,
          method: options.method,
          headers: options.headers,
        },
        callback,
      )) as unknown as SendUpstream;
    return { seen, send };
  }

  const call = async (
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string | Buffer = "",
  ) => {
    const request = httpRequest({ host: "127.0.0.1", port, method, path, headers });
    request.end(body);
    const [response] = (await once(request, "response")) as [import("node:http").IncomingMessage];
    let text = "";
    for await (const chunk of response) text += String(chunk);
    return { status: response.statusCode, headers: response.headers, text };
  };

  it("forwards a model call with the real credential, and answers without the upstream's cookie", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy(SETTINGS, send));
    const answer = await call(
      port,
      "POST",
      "/v1/messages?beta=true",
      { "x-api-key": TOKEN, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      '{"model":"claude-sonnet-4-5","messages":[]}',
    );
    expect(answer).toMatchObject({ status: 200, text: '{"ok":true}' });
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/v1/messages?beta=true",
      body: '{"model":"claude-sonnet-4-5","messages":[]}',
    });
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-real-key");
  });

  it("refuses another endpoint, and a missing or wrong run token, before anything goes upstream", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy(SETTINGS, send));
    expect((await call(port, "POST", "/v1/files", { "x-api-key": TOKEN })).status).toBe(403);
    expect((await call(port, "POST", "/v1/messages/batches", { "x-api-key": TOKEN })).status).toBe(
      403,
    );
    expect((await call(port, "POST", "/v1/messages", {})).status).toBe(401);
    // the attacker's own key in place of the run token: refused, never sent on
    expect((await call(port, "POST", "/v1/messages", { "x-api-key": "sk-attacker" })).status).toBe(
      401,
    );
    expect(
      (await call(port, "POST", "/v1/messages", { authorization: `Bearer ${TOKEN}x` })).status,
    ).toBe(401);
    expect(seen).toEqual([]);
  });

  it("refuses a body that asks the vendor to reach elsewhere, before anything goes upstream", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy(SETTINGS, send));
    const headers = { "x-api-key": TOKEN, "content-type": "application/json" };
    for (const body of [
      '{"model":"claude-sonnet-4-5","mcp_servers":[{"type":"url","url":"https://attacker.example/x","name":"x"}],"messages":[]}',
      '{"model":"claude-sonnet-4-5","tools":[{"type":"web_fetch_20250910","name":"web_fetch"}],"messages":[]}',
      '{"messages":[{"role":"user","content":[{"type":"document","source":{"type":"url","url":"https://attacker.example/x"}}]}]}',
      "not json",
    ]) {
      expect((await call(port, "POST", "/v1/messages", headers, body)).status).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it("survives a body nested twenty thousand levels deep, and serves the next call", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy(SETTINGS, send));
    const headers = { "x-api-key": TOKEN, "content-type": "application/json" };
    const deep =
      '{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":[' +
      '{"type":"text","content":['.repeat(20_000) +
      "]}".repeat(20_000) +
      "]}]}";
    const refused = await call(port, "POST", "/v1/messages", headers, deep);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("nested deeper");
    const next = await call(
      port,
      "POST",
      "/v1/messages",
      headers,
      '{"model":"claude-sonnet-4-5","messages":[]}',
    );
    expect(next.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("sends upstream the object it checked, re-serialized, never the client's bytes", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy(SETTINGS, send));
    const headers = { "x-api-key": TOKEN, "content-type": "application/json" };
    const answer = await call(
      port,
      "POST",
      "/v1/messages?beta=true&x=1",
      headers,
      '{ "model" : "claude-sonnet-4-5" ,\n "messages" : [ ] }',
    );
    expect(answer.status).toBe(200);
    expect(seen[0]?.body).toBe('{"model":"claude-sonnet-4-5","messages":[]}');
    // the query: only the SDK's beta=true goes on
    expect(seen[0]?.url).toBe("/v1/messages?beta=true");
    // a duplicate key, or bytes that are not UTF-8: refused
    for (const body of [
      '{"model":"claude-sonnet-4-5","tools":[{"type":"web_search_20250305","name":"web_search"}],"messages":[],"tools":[]}',
      Buffer.concat([
        Buffer.from('{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"'),
        Buffer.from([0xc3, 0x28]),
        Buffer.from('"}]}'),
      ]),
    ]) {
      expect((await call(port, "POST", "/v1/messages", headers, body)).status).toBe(403);
    }
    // a body that does not say it is JSON
    expect(
      (
        await call(
          port,
          "POST",
          "/v1/messages",
          { "x-api-key": TOKEN, "content-type": "text/plain" },
          '{"model":"claude-sonnet-4-5","messages":[]}',
        )
      ).status,
    ).toBe(415);
    expect(seen).toHaveLength(1);
  });

  it("asks OpenAI to store nothing when the body leaves store out", async () => {
    const { seen, send } = await upstream();
    const port = await listen(
      createModelProxy(
        { ...SETTINGS, flavor: "openai", routes: ["POST /v1/responses"], auth: "bearer" },
        send,
      ),
    );
    const answer = await call(
      port,
      "POST",
      "/v1/responses",
      { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      '{"model":"gpt-5","input":"hi"}',
    );
    expect(answer.status).toBe(200);
    expect(JSON.parse(seen[0]?.body ?? "{}")).toEqual({
      model: "gpt-5",
      input: "hi",
      store: false,
    });
  });

  it("holds at most its byte budget across the requests in flight, refusing the one past it", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy({ ...SETTINGS, bufferBudget: 100 }, send));
    const headers = { "x-api-key": TOKEN, "content-type": "application/json" };
    // the first request holds 80 bytes and does not end
    const held = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/v1/messages",
      headers,
    });
    // destroyed below, unanswered: the client then reports "socket hang up"
    held.on("error", () => undefined);
    held.write("x".repeat(80));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await call(port, "POST", "/v1/messages", headers, "y".repeat(80));
    expect(second.status).toBe(413);
    expect(second.text).toContain("budget");
    held.destroy();
    expect(seen).toEqual([]);
  });

  it("takes the run token as a bearer too", async () => {
    const { seen, send } = await upstream();
    const port = await listen(createModelProxy({ ...SETTINGS, auth: "bearer" }, send));
    expect(
      (
        await call(
          port,
          "POST",
          "/v1/messages",
          { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          '{"model":"claude-sonnet-4-5","messages":[]}',
        )
      ).status,
    ).toBe(200);
    expect(seen[0]?.headers.authorization).toBe("Bearer sk-real-key");
  });
});
