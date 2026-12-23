// What a model request may ask the vendor to do (software-factory#7, R2-H2). The model APIs can
// themselves reach the network on a request's behalf — server tools (web fetch and search, code
// execution), MCP servers, containers, files fetched by URL — which would make the model proxy a
// door to any host. The proxy reads each body and lets through only what is a model call with
// client-side tools. Erasable TypeScript, node: modules only: it runs inside the proxy container.

/** Which API a body is for. */
export type ModelFlavor = "anthropic" | "openai";

/**
 * The `anthropic-beta` values passed on: protocol features of the model call itself. Any other
 * value is dropped (MCP connectors, code execution, files, web fetch… are betas).
 */
export const ALLOWED_ANTHROPIC_BETAS: readonly string[] = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "prompt-caching-2024-07-31",
  "context-1m-2025-08-07",
  "context-management-2025-06-27",
  "output-128k-2025-02-19",
];

/** The `anthropic-beta` header with only allowed values, or `undefined` when none is left. */
export function allowedBetas(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const kept = header
    .split(",")
    .map((value) => value.trim())
    .filter((value) => ALLOWED_ANTHROPIC_BETAS.includes(value));
  return kept.length === 0 ? undefined : kept.join(",");
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Anthropic content blocks a model call carries. Anything else (server tool use or results, MCP, containers) is refused. */
const ANTHROPIC_BLOCKS = new Set([
  "text",
  "image",
  "document",
  "tool_use",
  "tool_result",
  "thinking",
  "redacted_thinking",
]);

/** Sources of an image or document: inline only, never a URL or a stored file. */
const INLINE_SOURCES = new Set(["base64", "text", "content"]);

/**
 * The fields a model call may carry, per route: anything else is refused (an allowlist — a field
 * the vendor adds tomorrow is refused until it is reviewed here).
 */
const ALLOWED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "/v1/messages": [
    "model",
    "messages",
    "system",
    "max_tokens",
    "temperature",
    "top_p",
    "top_k",
    "stop_sequences",
    "stream",
    "metadata",
    "tools",
    "tool_choice",
    "thinking",
    "service_tier",
    "context_management",
  ],
  "/v1/messages/count_tokens": [
    "model",
    "messages",
    "system",
    "tools",
    "tool_choice",
    "thinking",
    "context_management",
  ],
  "/v1/responses": [
    "model",
    "input",
    "instructions",
    "tools",
    "tool_choice",
    "temperature",
    "top_p",
    "max_output_tokens",
    "stream",
    "store",
    "previous_response_id",
    "reasoning",
    "text",
    "parallel_tool_calls",
    "metadata",
    "include",
    "truncation",
    "user",
    "prompt_cache_key",
    "service_tier",
    "safety_identifier",
  ],
  "/v1/chat/completions": [
    "model",
    "messages",
    "tools",
    "tool_choice",
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "stream",
    "stream_options",
    "n",
    "stop",
    "response_format",
    "reasoning_effort",
    "parallel_tool_calls",
    "seed",
    "user",
    "metadata",
    "store",
    "prompt_cache_key",
    "service_tier",
    "frequency_penalty",
    "presence_penalty",
    "logprobs",
    "top_logprobs",
  ],
};

/** The vendor's chat models; never one that searches, browses, speaks or draws on its own. */
const MODEL_FAMILY: Readonly<Record<ModelFlavor, RegExp>> = {
  anthropic: /^claude-[a-z0-9.-]+$/u,
  openai: /^(?:gpt-|o\d|codex)[a-z0-9.-]*$/u,
};
const TOOL_MODELS = /search|realtime|audio|transcribe|tts|image|dall-e|computer|deep-research/u;

/** An untrusted value as a refusal shows it: quoted, at most 80 characters of it. */
const shown = (value: unknown): string => JSON.stringify(String(value).slice(0, 80));

/** An exact model id of the vendor (not an alias like `sonnet` or `default`): it can pin a proxy. */
export function exactModelOf(flavor: ModelFlavor, model: string | undefined): string | undefined {
  return model !== undefined && MODEL_FAMILY[flavor].test(model) && !TOOL_MODELS.test(model)
    ? model
    : undefined;
}

/** Why the body's model may not be called, or `undefined`. */
function modelProblem(
  flavor: ModelFlavor,
  model: Json | undefined,
  wanted: string | undefined,
): string | undefined {
  if (typeof model !== "string") return "a call with no model";
  if (wanted !== undefined) {
    return model === wanted
      ? undefined
      : `the model ${shown(model)} (the session's is ${shown(wanted)})`;
  }
  if (!MODEL_FAMILY[flavor].test(model) || TOOL_MODELS.test(model)) {
    return `the model ${shown(model)}`;
  }
  return undefined;
}

/** Why a content block may not go through, or `undefined`. */
function anthropicBlockProblem(block: Json): string | undefined {
  if (typeof block === "string") return undefined;
  if (!isObject(block)) return "a content block that is not an object";
  const type = block["type"];
  if (typeof type !== "string" || !ANTHROPIC_BLOCKS.has(type)) {
    return `content of type ${shown(type)}`;
  }
  const source = block["source"];
  if (source !== undefined) {
    // inline only: no URL and no stored file, whatever the source's type says
    if (
      !isObject(source) ||
      typeof source["type"] !== "string" ||
      !INLINE_SOURCES.has(source["type"]) ||
      "url" in source ||
      "file_id" in source
    ) {
      return "a source that is not inline (a URL or a stored file)";
    }
    if (source["type"] === "content") {
      const content = source["content"];
      if (typeof content !== "string" && !Array.isArray(content)) {
        return "a content source that is neither text nor a list";
      }
      for (const inner of Array.isArray(content) ? content : []) {
        const problem = anthropicBlockProblem(inner);
        if (problem !== undefined) return problem;
      }
    }
  }
  const nested = block["content"];
  if (Array.isArray(nested)) {
    for (const inner of nested) {
      const problem = anthropicBlockProblem(inner);
      if (problem !== undefined) return problem;
    }
  }
  return undefined;
}

/** Why an OpenAI input item may not go through, or `undefined`. */
function openAiItemProblem(item: Json): string | undefined {
  if (typeof item === "string") return undefined;
  if (Array.isArray(item)) {
    for (const inner of item) {
      const problem = openAiItemProblem(inner);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (!isObject(item)) return undefined;
  for (const [key, value] of Object.entries(item)) {
    // a URL the vendor would fetch, or a stored file: inline data only
    if ((key === "image_url" || key === "file_url" || key === "url") && typeof value === "string") {
      if (!value.startsWith("data:")) return `${key} that is not inline data`;
    }
    if (key === "previous_response_id" || key === "item_reference")
      return `a reference to stored data (${key})`;
    if (key === "file_id") return "a stored file";
    if (
      key === "type" &&
      typeof value === "string" &&
      /^(?:mcp|computer|web_search|file_search|code_interpreter|image_generation|local_shell|item_reference)/u.test(
        value,
      )
    ) {
      return `an item of type ${shown(value)}`;
    }
    if (typeof value === "object" && value !== null) {
      const problem = openAiItemProblem(value);
      if (problem !== undefined) return problem;
    }
  }
  return undefined;
}

/** `tool_choice` may say how to pick among the client's tools, never name another tool type. */
const CHOICE_TYPES = new Set(["auto", "any", "none", "required", "tool", "function", "custom"]);
const CHOICE_KEYS = new Set(["type", "name", "function", "disable_parallel_tool_use"]);

function toolChoiceProblem(choice: Json | undefined): string | undefined {
  if (choice === undefined) return undefined;
  if (typeof choice === "string") {
    return CHOICE_TYPES.has(choice) ? undefined : `a tool_choice of ${shown(choice)}`;
  }
  if (!isObject(choice)) return "a tool_choice that is neither a word nor an object";
  const type = choice["type"];
  if (typeof type !== "string" || !CHOICE_TYPES.has(type)) {
    return `a tool_choice of type ${shown(type)}`;
  }
  for (const key of Object.keys(choice)) {
    if (!CHOICE_KEYS.has(key)) return `a tool_choice with ${shown(key)}`;
  }
  const fn = choice["function"];
  if (fn !== undefined && (!isObject(fn) || Object.keys(fn).some((key) => key !== "name"))) {
    return "a tool_choice function that is not just a name";
  }
  return undefined;
}

/** How deep a model call's JSON may nest: a protocol bound (the APIs' own bodies stay far below). */
const MAX_DEPTH = 64;

/**
 * How many JSON values a model call may hold: a protocol bound on the object graph a body makes
 * when it is parsed (11 M empty objects fit in 32 MiB of text and take most of a GB of heap), far
 * above what a model call carries.
 */
const MAX_JSON_VALUES = 1_000_000;

/**
 * Why the JSON text may not be parsed as the vendor would, or `undefined`: a key twice in one object
 * (a parser that keeps the first copy would see another request than the one checked), or nesting
 * deeper than MAX_DEPTH. One pass, no recursion; the text's syntax is JSON.parse's to check.
 */
function structureProblem(text: string): string | undefined {
  const keys: (Set<string> | undefined)[] = [];
  let expectKey = false;
  let values = 1;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === "{" || char === "[" || char === ",") {
      values += 1;
      if (values > MAX_JSON_VALUES) {
        return `a body of more than ${String(MAX_JSON_VALUES)} JSON values`;
      }
    }
    if (char === "{" || char === "[") {
      keys.push(char === "{" ? new Set() : undefined);
      if (keys.length > MAX_DEPTH) return `a body nested deeper than ${String(MAX_DEPTH)} levels`;
      expectKey = char === "{";
    } else if (char === "}" || char === "]") {
      keys.pop();
      expectKey = false;
    } else if (char === ",") {
      expectKey = keys.at(-1) !== undefined;
    } else if (char === ":") {
      expectKey = false;
    } else if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (expectKey) {
        let key: string;
        try {
          key = JSON.parse(text.slice(at, end + 1)) as string;
        } catch {
          return "a body that is not JSON";
        }
        const seen = keys.at(-1);
        if (seen?.has(key) === true) return `a duplicate key ${shown(key)}`;
        seen?.add(key);
        expectKey = false;
      }
      at = end;
    }
  }
  return undefined;
}

/** Why the tools list may not go through, or `undefined`: client-side tools only. */
function toolsProblem(flavor: ModelFlavor, tools: Json | undefined): string | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools that are not a list";
  for (const tool of tools) {
    if (!isObject(tool)) return "a tool that is not an object";
    const type = tool["type"];
    const clientSide =
      flavor === "anthropic"
        ? type === undefined || type === "custom"
        : type === "function" || type === "custom";
    if (!clientSide) return `a server-side tool (${shown(type)})`;
  }
  return undefined;
}

/**
 * Why a body may not go through to the vendor, or `undefined` when it may: a JSON object with
 * only the route's known fields (no MCP server, container, background run, search options…), a
 * chat model of the vendor (the session's own, when the factory knows it), client-side tools
 * only, images and documents inline.
 */
export function requestProblem(
  flavor: ModelFlavor,
  path: string,
  body: Buffer,
  model?: string,
): string | undefined {
  const checked = checkedRequest(flavor, path, body, model);
  return "problem" in checked ? checked.problem : undefined;
}

/**
 * A body checked, and the bytes to send for it: the object the policy approved, serialized again
 * (never the client's bytes — another parser could read them otherwise), `store: false` for an
 * OpenAI call that left it out. Or why it may not go.
 */
export function checkedRequest(
  flavor: ModelFlavor,
  path: string,
  body: Buffer,
  model?: string,
): { readonly problem: string } | { readonly forward: Buffer } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return { problem: "a body that is not valid UTF-8" };
  }
  const structure = structureProblem(text);
  if (structure !== undefined) return { problem: structure };
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    return { problem: "a body that is not JSON" };
  }
  const problem = parsedProblem(flavor, path, parsed, model);
  if (problem !== undefined) return { problem };
  const sent =
    // every OpenAI route that takes `store` stores nothing unless the body says false already
    isObject(parsed) &&
    flavor === "openai" &&
    (ALLOWED_FIELDS[path] ?? []).includes("store") &&
    parsed["store"] === undefined
      ? { ...parsed, store: false }
      : parsed;
  return { forward: Buffer.from(JSON.stringify(sent), "utf8") };
}

function parsedProblem(
  flavor: ModelFlavor,
  path: string,
  parsed: Json,
  model: string | undefined,
): string | undefined {
  if (!isObject(parsed)) return "a body that is not a JSON object";
  const allowed = ALLOWED_FIELDS[path];
  if (allowed === undefined) return `the route ${shown(path)}`;
  // nothing kept by the vendor between calls: no stored response another call could read back
  if (parsed["store"] !== undefined && parsed["store"] !== false)
    return "a stored response (store)";
  for (const field of Object.keys(parsed)) {
    if (!allowed.includes(field)) return `the field ${shown(field)}`;
  }
  const modelIssue = modelProblem(flavor, parsed["model"], model);
  if (modelIssue !== undefined) return modelIssue;
  const tools = toolsProblem(flavor, parsed["tools"]) ?? toolChoiceProblem(parsed["tool_choice"]);
  if (tools !== undefined) return tools;
  if (flavor === "anthropic") {
    const system = parsed["system"];
    if (Array.isArray(system)) {
      for (const block of system) {
        const problem = anthropicBlockProblem(block);
        if (problem !== undefined) return problem;
      }
    }
    const messages = parsed["messages"];
    if (messages !== undefined && !Array.isArray(messages)) return "messages that are not a list";
    for (const message of messages ?? []) {
      if (!isObject(message)) return "a message that is not an object";
      const content = message["content"];
      if (Array.isArray(content)) {
        for (const block of content) {
          const problem = anthropicBlockProblem(block);
          if (problem !== undefined) return problem;
        }
      } else if (typeof content !== "string") {
        return "message content that is neither text nor a list";
      }
    }
    return undefined;
  }
  return (
    openAiItemProblem(parsed["input"] ?? null) ?? openAiItemProblem(parsed["messages"] ?? null)
  );
}
