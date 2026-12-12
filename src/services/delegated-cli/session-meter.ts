import type { TerminatedReason } from "../../dto/session-digest.dto.js";
import type { ParsedEvent } from "./stream-parsers/types.js";

/** What a session may use before the cage kills it. */
export interface SessionLimits {
  readonly maxUsd: number;
  readonly maxTokens: number;
  /** Silence (no progress event) longer than this is a stall. */
  readonly stallSeconds: number;
  /** The whole session's wall time. */
  readonly timeoutSeconds: number;
  /** Prices to estimate a running cost with when the CLI reports none (a plan prices nothing). */
  readonly usdPerMillionTokens?: { readonly input: number; readonly output: number };
}

/** Adds up the events of one session and says when it has used more than it may. */
export class SessionMeter {
  toolCallCount = 0;
  subagentCount = 0;
  inputTokens = 0;
  outputTokens = 0;
  reportedCostUsd = 0;
  readonly touched = new Set<string>();
  finalText: string | undefined;
  finalIsError = false;
  /** Monotonic ms of the last progress event. */
  lastProgressAt: number;

  constructor(startedAt: number) {
    this.lastProgressAt = startedAt;
  }

  apply(event: ParsedEvent, now: number): void {
    this.toolCallCount += event.toolCalls;
    this.subagentCount += event.subagents;
    for (const file of event.touchedFiles) this.touched.add(file);
    if (event.usage !== undefined) {
      // totals only grow: a stream that repeats an older total must not walk the meter back
      this.inputTokens = Math.max(this.inputTokens, event.usage.inputTokens);
      this.outputTokens = Math.max(this.outputTokens, event.usage.outputTokens);
      this.reportedCostUsd = Math.max(this.reportedCostUsd, event.usage.costUsd ?? 0);
    }
    if (event.final !== undefined) {
      this.finalText = event.final.text;
      this.finalIsError = event.final.isError;
    }
    if (event.progress) this.lastProgressAt = now;
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens;
  }

  costUsd(limits: SessionLimits): number {
    const prices = limits.usdPerMillionTokens;
    const estimated =
      prices === undefined
        ? 0
        : (this.inputTokens * prices.input + this.outputTokens * prices.output) / 1_000_000;
    return Math.max(this.reportedCostUsd, estimated);
  }

  /** `budget-exceeded`, `stall-timeout` or `undefined` while the session is within its limits. */
  breach(limits: SessionLimits, now: number, startedAt: number): TerminatedReason | undefined {
    if (this.totalTokens > limits.maxTokens || this.costUsd(limits) > limits.maxUsd)
      return "budget-exceeded";
    if (now - startedAt > limits.timeoutSeconds * 1000) return "stall-timeout";
    if (now - this.lastProgressAt > limits.stallSeconds * 1000) return "stall-timeout";
    return undefined;
  }
}
