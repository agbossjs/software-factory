import { Enum, Float, Integer, List, Text } from "@agboss/core/dto";
import { DelegatedCliKind } from "../config/factory-config.js";

export const TERMINATED_REASONS = [
  "completed",
  "budget-exceeded",
  "stall-timeout",
  "boundary-violation",
  "non-zero-exit",
] as const;

export type TerminatedReason = (typeof TERMINATED_REASONS)[number];

/** What a delegated CLI session did, read from its JSON stream: kept in the trace even when it was killed. */
export class SessionDigestDto {
  @Enum(DelegatedCliKind, { prompt: "the CLI that ran" })
  cli!: DelegatedCliKind;

  @Integer({ prompt: "tool calls the session made", min: 0 })
  toolCallCount!: number;

  @Integer({ prompt: "subagents the session started", min: 0 })
  subagentCount!: number;

  @Integer({ prompt: "input tokens", min: 0 })
  inputTokens!: number;

  @Integer({ prompt: "output tokens", min: 0 })
  outputTokens!: number;

  @Float({ prompt: "the cost the CLI reported, USD", min: 0 })
  costUsd!: number;

  @Integer({ prompt: "how long the session ran, ms", min: 0 })
  durationMs!: number;

  @List(Text, { prompt: "the files the session touched" })
  touchedFiles!: string[];

  @Enum(TERMINATED_REASONS, { prompt: "why the session ended" })
  terminatedReason!: TerminatedReason;
}
