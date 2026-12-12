import { describe, expect, it } from "vitest";
import { MalformedCliReportError } from "../../src/errors/factory-errors.js";
import { extractExitReport } from "../../src/services/delegated-cli/exit-report.js";
import { exitReportText } from "../support/fake-cli.js";

const valid = {
  summary: "s",
  filesChanged: ["a"],
  commandsRun: [],
  decisionsMade: ["d"],
  surprisesOrBlockers: [],
  residualRisks: ["r"],
};

describe("the exit report", () => {
  it("is read from a fenced block, from a bare object, and the last one wins", () => {
    expect(extractExitReport(exitReportText("fenced")).summary).toBe("fenced");
    expect(extractExitReport(`text ${JSON.stringify(valid)} more`).summary).toBe("s");
    expect(extractExitReport(`${exitReportText("one")}\n${exitReportText("two")}`).summary).toBe(
      "two",
    );
  });

  it("survives braces and quotes inside strings", () => {
    const tricky = { ...valid, summary: 'a "quoted" } brace { and \\ slash' };
    expect(extractExitReport(`x ${JSON.stringify(tricky)}`).summary).toBe(tricky.summary);
  });

  it.each([
    ["undefined", undefined],
    ["blank", "  "],
    ["no object", "nothing"],
    ["an object without a summary", '{"a":1}'],
    ["a missing list", JSON.stringify({ summary: "s" })],
    ["a list of numbers", JSON.stringify({ ...valid, filesChanged: [1] })],
    ["a summary that is no text", JSON.stringify({ ...valid, summary: 5 })],
  ])("refuses %s", (_name, text) => {
    expect(() => extractExitReport(text)).toThrow(MalformedCliReportError);
  });
});
