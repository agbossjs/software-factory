import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import { isPlainGitConfigKey } from "./git-config-allowlist.js";
import { runGit } from "./run-git.js";

/**
 * The bytes of `path`, read once through one handle opened without following a link (`undefined`
 * when there is no such file). Whatever is checked and hashed afterwards is this buffer, so the
 * file cannot be swapped between the check and the hash.
 */
async function readOnce(path: string): Promise<Buffer | undefined> {
  return (await readWithMode(path))?.bytes;
}

/** `readOnce`, with the file's mode from the same handle. */
async function readWithMode(
  path: string,
): Promise<{ readonly bytes: Buffer; readonly mode: number } | undefined> {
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
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new InvalidTargetError(`"${path}" is not a regular file: refused`);
    }
    return { bytes: await handle.readFile(), mode: stat.mode };
  } finally {
    await handle.close();
  }
}

const textOf = (bytes: Buffer | undefined): string => bytes?.toString("utf8") ?? "<missing>";

/** The gitdir a `.git` file names: exactly one line `gitdir: <path>`, anything else refused. */
function pointerOf(text: string, base: string, file: string): string {
  const match = /^gitdir: ([^\n]+)\n?$/u.exec(text);
  const pointer = match?.[1]?.trim() ?? "";
  if (pointer === "")
    throw new InvalidTargetError(`"${file}" is not a one-line gitdir pointer: refused`);
  return isAbsolute(pointer) ? pointer : resolve(base, pointer);
}

/** The gitdir a worktree's `.git` file points at (a plain `.git` directory is its own gitdir), and the `.git` file's text. */
async function gitDirOf(worktreePath: string): Promise<{ gitDir: string; dotGitText: string }> {
  const dotGit = join(worktreePath, ".git");
  const stat = await lstat(dotGit).catch(() => undefined);
  if (stat === undefined)
    throw new InvalidTargetError(`"${dotGit}" is missing or unreadable: refused`);
  if (stat.isDirectory()) return { gitDir: dotGit, dotGitText: "<directory>" };
  // the pointer that is hashed is the pointer that was followed: one read
  const dotGitText = textOf(await readOnce(dotGit));
  return { gitDir: pointerOf(dotGitText, worktreePath, dotGit), dotGitText };
}

/**
 * One part of the digest, framed so no two different inputs encode alike: a presence tag
 * (`0` missing, `1` present), then the length, then the raw bytes.
 */
export function framed(bytes: Buffer | string | undefined): Buffer {
  if (bytes === undefined) return Buffer.from("0");
  const body = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return Buffer.concat([Buffer.from(`1${String(body.length)}:`), body]);
}

const sha256 = (bytes: Buffer): Buffer => createHash("sha256").update(bytes).digest();

/**
 * Every entry below `dir`, one framed record each — its name, its type, its mode and the SHA-256
 * of its bytes (read once, without following a link or blocking on a FIFO) — for a hooks
 * directory and `refs/replace`. A missing directory and an empty one encode differently; a link,
 * a special file, or a directory that cannot be listed refuses the repository.
 */
async function treeOf(dir: string): Promise<Buffer> {
  const stat = await lstat(dir).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw new InvalidTargetError(`"${dir}" cannot be read: refused`);
  });
  if (stat === undefined) return framed(undefined);
  if (!stat.isDirectory()) throw new InvalidTargetError(`"${dir}" is not a directory: refused`);
  const records: Buffer[] = [];
  const walk = async (prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(dir, prefix), { withFileTypes: true });
    } catch {
      throw new InvalidTargetError(`"${join(dir, prefix)}" cannot be listed: refused`);
    }
    for (const entry of entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        records.push(framed(name), framed("d"));
        await walk(name);
        continue;
      }
      const file = await readWithMode(join(dir, name));
      if (file === undefined) continue;
      records.push(
        framed(name),
        framed("f"),
        framed(file.mode.toString(8)),
        framed(sha256(file.bytes)),
      );
    }
  };
  await walk("");
  return framed(Buffer.concat(records));
}

/** The replace refs of `packed-refs`: a replaced object hides what `status` and `diff` show. */
async function packedReplaceRefsOf(commonDir: string): Promise<Buffer | undefined> {
  const bytes = await readOnce(join(commonDir, "packed-refs"));
  if (bytes === undefined) return undefined;
  return Buffer.from(
    bytes
      .toString("utf8")
      .split("\n")
      .filter((line) => line.includes("refs/replace/"))
      .join("\n"),
  );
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

/** A repository's gitdir and common dir, resolved once and checked. */
export interface RepositoryDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

/**
 * The repository at `repoPath`, resolved once: a `.git` directory, or a one-line `gitdir:` file;
 * never a link. The result must be a real gitdir (HEAD, objects, refs and a common config are
 * there). Every repository-level git command of the factory names this gitdir (`--git-dir`): git
 * never finds a repository on its own.
 */
export async function repositoryDirsOf(given: string): Promise<RepositoryDirs> {
  // one absolute, real path from here on: what is checked is what git is told
  if (!isAbsolute(given))
    throw new InvalidTargetError(`"${given}" is not an absolute path: refused`);
  const repoPath = await realpath(given).catch(() => undefined);
  if (repoPath === undefined) throw new InvalidTargetError(`"${given}" does not exist: refused`);
  const dotGit = join(repoPath, ".git");
  const stat = await lstat(dotGit).catch(() => undefined);
  if (stat === undefined) throw new InvalidTargetError(`"${dotGit}" is missing: refused`);
  let gitDir: string;
  if (stat.isDirectory()) gitDir = dotGit;
  else if (stat.isFile()) gitDir = pointerOf(textOf(await readOnce(dotGit)), repoPath, dotGit);
  else
    throw new InvalidTargetError(`"${dotGit}" is neither a directory nor a gitdir file: refused`);
  const commonRefBytes = await readOnce(join(gitDir, "commondir"));
  const commonDir =
    commonRefBytes === undefined ? gitDir : resolve(gitDir, commonRefBytes.toString("utf8").trim());
  const kinds: readonly [string, "file" | "directory"][] = [
    [join(gitDir, "HEAD"), "file"],
    [join(commonDir, "objects"), "directory"],
    [join(commonDir, "refs"), "directory"],
    [join(commonDir, "config"), "file"],
  ];
  for (const [path, kind] of kinds) {
    const found = await lstat(path).catch(() => undefined);
    const ok = kind === "file" ? found?.isFile() : found?.isDirectory();
    if (ok !== true)
      throw new InvalidTargetError(`"${path}" is not a ${kind} of a git repository: refused`);
  }
  return { gitDir, commonDir };
}

/**
 * Refuses a repository whose config files (the common config, the main worktree's and this
 * gitdir's `config.worktree`) set anything but the plain keys, before the factory runs a git
 * command in it that can check files out (a smudge filter would run) or touch its worktrees.
 * The bytes are read once and parsed from stdin. Gives the resolved, checked repository.
 */
export async function refuseRepositoryConfig(repoPath: string): Promise<RepositoryDirs> {
  const dirs = await repositoryDirsOf(repoPath);
  for (const file of [
    ...new Set([
      join(dirs.commonDir, "config"),
      join(dirs.commonDir, "config.worktree"),
      join(dirs.gitDir, "config.worktree"),
    ]),
  ]) {
    await refuseUnlistedKeys(file, await readOnce(file));
  }
  return dirs;
}

/**
 * A digest of everything that decides what a git command run in the worktree does: the `.git`
 * file, the worktree's gitdir (its pointer files and `config.worktree`), the common dir's config
 * and hooks. A session that changes any of them makes the digest differ, and no git command may
 * be run in the worktree after that. Each config file is read once: the bytes checked are the
 * bytes hashed.
 */
export async function gitMetadataDigest(
  worktreePath: string,
  knownGitDir?: string,
): Promise<string> {
  // with the gitdir the factory recorded, the pointer file is hashed but never followed
  const { gitDir: pointed, dotGitText } = await gitDirOf(worktreePath);
  const gitDir = knownGitDir ?? pointed;
  // the commondir pointer that is hashed is the pointer that was followed: one read
  const commonRefBytes = await readOnce(join(gitDir, "commondir"));
  const commonDir =
    commonRefBytes === undefined ? gitDir : resolve(gitDir, commonRefBytes.toString("utf8").trim());
  const configFiles = [
    ...new Set([
      join(commonDir, "config"),
      join(commonDir, "config.worktree"),
      join(gitDir, "config.worktree"),
    ]),
  ];
  const configs = await Promise.all(configFiles.map(readOnce));
  for (const [index, file] of configFiles.entries()) {
    await refuseUnlistedKeys(file, configs[index]);
  }
  // every part framed (presence tag, length, raw bytes): a missing file, an empty one and a file
  // whose bytes look like a frame never encode alike
  const parts: Buffer[] = [
    framed(dotGitText),
    framed(gitDir),
    framed(commonRefBytes),
    ...(
      await Promise.all(
        [
          join(gitDir, "gitdir"),
          join(commonDir, "info/exclude"),
          join(commonDir, "info/attributes"),
          join(gitDir, "info/attributes"),
          // what makes git read other objects than the ones it shows: alternates, grafts, shallow
          join(commonDir, "objects/info/alternates"),
          join(commonDir, "objects/info/http-alternates"),
          join(commonDir, "info/grafts"),
          join(commonDir, "shallow"),
        ].map(readOnce),
      )
    ).map(framed),
    ...configs.map(framed),
    await treeOf(join(commonDir, "hooks")),
    await treeOf(join(commonDir, "refs/replace")),
    framed(await packedReplaceRefsOf(commonDir)),
  ];
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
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
    if (code === "ELOOP" || code === "EMLINK") return [path, await linkSignatureOf(full)];
    return [path, `unreadable:${String(code)}`];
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

/** A link's signature: where it points and its own inode and ctime — a retargeted link differs. */
async function linkSignatureOf(full: string): Promise<string> {
  try {
    const [target, stat] = await Promise.all([readlink(full), lstat(full)]);
    return ["symlink", stat.ino, stat.ctimeMs, createHash("sha256").update(target).digest("hex")]
      .map(String)
      .join(":");
  } catch (error) {
    return `symlink:unreadable:${String((error as { code?: unknown }).code)}`;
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
