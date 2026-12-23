import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/** An entry named `.git` (in any case) below the worktree's root. */
export interface NestedGitEntry {
  /** The path relative to the worktree root. */
  readonly path: string;
  readonly symlink: boolean;
}

/**
 * Every entry named `.git`, in any letter case, below the worktree's root — its own `.git` aside.
 * git never shows such an entry (`status`, `ls-files` and `clean` skip it), so a session could hide
 * one: a nested repository, or a link a sandbox's bind mount would follow. Links are not followed.
 */
export async function nestedGitEntries(worktreePath: string): Promise<readonly NestedGitEntry[]> {
  const found: NestedGitEntry[] = [];
  const walk = async (relativeDir: string): Promise<void> => {
    const entries = await readdir(join(worktreePath, relativeDir), { withFileTypes: true });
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

/** Removes every nested `.git` entry (a link is removed, never followed). */
export async function removeNestedGitEntries(worktreePath: string): Promise<void> {
  for (const entry of await nestedGitEntries(worktreePath)) {
    const full = join(worktreePath, entry.path);
    if ((await lstat(full).catch(() => undefined)) !== undefined) {
      await rm(full, { recursive: true, force: true });
    }
  }
}
