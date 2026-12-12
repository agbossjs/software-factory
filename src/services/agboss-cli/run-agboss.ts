import type { Clock } from "@agboss/core";
import { childEnvOf, runBounded } from "../process/run-bounded.js";
import type { AgbossRun } from "./agboss-cli.ports.js";

const TEN_MINUTES = 10 * 60 * 1000;

function envelopeOf(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

/** Runs `binary argv` in `cwd` (no shell, an allowlisted environment); a non-zero exit is a result. */
export async function runAgboss(
  binary: string,
  cwd: string,
  argv: readonly string[],
  clock: Clock,
  timeoutMs = TEN_MINUTES,
): Promise<AgbossRun> {
  const run = await runBounded(binary, argv, {
    cwd,
    env: childEnvOf(process.env),
    timeoutMs,
    clock,
  });
  return {
    exitCode: run.timedOut ? 124 : run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    envelope: envelopeOf(run.stdout),
  };
}
