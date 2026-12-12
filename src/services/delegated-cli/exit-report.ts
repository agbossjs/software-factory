import { validate } from "@agboss/core/dto";
import { ExitReportDto } from "../../dto/exit-report.dto.js";
import { MalformedCliReportError } from "../../errors/factory-errors.js";
import { isObject } from "./json.js";

const FENCE = /```(?:json)?\s*\n([\s\S]*?)```/gu;

/** Every balanced top-level `{…}` of the text, in order (strings and escapes respected). */
function objectsIn(text: string): readonly string[] {
  const found: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

function candidatesOf(text: string): readonly string[] {
  const fenced = [...text.matchAll(FENCE)].map((match) => match[1] ?? "");
  return [...objectsIn(text), ...fenced.flatMap(objectsIn)];
}

/**
 * The `ExitReportDto` a session ended with: the last JSON object in its final text that has a
 * `summary`, validated against the DTO. Nothing found, or invalid, is `MalformedCliReport`.
 */
export function extractExitReport(finalText: string | undefined): ExitReportDto {
  if (finalText === undefined || finalText.trim() === "") {
    throw new MalformedCliReportError("the session gave no final text");
  }
  const reports = candidatesOf(finalText).flatMap((source) => {
    try {
      const value: unknown = JSON.parse(source);
      return isObject(value) && "summary" in value ? [value] : [];
    } catch {
      return [];
    }
  });
  const last = reports.at(-1);
  if (last === undefined)
    throw new MalformedCliReportError("no JSON object with a summary in the final text");
  try {
    return validate(ExitReportDto, last);
  } catch (error) {
    throw new MalformedCliReportError(
      error instanceof Error ? error.message : "the report does not fit ExitReportDto",
    );
  }
}

/** The instruction every delegated session gets about its last message. */
export const EXIT_REPORT_INSTRUCTIONS = [
  "When you are done, end your final message with exactly one fenced ```json block holding an object with these keys:",
  '"summary" (text), "filesChanged", "commandsRun", "decisionsMade", "surprisesOrBlockers", "residualRisks" (each a list of texts).',
  "Without that block your work is discarded.",
].join("\n");
