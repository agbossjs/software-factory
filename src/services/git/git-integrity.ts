import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import { isPlainGitConfigKey } from "./git-config-allowlist.js";
import { runGit } from "./run-git.js";

const read = (path: string): Promise<string> => readFile(path, "utf8").catch(() => "<missing>");

/**
 * The bytes of `path`, read once through one handle opened without following a link (`undefined`
 * when there is no such file). Whatever is checked and hashed afterwards is this buffer, so the
 * file cannot be swapped between the check and the hash.
 */
async function readOnce(path: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") return undefined;
    throw new InvalidTargetError(
      code === "ELOOP" || code === "EMLINK"
        ? `"${path}" is a symbolic link: refused`
        : `"${path}" cannot be read (${String(code)}): refused`,
    );
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new InvalidTargetError(`"${path}" is not a regular file: refused`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

const textOf = (bytes: Buffer | undefined): string => bytes?.toString("utf8") ?? "<missing>";

/** The gitdir a worktree's `.git` file points at (a plain `.git` directory is its own gitdir), and the `.git` file's text. */
async function gitDirOf(worktreePath: string): Promise<{ gitDir: string; dotGitText: string }> {
  const dotGit = join(worktreePath, ".git");
  if ((await lstat(dotGit)).isDirectory()) return { gitDir: dotGit, dotGitText: "<directory>" };
  // the pointer that is hashed is the pointer that was followed: one read
  const dotGitText = textOf(await readOnce(dotGit));
  const pointer = /^gitdir:\s*(.+)$/mu.exec(dotGitText)?.[1]?.trim() ?? "";
  return { gitDir: isAbsolute(pointer) ? pointer : resolve(worktreePath, pointer), dotGitText };
}

async function hooksOf(commonDir: string): Promise<string> {
  const names = await readdir(join(commonDir, "hooks")).catch(() => [] as string[]);
  const parts = await Promise.all(
    names.sort().map(async (name) => `${name}=${await read(join(commonDir, "hooks", name))}`),
  );
  return parts.join("\n");
}

/**
 * Refuses config bytes that, as GIT parses them (not as text looks), hold any key outside the
 * allowlist of plain settings (`isPlainGitConfigKey`). The keys come from
 * `git config --list --null --no-includes --file -` fed `bytes` on stdin — git never opens the
 * path itself, so what it parses is exactly what is hashed. Names are already lower-cased,
 * sections and subsections split, whitespace, continuations and the legacy `[section.sub]`
 * spelling resolved. Bytes git cannot parse are refused too.
 */
async function refuseUnlistedKeys(file: string, bytes: Buffer | undefined): Promise<void> {
  if (bytes === undefined) return;
  let listing: string;
  try {
    listing = await runGit(
      "/",
      ["config", "--list", "--null", "--no-includes", "--file", "-"],
      bytes,
    );
  } catch {
    throw new InvalidTargetError(`git cannot parse the config "${file}": refused`);
  }
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const name = entry.split("\n", 1)[0] ?? "";
    if (!isPlainGitConfigKey(name)) {
      throw new InvalidTargetError(
        `the repository's git config sets "${name}", which is not a plain setting the factory allows: refused`,
      );
    }
  }
}

/**
 * A digest of everything that decides what a git command run in the worktree does: the `.git`
 * file, the worktree's gitdir (its pointer files and `config.worktree`), the common dir's config
 * and hooks. A session that changes any of them makes the digest differ, and no git command may
 * be run in the worktree after that. Each config file is read once: the bytes checked are the
 * bytes hashed.
 */
export async function gitMetadataDigest(worktreePath: string): Promise<string> {
  const { gitDir, dotGitText } = await gitDirOf(worktreePath);
  // the commondir pointer that is hashed is the pointer that was followed: one read
  const commonRefBytes = await readOnce(join(gitDir, "commondir"));
  const commonDir =
    commonRefBytes === undefined ? gitDir : resolve(gitDir, commonRefBytes.toString("utf8").trim());
  const configFiles = [join(commonDir, "config"), join(gitDir, "config.worktree")];
  const configs = await Promise.all(configFiles.map(readOnce));
  for (const [index, file] of configFiles.entries()) {
    await refuseUnlistedKeys(file, configs[index]);
  }
  const parts: (string | Buffer)[] = [
    dotGitText,
    gitDir,
    commonRefBytes ?? "<missing>",
    ...(await Promise.all(
      [
        join(gitDir, "gitdir"),
        join(commonDir, "info/exclude"),
        join(commonDir, "info/attributes"),
        join(gitDir, "info/attributes"),
      ].map(read),
    )),
    // the raw bytes, not a decoded text: two different files never hash alike
    ...configs.map((bytes) => bytes ?? "<missing>"),
    await hooksOf(commonDir),
  ];
  const hash = createHash("sha256");
  // length-prefixed: a NUL inside one part cannot shift bytes into the next
  for (const part of parts) hash.update(`${String(Buffer.byteLength(part))}:`).update(part);
  return hash.digest("hex");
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
  return [...names].filter((name) => before[name] !== after[name]).sort();
}
