/** What one line of a CLI's JSON stream tells. */
export interface ParsedEvent {
  /** The session moved: it said or did something. A heartbeat, a rate-limit note or a log line is no progress. */
  readonly progress: boolean;
  readonly toolCalls: number;
  readonly subagents: number;
  /** Files the event says the session wrote (a hint; the git diff is the authority). */
  readonly touchedFiles: readonly string[];
  /** Running totals of what the session used so far, when the event carries them. */
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd?: number;
  };
  /** The session's last word: set on the event that ends it. */
  readonly final?: { readonly text: string; readonly isError: boolean };
}

/** Reads one CLI's stream; a parser keeps what it needs between lines (one parser per session). */
export interface StreamParser {
  parse(line: string): ParsedEvent;
}

export const NO_EVENT: ParsedEvent = {
  progress: false,
  toolCalls: 0,
  subagents: 0,
  touchedFiles: [],
};
