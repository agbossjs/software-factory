import { Port } from "@agboss/core";
import type { NestedGitEntry } from "./nested-git.js";
import type { ChangedPath } from "./porcelain.js";

/** A worktree made for one execution. */
export interface WorktreeHandle {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly headSha: string;
}

/** Reading a repository and its worktrees: what is changed, where HEAD is, which worktrees exist. */
@Port({ effect: "reads" })
export abstract class GitWorktreeReadPort {
  abstract status(worktreePath: string): Promise<readonly ChangedPath[]>;
  abstract head(worktreePath: string): Promise<string>;
  /** The paths that differ between two commits (`to` defaults to HEAD). */
  abstract diffNames(worktreePath: string, from: string, to?: string): Promise<readonly string[]>;
  abstract worktreePathOf(executionId: string): string;
  /** A digest of the `.git` file, the gitdir, the common config and the hooks: what steers a git command here. */
  abstract metadataDigest(worktreePath: string): Promise<string>;
  /** The files git ignores, each with a signature: `git status` shows none of their changes. */
  abstract ignoredSignature(worktreePath: string): Promise<Readonly<Record<string, string>>>;
  /** The submodule entries (gitlinks, mode 160000) of the worktree's index: path → object id. */
  abstract gitlinks(worktreePath: string): Promise<Readonly<Record<string, string>>>;
  /** The submodule entries of a commit's tree: path → object id. */
  abstract treeGitlinks(
    worktreePath: string,
    ref: string,
  ): Promise<Readonly<Record<string, string>>>;
  /** Every entry named `.git` below the worktree's root: git shows none of them. */
  abstract nestedGitEntries(worktreePath: string): Promise<readonly NestedGitEntry[]>;
}

/** Changing worktrees: each call is safe to repeat (it ends in the same state). */
@Port({
  effect: "writes-idempotent",
  reason:
    "a worktree keyed by execution id: adding an existing one is a no-op, removing a missing one is a no-op, reverting twice is the same",
})
export abstract class GitWorktreeWritePort {
  abstract addWorktree(input: {
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly executionId: string;
  }): Promise<WorktreeHandle>;

  abstract removeWorktree(input: {
    readonly repoPath: string;
    readonly executionId: string;
  }): Promise<void>;

  /** The diff of everything changed since `head`, new files included (they are marked intent-to-add in this worktree's index). */
  abstract preparePatch(worktreePath: string, head: string): Promise<string>;

  /** Puts the worktree back to `head`: tracked, untracked and ignored files, nested repositories and `.git` entries alike. */
  abstract revert(worktreePath: string, head: string): Promise<void>;
}
