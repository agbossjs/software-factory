import { isAbsolute, relative, resolve } from "node:path";
import { DirtyWorktreeError } from "../../errors/factory-errors.js";
import type { GitWorktreeReadPort, GitWorktreeWritePort } from "../git/git-worktree.ports.js";
import { violations, type BoundaryPolicy } from "../workspace/boundary-policy.js";

/** What the worktree looked like before the session. */
export interface WorkspaceSnapshot {
  readonly worktreePath: string;
  readonly head: string;
}

export interface BoundaryInspection {
  /** Every path the session changed, as paths of the worktree root. */
  readonly changed: readonly string[];
  /** The ones it may not have changed. */
  readonly violations: readonly string[];
}

/**
 * Layer 1 of the cage: a git snapshot before the session and an inspection after it. It never
 * trusts what the CLI says it touched: `git status` (staged, unstaged, untracked, renames) and
 * the commits the session made since the snapshot are the changes. A violation is reverted to
 * the snapshot's HEAD, tracked and untracked files alike.
 */
export class WorkspaceBoundaryGuard {
  constructor(
    private readonly reads: GitWorktreeReadPort,
    private readonly writes: GitWorktreeWritePort,
    private readonly policy: BoundaryPolicy,
  ) {}

  /** Records HEAD; a worktree that is not clean cannot be told apart from the session's work, so it is refused. */
  async snapshot(worktreePath: string): Promise<WorkspaceSnapshot> {
    const dirty = await this.reads.status(worktreePath);
    if (dirty.length > 0) throw new DirtyWorktreeError(dirty.map((entry) => entry.path));
    return { worktreePath, head: await this.reads.head(worktreePath) };
  }

  async inspect(snapshot: WorkspaceSnapshot): Promise<BoundaryInspection> {
    const status = await this.reads.status(snapshot.worktreePath);
    const committed = await this.reads.diffNames(snapshot.worktreePath, snapshot.head);
    const changed = [...new Set([...status.map((entry) => entry.path), ...committed])].sort();
    return { changed, violations: violations(changed, this.policy) };
  }

  /** Puts the worktree back to the snapshot. */
  revert(snapshot: WorkspaceSnapshot): Promise<void> {
    return this.writes.revert(snapshot.worktreePath, snapshot.head);
  }
}

/**
 * The files a session says it wrote that are not in its worktree at all: git cannot see or undo
 * them, so they are reported as violations on the CLI's own word.
 */
export function writesOutside(
  worktreePath: string,
  claimed: ReadonlySet<string>,
): readonly string[] {
  const root = resolve(worktreePath);
  return [...claimed].filter((file) => {
    if (!isAbsolute(file)) return file.split("/").includes("..");
    const rel = relative(root, resolve(file));
    return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
  });
}

/** A path the session claims to have written, as a path of the worktree root when it is inside it. */
export function insideOf(worktreePath: string, file: string): string | undefined {
  const rel = isAbsolute(file) ? relative(resolve(worktreePath), resolve(file)) : file;
  return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}
