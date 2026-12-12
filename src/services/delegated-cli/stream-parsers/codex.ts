import { countOf, isObject, parseObjectLine } from "../json.js";
import { NO_EVENT, type ParsedEvent, type StreamParser } from "./types.js";

/** `codex exec --json` item types that are the CLI's own tools. */
const TOOL_ITEMS: ReadonlySet<string> = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
]);
const SUBAGENT_ITEMS: ReadonlySet<string> = new Set(["collab_tool_call", "subagent"]);

/**
 * `codex exec --json`: `item.started` opens a tool item (counted once, there; an item that only
 * shows up completed is counted then), `item.completed` of an `agent_message` is the reply,
 * `turn.completed` carries the turn's usage (summed over turns). A plan carries no price.
 */
export function codexParser(): StreamParser {
  let inputTokens = 0;
  let outputTokens = 0;
  const started = new Set<string>();
  let lastMessage: string | undefined;

  return {
    parse(line: string): ParsedEvent {
      const event = parseObjectLine(line);
      if (event === undefined) return NO_EVENT;
      const type = event["type"];
      if (typeof type !== "string") return NO_EVENT;
      if (type === "turn.completed") {
        const usage = event["usage"];
        if (isObject(usage)) {
          inputTokens +=
            countOf(usage["input_tokens"]) + countOf(usage["cache_write_input_tokens"]);
          outputTokens += countOf(usage["output_tokens"]);
        }
        return {
          ...NO_EVENT,
          progress: true,
          usage: { inputTokens, outputTokens },
          ...(lastMessage === undefined ? {} : { final: { text: lastMessage, isError: false } }),
        };
      }
      if (type === "turn.failed" || type === "error") {
        const message =
          event["message"] ?? (isObject(event["error"]) ? event["error"]["message"] : undefined);
        return {
          ...NO_EVENT,
          progress: true,
          final: { text: typeof message === "string" ? message : type, isError: true },
        };
      }
      if (type !== "item.started" && type !== "item.completed")
        return { ...NO_EVENT, progress: type !== "thread.started" };
      const item = event["item"];
      if (!isObject(item)) return { ...NO_EVENT, progress: true };
      const itemType = typeof item["type"] === "string" ? item["type"] : "";
      const id = typeof item["id"] === "string" ? item["id"] : undefined;
      if (
        itemType === "agent_message" &&
        type === "item.completed" &&
        typeof item["text"] === "string"
      ) {
        lastMessage = item["text"];
        return { ...NO_EVENT, progress: true };
      }
      const isTool = TOOL_ITEMS.has(itemType);
      const isSubagent = SUBAGENT_ITEMS.has(itemType);
      if (!isTool && !isSubagent) return { ...NO_EVENT, progress: true };
      if (id !== undefined) {
        if (started.has(id)) return { ...NO_EVENT, progress: true, touchedFiles: touchedOf(item) };
        started.add(id);
      }
      return {
        progress: true,
        toolCalls: isTool ? 1 : 0,
        subagents: isSubagent ? 1 : 0,
        touchedFiles: touchedOf(item),
      };
    },
  };
}

function touchedOf(item: Readonly<Record<string, unknown>>): readonly string[] {
  if (item["type"] !== "file_change" || !Array.isArray(item["changes"])) return [];
  const paths: string[] = [];
  for (const change of item["changes"] as unknown[]) {
    if (isObject(change) && typeof change["path"] === "string") paths.push(change["path"]);
  }
  return paths;
}
