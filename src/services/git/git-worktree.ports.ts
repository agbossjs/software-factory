import { Port } from "@agboss/core";
import type { NestedGitEntry } from "./nested-git.js";
import type { ChangedPath } from "./porcelain.js";

/**
 * A worktree as git is run in it: its path and the gitdir the factory recorded when it made it.
 * Every git command names both (`--git-dir`, `--work-tree`): the `.git` pointer file in the
 * worktree, which the target's code can reach, is never what tells git where the repository is.
 */
export interface WorktreeRef {
  readonly worktreePath: string;
  readonly gitDir: string;
}

/** A worktree made for one execution. */
export interface WorktreeHandle extends WorktreeRef {
  /** The digest of its git metadata as made: any later git command is preceded by a check of it. */
  readonly metadataDigest: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly headSha: string;
}

/** Reading a repository and its worktrees: what is changed, where HEAD is, which worktrees exist. */
@Port({ effect: "reads" })
export abstract class GitWorktreeReadPort {
  abstract status(worktree: WorktreeRef): Promise<readonly ChangedPath[]>;
  abstract head(worktree: WorktreeRef): Promise<string>;
  /** The paths that differ between two commits (`to` defaults to HEAD). */
  abstract diffNames(worktree: WorktreeRef, from: string, to?: string): Promise<readonly string[]>;
  abstract worktreePathOf(executionId: string): string;
  /** A digest of the `.git` file, the gitdir, the common config and the hooks: what steers a git command here. */
  abstract metadataDigest(worktree: WorktreeRef): Promise<string>;
  /** The files git ignores, each with a signature: `git status` shows none of their changes. */
  abstract ignoredSignature(worktree: WorktreeRef): Promise<Readonly<Record<string, string>>>;
  /** The submodule entries (gitlinks, mode 160000) of the worktree's index: path → object id. */
  abstract gitlinks(worktree: WorktreeRef): Promise<Readonly<Record<string, string>>>;
  /** The submodule entries of a commit's tree: path → object id. */
  abstract treeGitlinks(
    worktree: WorktreeRef,
    ref: string,
  ): Promise<Readonly<Record<string, string>>>;
  /**
   * The ones of `paths` that are a symbolic link (in the worktree, in the index, or in the tree
   * of any of `refs`) or — on macOS, or with `hardLinks` — a file linked more than once.
   */
  abstract linksAmong(
    worktree: WorktreeRef,
    paths: readonly string[],
    refs: readonly string[],
    options?: { readonly hardLinks?: boolean },
  ): Promise<readonly string[]>;
  /** The hook directories the repository's tool config names (lefthook's `source_dir`). */
  abstract hookSourceDirs(worktree: WorktreeRef): Promise<readonly string[]>;
  /** Every entry named `.git` below the worktree's root: git shows none of them. */
  abstract nestedGitEntries(worktree: WorktreeRef): Promise<readonly NestedGitEntry[]>;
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
    /** The gitdir recorded when the worktree was made: only that admin entry is removed. */
    readonly gitDir?: string;
  }): Promise<void>;

  /** The diff of everything changed since `head`, new files included (they are marked intent-to-add in this worktree's index). */
  abstract preparePatch(worktree: WorktreeRef, head: string): Promise<string>;

  /** Removes a worktree whose git metadata cannot be trusted, without running git. */
  abstract discardTampered(worktree: WorktreeRef): Promise<void>;

  /** Removes the quarantines earlier removals kept, but none whose run may be live; gives those kept. */
  abstract sweepQuarantines(): Promise<readonly string[]>;

  /** Puts the worktree back to `head`: tracked, untracked and ignored files, nested repositories and `.git` entries alike. */
  abstract revert(worktree: WorktreeRef, head: string): Promise<void>;
}
