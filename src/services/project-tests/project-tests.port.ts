import { Port } from "@agboss/core";
import type { ProjectDir } from "../agboss-cli/agboss-cli.ports.js";

export interface ProjectTestRun {
  readonly exitCode: number;
  /** The end of what the tests printed. */
  readonly output: string;
}

/** Runs the target project's own test command in the execution's worktree. */
@Port({ effect: "writes-external" })
export abstract class ProjectTestPort {
  abstract run(dir: ProjectDir, signal: AbortSignal): Promise<ProjectTestRun>;
}
