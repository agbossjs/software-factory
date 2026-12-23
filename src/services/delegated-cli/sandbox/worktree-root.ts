import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { FactorySandboxUnavailableError } from "../../../errors/factory-errors.js";
import type { IsolationMode } from "../../../config/factory-config.js";

/**
 * The real paths of a worktree and of its `.git`, checked before a sandbox bind-mounts them: the
 * `.git` must be a plain file or directory (never a link: a mount follows it, to any host path),
 * and its real path must be the worktree's real path + `/.git`. Anything else refuses the run.
 */
export async function checkedWorktree(
  mode: IsolationMode,
  worktreePath: string,
): Promise<{ readonly root: string; readonly dotGit: string }> {
  const refuse = (reason: string): FactorySandboxUnavailableError =>
    new FactorySandboxUnavailableError(mode, `the worktree ${worktreePath} ${reason}`);
  const root = await realpath(worktreePath).catch(() => undefined);
  if (root === undefined) throw refuse("does not exist");
  const dotGit = join(root, ".git");
  const stat = await lstat(dotGit).catch(() => undefined);
  if (stat === undefined) throw refuse("has no .git to mount read-only");
  if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) {
    throw refuse("has a .git that is not a plain file or directory");
  }
  if ((await realpath(dotGit)) !== dotGit) throw refuse("has a .git that resolves elsewhere");
  return { root, dotGit };
}
