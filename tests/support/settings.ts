import { Clock, Logger, type InferEnv, type LogEntry } from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";
import { factoryEnv } from "../../src/environments/factory.env.js";

export type Settings = InferEnv<typeof factoryEnv>;

/** The factory's variables with test values; every key can be overridden. */
export const testSettings = (over: Partial<Settings> = {}): Settings => ({
  profile: "anthropic-api",
  profilesDir: "profiles",
  worktreeRoot: ".factory/worktrees",
  slotsDir: ".factory/slots",
  agbossBinary: "agboss",
  npmBinary: "npm",
  claudeBinary: "claude",
  codexBinary: "codex",
  agyBinary: "agy",
  maxHeavyChecks: 3,
  ...over,
});

/** A real clock for tests of real processes (the framework's own `VirtualClock` cannot wait on one). */
export class RealClock extends Clock {
  override now(): Date {
    return new Date();
  }
  override sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted === true) {
        resolve();
        return;
      }
      const timer = setTimeout(done, delay);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

export class MemoryLogger extends Logger {
  readonly entries: LogEntry[] = [];
  override write(entry: LogEntry): void {
    this.entries.push(entry);
  }
}
