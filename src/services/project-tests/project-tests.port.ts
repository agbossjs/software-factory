import { Port } from "@agboss/core";

export interface ProjectTestRun {
  readonly exitCode: number;
  /** The end of what the tests printed. */
  readonly output: string;
}

/** Runs the target project's own test command in the execution's worktree. */
@Port({ effect: "writes-external" })
export abstract class ProjectTestPort {
  abstract run(cwd: string, signal: AbortSignal): Promise<ProjectTestRun>;
}
