import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import { runGit } from "./run-git.js";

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

/** Sections whose keys make git run a program or read more config: any key in one is refused. */
const CODE_SECTIONS: ReadonlySet<string> = new Set([
  "filter",
  "include",
  "includeif",
  "alias",
  "credential",
  "diff",
  "merge",
  "difftool",
  "mergetool",
  "gpg",
  "sequence",
  "browser",
  "web",
  "man",
  "instaweb",
  "sendemail",
  "trailer",
]);

/** Variables that name a program or more config, whatever section they stand in. */
const CODE_VARIABLES: ReadonlySet<string> = new Set([
  "fsmonitor",
  "hookspath",
  "sshcommand",
  "external",
  "textconv",
  "pager",
  "editor",
  "attributesfile",
  "askpass",
  "program",
  "cmd",
  "command",
  "gitproxy",
  "proxy",
  "uploadpack",
  "receivepack",
  "helper",
  "clean",
  "smudge",
  "process",
  "driver",
  "path",
  "excludesfile",
  "template",
  "fsmonitorhookversion",
]);

/**
 * Refuses a config file that, as GIT parses it (not as text looks), holds a key that runs a program
 * or reads more config. The keys come from `git config --list --null --no-includes`: names are
 * already lower-cased, sections and subsections split, whitespace, continuations and the legacy
 * `[section.sub]` spelling resolved. A file git cannot parse is refused too.
 */
async function refuseCode(file: string): Promise<void> {
  if ((await lstat(file).catch(() => undefined)) === undefined) return;
  let listing: string;
  try {
    listing = await runGit("/", ["config", "--file", file, "--list", "--null", "--no-includes"]);
  } catch {
    throw new InvalidTargetError(`git cannot parse the config "${file}": refused`);
  }
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const name = (entry.split("\n", 1)[0] ?? "").toLowerCase();
    const parts = name.split(".");
    const section = parts[0] ?? "";
    const variable = parts.at(-1) ?? "";
    if (CODE_SECTIONS.has(section) || CODE_VARIABLES.has(variable)) {
      throw new InvalidTargetError(
        `the repository's git config sets "${name}", which runs a program or includes more config: refused`,
      );
    }
  }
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
  const configFiles = [join(commonDir, "config"), join(gitDir, "config.worktree")];
  for (const file of configFiles) await refuseCode(file);
  const configs = await Promise.all(configFiles.map(read));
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
  // opened once, without following a link and without blocking on a FIFO; everything below is read
  // from this handle, so the file cannot be swapped between the check and the read
  let handle;
  try {
    handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") return [path, "gone"];
    return [path, code === "ELOOP" || code === "EMLINK" ? "symlink" : `unreadable:${String(code)}`];
  }
  try {
    const stat = await handle.stat();
    let content = "-";
    if (stat.isFile() && stat.size <= HASHED_BELOW) {
      const buffer = Buffer.alloc(Math.min(stat.size, HASHED_BELOW));
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      content = createHash("sha256").update(buffer.subarray(0, filled)).digest("hex");
    }
    const kind = stat.isFile() ? "file" : stat.isFIFO() ? "fifo" : "other";
    return [
      path,
      [kind, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino, stat.dev, stat.mode, content]
        .map(String)
        .join(":"),
    ];
  } finally {
    await handle.close();
  }
}

/** The paths added, changed or removed between two signatures. */
export function changedBetween(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  // own properties only: a name like `__proto__` is compared, never looked up on a prototype
  const valueOf = (record: Readonly<Record<string, string>>, name: string): string | undefined =>
    Object.hasOwn(record, name) ? record[name] : undefined;
  return [...names].filter((name) => valueOf(before, name) !== valueOf(after, name)).sort();
}
