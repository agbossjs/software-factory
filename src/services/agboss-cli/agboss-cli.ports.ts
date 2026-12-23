import { Port } from "@agboss/core";

/**
 * Where a run of the target's code happens: the execution's worktree (what a sandbox mounts, known
 * from the execution, never discovered on disk) and the directory inside it the command runs in.
 */
export interface ProjectDir {
  readonly worktreePath: string;
  readonly cwd: string;
}

/** What an `agboss` run gave: its exit code is a result, not a failure of the call. */
export interface AgbossRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The `--json` envelope when stdout is one JSON object, else `undefined`. */
  readonly envelope: unknown;
}

/** `agboss` commands that only look (`check`, `describe`, `explain`, `gate check`, `eval surfaces`, …). */
@Port({ effect: "reads" })
export abstract class AgbossCliReadPort {
  /** `agboss check --json` in `dir.cwd`: the `$0` language check. */
  abstract checkJson(dir: ProjectDir): Promise<AgbossRun>;
  /** Any other read command of the list. */
  abstract read(dir: ProjectDir, argv: readonly string[]): Promise<AgbossRun>;
}

/** `agboss` commands that write files or call a model (`create --yes`, `generate`, `eval run`, …). */
@Port({ effect: "writes-external" })
export abstract class AgbossCliWritePort {
  abstract write(dir: ProjectDir, argv: readonly string[]): Promise<AgbossRun>;
}
