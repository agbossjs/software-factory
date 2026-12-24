import { describe, expect, it } from "vitest";
import {
  allowedBetas,
  checkedRequest,
  requestProblem,
} from "../../../../src/services/delegated-cli/sandbox/model-request-policy.js";

const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const CLAUDE = "claude-sonnet-4-5";
const user = (content: unknown) => ({ model: CLAUDE, messages: [{ role: "user", content }] });
const anthropic = (value: unknown, model?: string) =>
  requestProblem("anthropic", "/v1/messages", body(value), model);
const openai = (value: unknown, path = "/v1/responses") =>
  requestProblem("openai", path, body({ model: "gpt-5", ...(value as object) }));

describe("what an Anthropic model call may ask", () => {
  it.each([
    ["text and client tools", { ...user("hi"), tools: [{ name: "Read", input_schema: {} }] }],
    ["a custom tool", { ...user("hi"), tools: [{ type: "custom", name: "x", input_schema: {} }] }],
    [
      "tool results and thinking",
      user([
        { type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "x" }] },
        { type: "thinking", thinking: "…" },
      ]),
    ],
    [
      "an inline image",
      user([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }]),
    ],
    ["system blocks", { system: [{ type: "text", text: "be brief" }], ...user("hi") }],
  ])("passes %s", (_name, value) => {
    expect(anthropic(value)).toBeUndefined();
  });

  it.each([
    [
      "MCP servers",
      { mcp_servers: [{ type: "url", url: "https://a.example", name: "a" }], ...user("hi") },
      "mcp_servers",
    ],
    ["a container", { container: "c", ...user("hi") }, "container"],
    [
      "web fetch",
      { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }], ...user("hi") },
      "server-side tool",
    ],
    [
      "web search",
      { tools: [{ type: "web_search_20250305", name: "web_search" }], ...user("hi") },
      "server-side tool",
    ],
    [
      "code execution",
      { tools: [{ type: "code_execution_20250522", name: "code" }], ...user("hi") },
      "server-side tool",
    ],
    [
      "a document by URL",
      user([{ type: "document", source: { type: "url", url: "https://a.example" } }]),
      "not inline",
    ],
    [
      "an image from a stored file",
      user([{ type: "image", source: { type: "file", file_id: "f" } }]),
      "not inline",
    ],
    ["an MCP tool use block", user([{ type: "mcp_tool_use", id: "x" }]), "content of type"],
    ["a container upload", user([{ type: "container_upload", file_id: "f" }]), "content of type"],
    [
      "a nested URL document in a tool result",
      user([
        {
          type: "tool_result",
          tool_use_id: "t",
          content: [{ type: "document", source: { type: "url", url: "https://a.example" } }],
        },
      ]),
      "not inline",
    ],
  ])("refuses %s", (_name, value, reason) => {
    expect(anthropic(value)).toContain(reason);
  });

  it("refuses what does not parse, or is not an object", () => {
    expect(requestProblem("anthropic", "/v1/messages", Buffer.from("{"))).toBe(
      "a body that is not JSON",
    );
    expect(requestProblem("anthropic", "/v1/messages", Buffer.from("[]"))).toBe(
      "a body that is not a JSON object",
    );
  });

  it.each([
    [
      "a duplicate key inside a tool",
      '{"model":"claude-sonnet-4-5","messages":[],"tools":[{"type":"web_fetch_20250910","type":"custom","name":"x"}]}',
    ],
    [
      "a duplicate key spelled with an escape",
      '{"model":"claude-sonnet-4-5","messages":[],"\\u006dodel":"claude-opus-4-1"}',
    ],
  ])("refuses %s", (_name, text) => {
    expect(requestProblem("anthropic", "/v1/messages", Buffer.from(text))).toContain(
      "duplicate key",
    );
  });

  it("refuses a body of more JSON values than the protocol needs, before it is parsed", () => {
    const many = `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":[${"{},".repeat(1_100_000)}{}]}]}`;
    expect(requestProblem("anthropic", "/v1/messages", Buffer.from(many))).toContain(
      "more than 1000000 JSON values",
    );
  });

  it("refuses a body nested deeper than the protocol needs, without recursing into it", () => {
    const depth = 20_000;
    const text = `{"model":"claude-sonnet-4-5","messages":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    expect(requestProblem("anthropic", "/v1/messages", Buffer.from(text))).toContain(
      "nested deeper",
    );
  });

  it.each([
    ["auto", "auto", undefined],
    ["a named tool", { type: "tool", name: "x" }, undefined],
    ["any", { type: "any", disable_parallel_tool_use: true }, undefined],
    ["a server tool", { type: "web_search_20250305" }, "tool_choice"],
    ["an MCP choice", { type: "mcp", server_label: "x" }, "tool_choice"],
  ])("tool_choice %s", (_name, choice, reason) => {
    const problem = anthropic({ ...user("hi"), tool_choice: choice });
    if (reason === undefined) expect(problem).toBeUndefined();
    else expect(problem).toContain(reason);
  });

  it("never echoes more than a little of what the request named", () => {
    const long = "x".repeat(5000);
    expect((anthropic({ ...user("hi"), [long]: 1 }) ?? "").length).toBeLessThan(120);
    expect((anthropic({ ...user("hi"), model: long }) ?? "").length).toBeLessThan(120);
  });

  it("takes the session's model only, when the factory knows it", () => {
    expect(anthropic(user("hi"), CLAUDE)).toBeUndefined();
    expect(anthropic({ ...user("hi"), model: "claude-opus-4-1" }, CLAUDE)).toContain(
      "the session's is",
    );
  });

  it("checks each route's fields", () => {
    expect(
      requestProblem(
        "anthropic",
        "/v1/messages/count_tokens",
        body({ ...user("hi"), max_tokens: 1 }),
      ),
    ).toBe('the field "max_tokens"');
    expect(requestProblem("anthropic", "/v1/files", body(user("hi")))).toBe(
      'the route "/v1/files"',
    );
  });

  it("passes only the betas of the model call itself", () => {
    expect(allowedBetas("claude-code-20250219, mcp-client-2025-04-04,files-api-2025-04-14")).toBe(
      "claude-code-20250219",
    );
    expect(allowedBetas("code-execution-2025-05-22")).toBeUndefined();
    expect(allowedBetas(undefined)).toBeUndefined();
  });
});

describe("what an OpenAI model call may ask", () => {
  it.each([
    ["/v1/responses", { model: "gpt-5", input: "hi" }],
    ["/v1/chat/completions", { model: "gpt-5", messages: [{ role: "user", content: "hi" }] }],
  ])("%s: a body that leaves store out is sent with store: false", (path, value) => {
    const checked = checkedRequest("openai", path, body(value));
    expect("forward" in checked && JSON.parse(checked.forward.toString("utf8"))).toMatchObject({
      store: false,
    });
  });

  it.each([
    ["a function", { type: "function", name: "f" }, undefined],
    ["a chat function", { type: "function", function: { name: "f" } }, undefined],
    ["required", "required", undefined],
    ["a hosted tool", { type: "web_search_preview" }, "tool_choice"],
    ["allowed tools", { type: "allowed_tools", mode: "auto", tools: [] }, "tool_choice"],
  ])("tool_choice %s", (_name, choice, reason) => {
    const problem = openai({ input: "hi", tool_choice: choice });
    if (reason === undefined) expect(problem).toBeUndefined();
    else expect(problem).toContain(reason);
  });

  it.each([
    "gpt-4o-search-preview",
    "gpt-4o-realtime-preview",
    "o4-mini-deep-research",
    "dall-e-3",
  ])("refuses the model %s (it reaches out or is no chat model)", (model) => {
    expect(requestProblem("openai", "/v1/responses", body({ model, input: "hi" }))).toContain(
      `the model "${model}"`,
    );
  });

  it.each([
    ["function tools", { input: "hi", tools: [{ type: "function", name: "f", parameters: {} }] }],
    [
      "an inline image",
      {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "data:image/png;base64,AA" }],
          },
        ],
      },
    ],
    ["chat messages", { messages: [{ role: "user", content: "hi" }] }],
  ])("passes %s", (_name, value) => {
    expect(
      openai(value, "messages" in (value as object) ? "/v1/chat/completions" : "/v1/responses"),
    ).toBeUndefined();
  });

  it.each([
    [
      "a remote MCP tool",
      {
        input: "hi",
        tools: [{ type: "mcp", server_url: "https://a.example", require_approval: "never" }],
      },
      "server-side tool",
    ],
    ["web search", { input: "hi", tools: [{ type: "web_search_preview" }] }, "server-side tool"],
    ["a background run", { input: "hi", background: true }, 'the field "background"'],
    [
      "web search options",
      { messages: [{ role: "user", content: "hi" }], web_search_options: {} },
      'the field "web_search_options"',
    ],
    [
      "an image by URL",
      {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "https://a.example/x.png" }],
          },
        ],
      },
      "not inline",
    ],
    [
      "a stored file",
      { input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] },
      "stored file",
    ],
    [
      "an MCP item in the input",
      { input: [{ type: "mcp_call", server_label: "x" }] },
      'type "mcp_call"',
    ],
  ])("refuses %s", (_name, value, reason) => {
    expect(
      openai(value, "messages" in (value as object) ? "/v1/chat/completions" : "/v1/responses"),
    ).toContain(reason);
  });
});
