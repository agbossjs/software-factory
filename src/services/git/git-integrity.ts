import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { InvalidTargetError } from "../../errors/factory-errors.js";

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
 * Config that makes git run a program or read more config: refused outright, so a repository that
 * has any is not worked in (fail closed) and no session can add it unnoticed (the digest).
 */
const CODE_IN_CONFIG =
  /^\s*\[\s*(filter|include|includeif|alias|credential|diff|merge|difftool|mergetool|gpg|sequence)\b|(fsmonitor|hookspath|sshcommand|external|textconv|pager|editor|attributesfile|askpass|program|cmd|command)\s*=/imu;

function refuseCode(configs: readonly string[]): void {
  const found = configs.find((text) => CODE_IN_CONFIG.test(text));
  if (found !== undefined)
    throw new InvalidTargetError(
      "the repository's git config names a program or includes more config (filter, include, alias, diff, fsmonitor, hooksPath, …): refused",
    );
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
  const configs = await Promise.all(
    [join(commonDir, "config"), join(gitDir, "config.worktree")].map(read),
  );
  refuseCode(configs);
  const parts = [
    await read(join(worktreePath, ".git")).catch(() => "<directory>"),
    gitDir,
    ...(await Promise.all(
      [
        join(gitDir, "gitdir"),
        join(gitDir, "commondir"),
        join(commonDir, "info/exclude"),
        join(commonDir, "info/attributes"),
        join(gitDir, "info/attributes"),
      ].map(read),
    )),
    ...configs,
    await hooksOf(commonDir),
  ];
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

const HASHED_BELOW = 256 * 1024;
const CHUNK = 64;

/** `path → size:mtime:ctime:inode:device:mode:content-hash` of every file git ignores: what changed in them cannot be shown by `git status`. */
export async function signatureOf(
  worktreePath: string,
  paths: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const entries: (readonly [string, string])[] = [];
  for (let from = 0; from < paths.length; from += CHUNK) {
    entries.push(
      ...(await Promise.all(
        paths.slice(from, from + CHUNK).map((path) => signatureOfOne(worktreePath, path)),
      )),
    );
  }
  return Object.fromEntries(entries);
}

/**
 * ctime and the device cannot be set back by an unprivileged process (mtime can: `utimes`), and a
 * file below the cap is hashed, so a rewrite that keeps size and mtime still shows.
 */
async function signatureOfOne(
  worktreePath: string,
  path: string,
): Promise<readonly [string, string]> {
  const full = join(worktreePath, path);
  const stat = await lstat(full).catch(() => undefined);
  if (stat === undefined) return [path, "gone"];
  const content =
    stat.isFile() && stat.size <= HASHED_BELOW
      ? createHash("sha256")
          .update(await readFile(full).catch(() => ""))
          .digest("hex")
      : "-";
  return [
    path,
    [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino, stat.dev, stat.mode, content]
      .map(String)
      .join(":"),
  ];
}

/** The paths added, changed or removed between two signatures. */
export function changedBetween(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}
