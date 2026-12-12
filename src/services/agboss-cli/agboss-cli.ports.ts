import { Port } from "@agboss/core";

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
  /** `agboss check --json` in `cwd`: the `$0` language check. */
  abstract checkJson(cwd: string): Promise<AgbossRun>;
  /** Any other read command of the list. */
  abstract read(cwd: string, argv: readonly string[]): Promise<AgbossRun>;
}

/** `agboss` commands that write files or call a model (`create --yes`, `generate`, `eval run`, …). */
@Port({ effect: "writes-external" })
export abstract class AgbossCliWritePort {
  abstract write(cwd: string, argv: readonly string[]): Promise<AgbossRun>;
}
