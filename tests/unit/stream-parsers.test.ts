import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DelegatedCliKind } from "../../src/config/factory-config.js";
import { SessionMeter } from "../../src/services/delegated-cli/session-meter.js";
import { parserFor } from "../../src/services/delegated-cli/stream-parsers/index.js";

const lines = (name: string): string[] =>
  readFileSync(join(import.meta.dirname, "../fixtures/streams", name), "utf8")
    .split("\n")
    .filter((line) => line !== "");

function meterOf(cli: DelegatedCliKind, name: string): SessionMeter {
  const parser = parserFor(cli);
  const meter = new SessionMeter(0);
  lines(name).forEach((line, i) => {
    meter.apply(parser.parse(line), i + 1);
  });
  return meter;
}

describe("the claude stream", () => {
  it("counts the tools, the subagents, the usage and the cost of a session", () => {
    const meter = meterOf(DelegatedCliKind.Claude, "claude-tools.jsonl");
    expect(meter.toolCallCount).toBe(2);
    expect(meter.subagentCount).toBe(1);
    expect(meter.inputTokens).toBe(30 + 90);
    expect(meter.outputTokens).toBe(39);
    expect(meter.reportedCostUsd).toBe(0.25);
    expect([...meter.touched]).toEqual(["/w/src/a.ts"]);
    expect(meter.finalText).toBe("done");
    expect(meter.finalIsError).toBe(false);
  });

  it("counts a tool_use that repeats in the next chunk of its message once, and the message's usage once", () => {
    const parser = parserFor(DelegatedCliKind.Claude);
    const meter = new SessionMeter(0);
    for (const line of lines("claude-tools.jsonl").slice(0, 4)) meter.apply(parser.parse(line), 1);
    expect(meter.toolCallCount).toBe(1);
    expect([meter.inputTokens, meter.outputTokens]).toEqual([100, 9]);
  });

  it("reads a real recorded session", () => {
    const meter = meterOf(DelegatedCliKind.Claude, "claude-live.jsonl");
    expect(meter.finalText).toBeDefined();
    expect(meter.toolCallCount).toBe(1); // the CLI's own StructuredOutput tool
    expect(meter.inputTokens).toBeGreaterThan(0);
  });

  it("treats a rate-limit note, a ui note and a log line as no progress, and everything else as progress", () => {
    const parser = parserFor(DelegatedCliKind.Claude);
    expect(parser.parse('{"type":"rate_limit_event"}').progress).toBe(false);
    expect(parser.parse('{"type":"system","subtype":"ui_invalidate"}').progress).toBe(false);
    expect(parser.parse("some log").progress).toBe(false);
    expect(parser.parse('{"type":"system","subtype":"thinking_tokens"}').progress).toBe(true);
    expect(parser.parse('{"type":"user","message":{}}').progress).toBe(true);
  });

  it("marks an error result", () => {
    const meter = new SessionMeter(0);
    meter.apply(
      parserFor(DelegatedCliKind.Claude).parse(
        '{"type":"result","is_error":true,"result":"boom","usage":{}}',
      ),
      1,
    );
    expect(meter.finalIsError).toBe(true);
  });
});

describe("the codex stream", () => {
  it("counts command, file-change and subagent items, sums turns, and ends with the last message", () => {
    const meter = meterOf(DelegatedCliKind.Codex, "codex-tools.jsonl");
    expect(meter.toolCallCount).toBe(2);
    expect(meter.subagentCount).toBe(1);
    expect([meter.inputTokens, meter.outputTokens]).toEqual([150, 15]);
    expect([...meter.touched]).toEqual(["src/a.ts"]);
    expect(meter.finalText).toBe("final words");
    expect(meter.reportedCostUsd).toBe(0);
  });

  it("reads a real recorded session", () => {
    const meter = meterOf(DelegatedCliKind.Codex, "codex-text.jsonl");
    expect(meter.toolCallCount).toBe(0);
    expect(meter.inputTokens).toBe(15289);
    expect(meter.finalText).toContain("Hello from the fixture");
  });
});

describe("the agy stream", () => {
  it("counts a tool step once, a subagent step, and reads the result", () => {
    const meter = meterOf(DelegatedCliKind.Agy, "agy-session.jsonl");
    expect(meter.toolCallCount).toBe(1);
    expect(meter.subagentCount).toBe(1);
    expect([meter.inputTokens, meter.outputTokens]).toEqual([1200, 80]);
    expect(meter.finalText).toBe("all done");
  });

  it("never throws on a shape it does not know", () => {
    const parser = parserFor(DelegatedCliKind.Agy);
    for (const line of [
      '{"event":"step_update"}',
      '{"event":"mystery"}',
      "[1,2]",
      "{",
      '{"event":"result"}',
    ]) {
      expect(() => parser.parse(line)).not.toThrow();
    }
  });
});

describe("the session meter", () => {
  const limits = { maxUsd: 1, maxTokens: 1000, stallSeconds: 5, timeoutSeconds: 60 };

  it("breaches on tokens, on USD (reported or estimated), on silence and on the total time", () => {
    const meter = new SessionMeter(0);
    expect(meter.breach(limits, 1000, 0)).toBeUndefined();
    meter.apply(
      {
        progress: true,
        toolCalls: 0,
        subagents: 0,
        touchedFiles: [],
        usage: { inputTokens: 900, outputTokens: 101 },
      },
      1000,
    );
    expect(meter.breach(limits, 1000, 0)).toBe("budget-exceeded");

    const priced = new SessionMeter(0);
    priced.apply(
      {
        progress: true,
        toolCalls: 0,
        subagents: 0,
        touchedFiles: [],
        usage: { inputTokens: 500, outputTokens: 0, costUsd: 1.5 },
      },
      1,
    );
    expect(priced.breach(limits, 1, 0)).toBe("budget-exceeded");

    const estimated = new SessionMeter(0);
    estimated.apply(
      {
        progress: true,
        toolCalls: 0,
        subagents: 0,
        touchedFiles: [],
        usage: { inputTokens: 600, outputTokens: 0 },
      },
      1,
    );
    expect(
      estimated.breach({ ...limits, usdPerMillionTokens: { input: 2000, output: 0 } }, 1, 0),
    ).toBe("budget-exceeded");

    const quiet = new SessionMeter(0);
    expect(quiet.breach(limits, 5001, 0)).toBe("stall-timeout");
    expect(quiet.breach(limits, 4999, 0)).toBeUndefined();
    quiet.apply({ progress: true, toolCalls: 0, subagents: 0, touchedFiles: [] }, 59_000);
    expect(quiet.breach(limits, 61_000, 0)).toBe("stall-timeout");
  });

  it("never walks a total back", () => {
    const meter = new SessionMeter(0);
    meter.apply(
      {
        progress: true,
        toolCalls: 0,
        subagents: 0,
        touchedFiles: [],
        usage: { inputTokens: 500, outputTokens: 50 },
      },
      1,
    );
    meter.apply(
      {
        progress: true,
        toolCalls: 0,
        subagents: 0,
        touchedFiles: [],
        usage: { inputTokens: 100, outputTokens: 10 },
      },
      2,
    );
    expect([meter.inputTokens, meter.outputTokens]).toEqual([500, 50]);
  });
});
