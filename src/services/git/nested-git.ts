import { lstat, open, readdir, realpath, rename, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { InvalidTargetError, WorktreeGoneError } from "../../errors/factory-errors.js";
import {
  deleteQuarantine,
  DIRECTORY,
  makeQuarantine,
  refuseLive,
  renameUnlocking,
  type RemovalDeps,
} from "./remove-tree.js";

/** An entry named `.git` (in any case) below the worktree's root. */
export interface NestedGitEntry {
  /** The path relative to the worktree root. */
  readonly path: string;
  readonly symlink: boolean;
  /** A directory that cannot be listed: what is below it cannot be known. */
  readonly unreadable?: boolean;
}

/**
 * Every entry named `.git`, in any letter case, below the worktree's root — its own `.git` aside.
 * git never shows such an entry (`status`, `ls-files` and `clean` skip it), so a session could hide
 * one: a nested repository, or a link a sandbox's bind mount would follow. Links are not followed.
 */
export async function nestedGitEntries(worktreePath: string): Promise<readonly NestedGitEntry[]> {
  const found: NestedGitEntry[] = [];
  const walk = async (relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(worktreePath, relativeDir), { withFileTypes: true });
    } catch (error) {
      if (relativeDir === "" && (error as { code?: unknown }).code === "ENOENT") {
        throw new WorktreeGoneError(worktreePath);
      }
      if (relativeDir === "") {
        throw new InvalidTargetError(
          `the worktree ${worktreePath} cannot be read (${String((error as { code?: unknown }).code)}): refused`,
        );
      }
      // a directory locked or swapped away during the walk hides what is below it
      found.push({ path: relativeDir, symlink: false, unreadable: true });
      return;
    }
    for (const entry of entries) {
      const path = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.name.toLowerCase() === ".git") {
        if (relativeDir !== "") found.push({ path, symlink: entry.isSymbolicLink() });
        continue;
      }
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk("");
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * A handle on the directory at `path`, `undefined` for a link, a file or a locked directory. While
 * it is open the inode cannot be freed: another directory put in its place has another number
 * (ext4 gives a freed number to the next one made, and dev + ino alone would then match).
 */
const pinned = (path: string): Promise<FileHandle | undefined> =>
  open(path, DIRECTORY).catch(() => undefined);

/** A test's hooks into the walk (a change simulated at the worst moment). */
export interface NestedGitHooks {
  readonly beforeDescent?: (dir: string) => void;
  readonly beforeRemove?: (path: string) => void;
  readonly deps?: RemovalDeps;
}

/**
 * Removes every nested `.git` entry (a link is removed, never followed). The whole worktree is first
 * renamed into a private 0700 quarantine next to it; each entry found there (by a walk that does
 * not enter a link, nor a directory that is not where it looked) is moved to a flat name right under
 * the quarantine and checked to be the entry it saw; the worktree goes back, and the quarantine with
 * the entries is removed by `deleteQuarantine` (no live process, sandboxed on macOS). When anything
 * fails, nothing more is moved or removed and the error names the quarantine, which stays.
 */
export async function removeNestedGitEntries(
  worktreePath: string,
  hooks: NestedGitHooks = {},
): Promise<void> {
  refuseLive(worktreePath);
  const real = await realpath(worktreePath);
  const quarantine = await makeQuarantine(dirname(real));
  const held = join(quarantine, basename(real));
  await renameUnlocking(real, held);
  const keep = (reason: string): Error =>
    new InvalidTargetError(`${reason}: kept in the quarantine ${quarantine}`);
  let moved = 0;
  const walk = async (dir: string): Promise<void> => {
    if (dir !== held) hooks.beforeDescent?.(dir);
    const seen = await lstat(dir).catch(() => undefined);
    // a directory replaced by a link or a file is not entered
    if (seen?.isDirectory() !== true) return;
    const unchanged = async (): Promise<boolean> => {
      const now = await lstat(dir).catch(() => undefined);
      const resolved = await realpath(dir).catch(() => undefined);
      return now?.dev === seen.dev && now.ino === seen.ino && resolved === dir;
    };
    if (!(await unchanged())) throw keep(`${dir} is not where the walk looked`);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase() === ".git") {
        if (dir === held) continue;
        const pin = await pinned(path);
        try {
          const looked = await (pin === undefined ? lstat(path) : pin.stat());
          if (!(await unchanged())) throw new Error(`${dir} changed`);
          const flat = join(quarantine, `entry-${String(moved)}`);
          moved += 1;
          hooks.beforeRemove?.(path);
          await renameUnlocking(path, flat);
          const there = await lstat(flat);
          if (there.dev !== looked.dev || there.ino !== looked.ino) {
            throw new Error(`${path} was not the entry that was looked at (now ${flat})`);
          }
        } catch (error) {
          throw keep(error instanceof Error ? error.message : String(error));
        } finally {
          await pin?.close();
        }
        continue;
      }
      if (entry.isDirectory()) await walk(path);
    }
  };
  try {
    await walk(held);
  } catch (error) {
    // the worktree goes back where it was; what was moved out stays in the quarantine
    const back = await rename(held, real).then(
      () => "the worktree is back in place",
      () => "the worktree is still in it",
    );
    const reason = error instanceof Error ? error.message : String(error);
    throw reason.includes(quarantine)
      ? error
      : new InvalidTargetError(`${reason}: ${back}; the quarantine ${quarantine} is kept`);
  }
  await rename(held, real);
  await deleteQuarantine(quarantine, hooks.deps);
}
