import { isAbsolute, relative, resolve } from "node:path";
import {
  BoundaryViolationError,
  DirtyWorktreeError,
  InvalidTargetError,
} from "../../errors/factory-errors.js";
import { changedBetween, metadataChangeOf, metadataUnchanged } from "../git/git-integrity.js";
import type {
  GitWorktreeReadPort,
  GitWorktreeWritePort,
  WorktreeRef,
} from "../git/git-worktree.ports.js";
import { violations, type BoundaryPolicy } from "../workspace/boundary-policy.js";

/** What the worktree looked like before the session. */
export interface WorkspaceSnapshot {
  readonly worktree: WorktreeRef;
  readonly head: string;
  readonly metadata: string;
  readonly ignored: Readonly<Record<string, string>>;
  /** The submodule entries of the index, and of HEAD's tree: path → object id. */
  readonly gitlinks: Readonly<Record<string, string>>;
  readonly headGitlinks: Readonly<Record<string, string>>;
  /** The hook directories the repository's tool config named before the session. */
  readonly hookDirs: readonly string[];
}

export interface BoundaryInspection {
  /** Every path the session changed, as paths of the worktree root. */
  readonly changed: readonly string[];
  /** The ones it may not have changed. */
  readonly violations: readonly string[];
  /** The `.git` file, the gitdir, the config or the hooks changed: no git command may run here any more. */
  readonly tampered: boolean;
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
    /** macOS `os-sandbox`: a revert discards (an escaped process may race git's walk). */
    private readonly discardOnRevert = false,
  ) {}

  /** Records HEAD; a worktree that is not clean cannot be told apart from the session's work, so it is refused. */
  async snapshot(worktree: WorktreeRef, recorded?: string): Promise<WorkspaceSnapshot> {
    // the config is checked (and refused when it names a program) before git is asked anything
    const metadata = await this.reads.metadataDigest(worktree);
    // what changed since the worktree was made (an earlier node, the host) is not a baseline: the
    // worktree goes, by file-system operations only
    if (recorded !== undefined && !metadataUnchanged(recorded, metadata)) {
      const refusal = new BoundaryViolationError([
        `.git (the worktree's git metadata changed since it was made: ${metadataChangeOf(recorded, metadata, worktree.gitDir)})`,
      ]);
      try {
        await this.writes.discardTampered(worktree);
      } catch (cleanup) {
        Object.assign(refusal, { cause: cleanup });
      }
      throw refusal;
    }
    const nested = await this.reads.nestedGitEntries(worktree);
    if (nested.length > 0) {
      throw new InvalidTargetError(
        `the worktree holds a .git entry below its root (${nested.map((entry) => entry.path).join(", ")})`,
      );
    }
    const dirty = await this.reads.status(worktree);
    if (dirty.length > 0) throw new DirtyWorktreeError(dirty.map((entry) => entry.path));
    return {
      worktree,
      head: await this.reads.head(worktree),
      metadata,
      ignored: await this.reads.ignoredSignature(worktree),
      gitlinks: await this.reads.gitlinks(worktree),
      headGitlinks: await this.reads.treeGitlinks(worktree, "HEAD"),
      hookDirs: await this.reads.hookSourceDirs(worktree),
    };
  }

  /**
   * What changed since the snapshot. The git metadata is checked first and alone: if it changed,
   * nothing else is asked of git (a changed hook or config would run). Files git ignores are
   * compared by signature, and an ignored change counts like any other.
   */
  async inspect(snapshot: WorkspaceSnapshot): Promise<BoundaryInspection> {
    // a config that now names a program is as much a change as any other: the digest refuses it
    const digest = await this.reads.metadataDigest(snapshot.worktree).catch((error: unknown) => {
      if (error instanceof InvalidTargetError) return error;
      throw error;
    });
    if (typeof digest !== "string" || !metadataUnchanged(snapshot.metadata, digest)) {
      const what =
        typeof digest === "string"
          ? metadataChangeOf(snapshot.metadata, digest, snapshot.worktree.gitDir)
          : digest.message;
      return {
        changed: [".git"],
        violations: [`.git (the worktree's git metadata changed: ${what})`],
        tampered: true,
      };
    }
    // git shows no entry named .git, and git asked about the worktree would enter a nested
    // repository and honour its config (fsmonitor, hooks): any one stops here, before git runs —
    // the worktree is lost, its undo removes it without following a link
    const nested = await this.reads.nestedGitEntries(snapshot.worktree);
    if (nested.length > 0) {
      return {
        changed: nested.map((entry) => entry.path),
        violations: nested.map((entry) =>
          entry.unreadable === true
            ? `${entry.path} (a directory that cannot be read)`
            : `${entry.path} (a .git ${entry.symlink ? "link" : "entry"} inside the worktree)`,
        ),
        tampered: true,
      };
    }
    const status = await this.reads.status(snapshot.worktree);
    const committed = await this.reads.diffNames(snapshot.worktree, snapshot.head);
    const ignored = changedBetween(
      snapshot.ignored,
      await this.reads.ignoredSignature(snapshot.worktree),
    );
    const changed = [
      ...new Set([...status.map((entry) => entry.path), ...committed, ...ignored]),
    ].sort();
    // a submodule entry added, repointed or removed — in the index, or committed and the index
    // reset afterwards (HEAD's tree against the snapshot's): git would enter it later
    const gitlinks = [
      ...new Set([
        ...changedBetween(snapshot.gitlinks, await this.reads.gitlinks(snapshot.worktree)),
        ...changedBetween(
          snapshot.headGitlinks,
          await this.reads.treeGitlinks(snapshot.worktree, "HEAD"),
        ),
      ]),
    ].sort();
    // a link is never the session's to make or change, whatever its name or target: a link named
    // like anything ordinary can lead into a protected place, and no list of names closes that
    const links = await this.reads.linksAmong(snapshot.worktree, changed, [snapshot.head, "HEAD"]);
    const named = violations(changed, this.policy, snapshot.hookDirs);
    return {
      changed: [...new Set([...changed, ...gitlinks])].sort(),
      violations: [
        ...named,
        ...links
          .filter((path) => !named.includes(path))
          .map((path) => `${path} (a symbolic or hard link made or changed)`),
        ...gitlinks.map((path) => `${path} (a submodule entry added, repointed or removed)`),
      ],
      tampered: false,
    };
  }

  /** Removes a worktree whose git metadata cannot be trusted, with no git command. */
  discard(snapshot: WorkspaceSnapshot): Promise<void> {
    return this.writes.discardTampered(snapshot.worktree);
  }

  /**
   * Puts the worktree back to the snapshot. Under macOS `os-sandbox` it is discarded instead: a process
   * that escaped `os-sandbox` may still swap a directory for a link while git resets and cleans in
   * place (git walks by path); the removal is quarantined and sandboxed. Every revert is followed
   * by a refusal and the execution's undo, so nothing that was kept is lost.
   */
  revert(snapshot: WorkspaceSnapshot): Promise<void> {
    if (this.discardOnRevert) return this.writes.discardTampered(snapshot.worktree);
    return this.writes.revert(snapshot.worktree, snapshot.head);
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
