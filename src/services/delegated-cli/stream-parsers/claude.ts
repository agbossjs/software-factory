import { amountOf, countOf, isObject, parseObjectLine } from "../json.js";
import { NO_EVENT, type ParsedEvent, type StreamParser } from "./types.js";

const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Task", "Agent"]);
const WRITE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** `claude -p --output-format stream-json` events that carry no news of the session. */
const QUIET_TYPES: ReadonlySet<string> = new Set(["rate_limit_event"]);
const QUIET_SUBTYPES: ReadonlySet<string> = new Set(["ui_invalidate"]);

interface Usage {
  input: number;
  output: number;
}

function usageOf(raw: unknown): Usage {
  if (!isObject(raw)) return { input: 0, output: 0 };
  return {
    input:
      countOf(raw["input_tokens"]) +
      countOf(raw["cache_read_input_tokens"]) +
      countOf(raw["cache_creation_input_tokens"]),
    output: countOf(raw["output_tokens"]),
  };
}

/**
 * `claude -p --output-format stream-json --verbose`: an `assistant` event per content block (the
 * same message id repeats with a growing usage), `tool_use` blocks are tool calls (`Task` is a
 * subagent), the `result` event ends it with the totals.
 */
export function claudeParser(): StreamParser {
  const byMessage = new Map<string, Usage>();
  let counted = 0;
  const seenToolUses = new Set<string>();

  const runningUsage = (): { inputTokens: number; outputTokens: number } => {
    let input = 0;
    let output = 0;
    for (const usage of byMessage.values()) {
      input += usage.input;
      output += usage.output;
    }
    return { inputTokens: input, outputTokens: output };
  };

  return {
    parse(line: string): ParsedEvent {
      const event = parseObjectLine(line);
      if (event === undefined) return NO_EVENT;
      const type = event["type"];
      if (typeof type !== "string" || QUIET_TYPES.has(type)) return NO_EVENT;
      if (type === "system") {
        const subtype = event["subtype"];
        return typeof subtype === "string" && QUIET_SUBTYPES.has(subtype)
          ? NO_EVENT
          : { ...NO_EVENT, progress: true };
      }
      if (type === "result") {
        const total = usageOf(event["usage"]);
        const costUsd = amountOf(event["total_cost_usd"]);
        const text = typeof event["result"] === "string" ? event["result"] : "";
        return {
          ...NO_EVENT,
          progress: true,
          usage: { inputTokens: total.input, outputTokens: total.output, costUsd },
          final: { text, isError: event["is_error"] === true },
        };
      }
      if (type !== "assistant") return { ...NO_EVENT, progress: true };
      const message = event["message"];
      if (!isObject(message)) return { ...NO_EVENT, progress: true };
      const id =
        typeof message["id"] === "string" ? message["id"] : `anon-${String((counted += 1))}`;
      const previous = byMessage.get(id) ?? { input: 0, output: 0 };
      const now = usageOf(message["usage"]);
      byMessage.set(id, {
        input: Math.max(previous.input, now.input),
        output: Math.max(previous.output, now.output),
      });
      let toolCalls = 0;
      let subagents = 0;
      const touched: string[] = [];
      const content = Array.isArray(message["content"]) ? (message["content"] as unknown[]) : [];
      for (const block of content) {
        if (!isObject(block) || block["type"] !== "tool_use") continue;
        const blockId = typeof block["id"] === "string" ? block["id"] : undefined;
        if (blockId !== undefined) {
          if (seenToolUses.has(blockId)) continue;
          seenToolUses.add(blockId);
        }
        const name = typeof block["name"] === "string" ? block["name"] : "";
        if (SUBAGENT_TOOLS.has(name)) subagents += 1;
        else toolCalls += 1;
        const input = block["input"];
        if (WRITE_TOOLS.has(name) && isObject(input)) {
          const file = input["file_path"] ?? input["notebook_path"];
          if (typeof file === "string") touched.push(file);
        }
      }
      return { progress: true, toolCalls, subagents, touchedFiles: touched, usage: runningUsage() };
    },
  };
}
