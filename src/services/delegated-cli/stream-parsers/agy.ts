import { amountOf, countOf, isObject, parseObjectLine } from "../json.js";
import { NO_EVENT, type ParsedEvent, type StreamParser } from "./types.js";

/**
 * `agy -p --output-format stream-json` (agboss#1221): `{ event: "init" | "step_update" | "result" }`.
 * A `step_update` with a `text_delta` is the model talking; one that names a tool (`tool`,
 * `tool_call` or a `step.type` with "tool" in it) is a tool call, counted once per step id; the
 * `result` carries `response` and `usage`. The shapes are the issue's, not recorded from a live
 * run: anything unrecognised is progress without a count, never a crash.
 */
export function agyParser(): StreamParser {
  const seenSteps = new Set<string>();

  return {
    parse(line: string): ParsedEvent {
      const event = parseObjectLine(line);
      if (event === undefined) return NO_EVENT;
      const kind = event["event"];
      if (kind === "init") return { ...NO_EVENT, progress: true };
      if (kind === "result") {
        const usage = isObject(event["usage"]) ? event["usage"] : {};
        const response = event["response"];
        return {
          ...NO_EVENT,
          progress: true,
          usage: {
            inputTokens: countOf(usage["input_tokens"] ?? usage["inputTokens"]),
            outputTokens: countOf(usage["output_tokens"] ?? usage["outputTokens"]),
            costUsd: amountOf(usage["cost_usd"] ?? usage["costUsd"]),
          },
          final: {
            text: typeof response === "string" ? response : "",
            isError: event["error"] !== undefined,
          },
        };
      }
      if (kind !== "step_update") return NO_EVENT;
      const step = isObject(event["step"]) ? event["step"] : event;
      const stepType = typeof step["type"] === "string" ? step["type"].toLowerCase() : "";
      const named = step["tool"] ?? step["tool_call"] ?? step["toolName"];
      const isTool = named !== undefined || stepType.includes("tool");
      const isSubagent = stepType.includes("subagent");
      const id = typeof step["id"] === "string" ? step["id"] : undefined;
      if ((!isTool && !isSubagent) || (id !== undefined && seenSteps.has(id)))
        return { ...NO_EVENT, progress: true };
      if (id !== undefined) seenSteps.add(id);
      return {
        progress: true,
        toolCalls: isSubagent ? 0 : 1,
        subagents: isSubagent ? 1 : 0,
        touchedFiles: [],
      };
    },
  };
}
