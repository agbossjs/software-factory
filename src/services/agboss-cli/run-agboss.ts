import type { Clock } from "@agboss/core";
import type { FactoryProfile } from "../../config/factory-config.js";
import { runProjectCode } from "../delegated-cli/sandbox/run-sandboxed.js";
import type { AgbossRun, ProjectDir } from "./agboss-cli.ports.js";

const TEN_MINUTES = 10 * 60 * 1000;

function envelopeOf(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Runs `binary argv` in `dir.cwd` (no shell, an allowlisted environment) inside the profile's sandbox
 * (`agboss` loads the target's code); a non-zero exit is a result. In a container the target's own
 * `agboss` runs (`npx --no-install agboss`).
 */
export async function runAgboss(
  profile: Pick<FactoryProfile, "isolation" | "container" | "osSandbox">,
  binary: string,
  dir: ProjectDir,
  argv: readonly string[],
  clock: Clock,
  timeoutMs = TEN_MINUTES,
): Promise<AgbossRun> {
  const run = await runProjectCode(
    profile,
    {
      command: binary,
      args: argv,
      imageCommand: ["npx", "--no-install", "agboss"],
      dir,
      timeoutMs,
    },
    clock,
  );
  return {
    exitCode: run.timedOut ? 124 : run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    envelope: envelopeOf(run.stdout),
  };
}
