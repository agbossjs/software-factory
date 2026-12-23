import { withLiveMarker } from "../../git/remove-tree.js";
import { isAbsolute, relative } from "node:path";
import type { Clock } from "@agboss/core";
import type { FactoryProfile } from "../../../config/factory-config.js";
import { InvalidTargetError } from "../../../errors/factory-errors.js";
import { childEnvOf, runBounded, type BoundedRun } from "../../process/run-bounded.js";
import type { ProjectDir } from "../../agboss-cli/agboss-cli.ports.js";
import { sandboxFor } from "./sandbox-for.js";

export interface ProjectRun {
  /** The host's executable (`agboss`, `npm`) and its arguments. */
  readonly command: string;
  readonly args: readonly string[];
  /** The same command, by name, inside a container image. */
  readonly imageCommand: readonly string[];
  /** The execution's worktree (what a sandbox mounts) and the directory inside it to run in. */
  readonly dir: ProjectDir;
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
  profile: Pick<FactoryProfile, "isolation" | "container" | "osSandbox">,
  run: ProjectRun,
  clock: Clock,
): Promise<BoundedRun> {
  const { worktreePath, cwd } = run.dir;
  const inside = relative(worktreePath, cwd);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new InvalidTargetError(`"${cwd}" is not inside the worktree ${worktreePath}`);
  }
  const sandbox = sandboxFor(profile, { clock, source: process.env });
  await sandbox.ensureAvailable();
  // the worktree comes from the execution, never from what is on disk: a .git a session planted
  // further down must not decide what a sandbox mounts
  // marked live until the sandbox proves the run over: no removal touches the tree before
  return withLiveMarker(worktreePath, async () => {
    const prepared = await sandbox.prepare(
      { command: run.command, args: run.args, stdin: "", cwd, env: childEnvOf(process.env) },
      { worktreePath, imageCommand: run.imageCommand },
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
  });
}
