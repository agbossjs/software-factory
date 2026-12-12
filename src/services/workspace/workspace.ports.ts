import { Port } from "@agboss/core";
import type { BoundaryPolicy } from "./boundary-policy.js";

/** An execution's worktree and what a node may do in it. */
export interface WorkspaceRef {
  readonly worktreePath: string;
  readonly policy: BoundaryPolicy;
}

export interface SearchHit {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** Reading files of the target directory. */
@Port({ effect: "reads" })
export abstract class WorkspaceReadPort {
  /** The target directory must exist inside the worktree for real, symlinks followed. */
  abstract checkTarget(worktreePath: string, subPath: string): Promise<void>;
  abstract readFile(ref: WorkspaceRef, path: string): Promise<string>;
  abstract search(ref: WorkspaceRef, query: string, glob?: string): Promise<readonly SearchHit[]>;
}

/** Writing files of the target directory, inside the boundary policy only. */
@Port({
  effect: "writes-idempotent",
  reason:
    "a keyed write of one file in the execution's isolated worktree: the same write twice leaves the same file",
})
export abstract class WorkspaceWritePort {
  abstract writeFile(ref: WorkspaceRef, path: string, content: string): Promise<void>;
  abstract editFile(
    ref: WorkspaceRef,
    path: string,
    oldText: string,
    newText: string,
  ): Promise<void>;
}
