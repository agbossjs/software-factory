import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

const read = (path: string): Promise<string> => readFile(path, "utf8").catch(() => "<missing>");

/** The gitdir a worktree's `.git` file points at (a plain `.git` directory is its own gitdir). */
async function gitDirOf(worktreePath: string): Promise<string> {
  const dotGit = join(worktreePath, ".git");
  if ((await lstat(dotGit)).isDirectory()) return dotGit;
  const pointer = /^gitdir:\s*(.+)$/mu.exec(await read(dotGit))?.[1]?.trim() ?? "";
  return isAbsolute(pointer) ? pointer : resolve(worktreePath, pointer);
}

async function hooksOf(commonDir: string): Promise<string> {
  const names = await readdir(join(commonDir, "hooks")).catch(() => [] as string[]);
  const parts = await Promise.all(
    names.sort().map(async (name) => `${name}=${await read(join(commonDir, "hooks", name))}`),
  );
  return parts.join("\n");
}

/**
 * A digest of everything that decides what a git command run in the worktree does: the `.git`
 * file, the worktree's gitdir (its pointer files and `config.worktree`), the common dir's config
 * and hooks. A session that changes any of them makes the digest differ, and no git command may
 * be run in the worktree after that.
 */
export async function gitMetadataDigest(worktreePath: string): Promise<string> {
  const gitDir = await gitDirOf(worktreePath);
  const commonRef = (await read(join(gitDir, "commondir"))).trim();
  const commonDir = commonRef === "<missing>" ? gitDir : resolve(gitDir, commonRef);
  const parts = [
    await read(join(worktreePath, ".git")).catch(() => "<directory>"),
    gitDir,
    ...(await Promise.all(
      [
        join(gitDir, "gitdir"),
        join(gitDir, "commondir"),
        join(gitDir, "config.worktree"),
        join(commonDir, "config"),
        join(commonDir, "info/exclude"),
      ].map(read),
    )),
    await hooksOf(commonDir),
  ];
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** `path → size:mtime:inode` of every file git ignores: what changed in them cannot be shown by `git status`. */
export async function signatureOf(
  worktreePath: string,
  paths: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const entries = await Promise.all(
    paths.map(async (path) => {
      const stat = await lstat(join(worktreePath, path)).catch(() => undefined);
      return [
        path,
        stat === undefined
          ? "gone"
          : `${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ino)}`,
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/** The paths added, changed or removed between two signatures. */
export function changedBetween(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}
