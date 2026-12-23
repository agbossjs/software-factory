import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "@agboss/core";
import { IsolationMode, type FactoryProfile } from "../../../config/factory-config.js";
import { InvalidTargetError } from "../../../errors/factory-errors.js";
import { childEnvOf, runBounded, type BoundedRun } from "../../process/run-bounded.js";
import { sandboxFor } from "./sandbox-for.js";

/**
 * The worktree `cwd` stands in: the nearest directory, `cwd` included, that holds a `.git`. The
 * sandbox mounts that directory and nothing above it.
 */
export async function worktreeRootOf(cwd: string): Promise<string> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if ((await lstat(join(dir, ".git")).catch(() => undefined)) !== undefined) return dir;
    if (dirname(dir) === dir) {
      throw new InvalidTargetError(`"${cwd}" is not inside a git worktree`);
    }
  }
}

export interface ProjectRun {
  /** The host's executable (`agboss`, `npm`) and its arguments. */
  readonly command: string;
  readonly args: readonly string[];
  /** The same command, by name, inside a container image. */
  readonly imageCommand: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * Runs the project's own code (`agboss check`, `npm test`) in the profile's sandbox, with no
 * network and no credential: after a delegated session the worktree holds code the session wrote,
 * and loading it on the host would undo the sandbox the session ran in. Under
 * `IsolationMode.HostPostCheck` it runs on the host, as that mode says. A sandbox that cannot be
 * had is a `FactorySandboxUnavailableError`, never a host run.
 */
export async function runProjectCode(
  profile: Pick<FactoryProfile, "isolation" | "container">,
  run: ProjectRun,
  clock: Clock,
): Promise<BoundedRun> {
  const sandbox = sandboxFor(profile, { clock, source: process.env });
  await sandbox.ensureAvailable();
  const prepared = await sandbox.prepare(
    { command: run.command, args: run.args, stdin: "", cwd: run.cwd, env: childEnvOf(process.env) },
    {
      // on the host nothing is mounted: the target need not even be a worktree
      worktreePath:
        profile.isolation === IsolationMode.HostPostCheck ? run.cwd : await worktreeRootOf(run.cwd),
      imageCommand: run.imageCommand,
    },
  );
  try {
    return await runBounded(prepared.launch.command, prepared.launch.args, {
      cwd: prepared.launch.cwd,
      env: prepared.launch.env,
      timeoutMs: run.timeoutMs,
      clock,
      ...(prepared.launch.onSpawn === undefined ? {} : { onSpawn: prepared.launch.onSpawn }),
      ...(prepared.launch.inheritedFiles === undefined
        ? {}
        : { inheritedFiles: prepared.launch.inheritedFiles }),
      ...(run.signal === undefined ? {} : { signal: run.signal }),
    });
  } finally {
    await prepared.teardown();
  }
}
