import type { Clock } from "@agboss/core";
import { runBounded } from "../../process/run-bounded.js";

/** What one sandbox program call (`docker network create`, `bwrap --version`, …) gave back. */
export interface SandboxCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs a sandbox program with no shell and a bounded time; a test passes a fake one. */
export type RunSandboxCommand = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  inheritedFiles?: readonly string[],
) => Promise<SandboxCommandResult>;

/** The real runner: a process group of its own, killed at the timeout. */
export const hostSandboxCommand =
  (clock: Clock): RunSandboxCommand =>
  (command, args, env, timeoutMs, inheritedFiles) =>
    runBounded(command, args, {
      cwd: "/",
      env,
      timeoutMs,
      clock,
      ...(inheritedFiles === undefined ? {} : { inheritedFiles }),
    });
