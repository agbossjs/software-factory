import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * The factory's removals of a worktree (or of entries of it) assume no live adversary, and that is
 * a precondition, per mode: a run marks the worktree live (`<worktree>.live`, outside every
 * sandbox's reach) before its sandbox starts, and only the sandbox's own proof that the run is
 * over clears the mark — the containers removed and that confirmed, bwrap's PID namespace gone with
 * the run, the host session's process group reaped and nothing left holding the worktree. A
 * worktree with its mark is not removed: the error names the mark. On macOS, where a process that
 * escaped `os-sandbox` may outlive all of that, the removal also runs under `sandbox-exec`,
 * allowed to write in its quarantine only.
 */
export interface RemovalDeps {
  readonly platform: NodeJS.Platform;
  readonly run: (
    command: string,
    args: readonly string[],
  ) => Promise<{ readonly exitCode: number; readonly stderr: string }>;
}

const runFile: RemovalDeps["run"] = (command, args) =>
  new Promise((resolve) => {
    execFile(command, [...args], { cwd: "/", timeout: 300_000 }, (error, _stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      resolve({ exitCode: error === null ? 0 : typeof code === "number" ? code : 1, stderr });
    });
  });

export const HOST_REMOVAL: RemovalDeps = { platform: process.platform, run: runFile };

/** The live mark of a run in `worktreePath`: next to it, never inside it. */
export const liveMarkerOf = (worktreePath: string): string => `${worktreePath}.live`;

/**
 * Runs `work` with the worktree marked live; the mark goes only when `work` ends without an error
 * (its sandbox proved the run over). On an error the mark stays, and no removal touches the tree.
 */
export async function withLiveMarker<T>(worktreePath: string, work: () => Promise<T>): Promise<T> {
  await writeFile(liveMarkerOf(worktreePath), `${String(process.pid)}\n`);
  const result = await work();
  await rm(liveMarkerOf(worktreePath), { force: true });
  return result;
}

/** Refuses to remove a worktree a run may still be in. */
export function refuseLive(worktreePath: string): void {
  if (existsSync(liveMarkerOf(worktreePath))) {
    throw new Error(
      `${worktreePath} is not removed: its run was not proven over (${liveMarkerOf(worktreePath)} is there — remove it once no process of that run is left)`,
    );
  }
}

export interface RemoveTreeOptions {
  /** Where the private quarantine is made: by default next to the tree (the same file system). */
  readonly quarantineIn?: string;
  /** The worktree whose live mark must be gone first. */
  readonly worktreeOf?: string;
  readonly deps?: RemovalDeps;
}

/** A private 0700 directory next to `near` (the same file system), out of every sandbox's reach. */
export async function makeQuarantine(near: string): Promise<string> {
  return realpath(await mkdtemp(join(near, ".sf-removing-")));
}

/** Opens a directory, never through a link. */
export const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * `rename`, and when the entry was locked against it (`chmod 000` or `555`: moving a directory
 * rewrites its `..`), the entry unlocked — through a handle that did not follow a link, or by path
 * after its device and inode were checked — and the rename tried once more.
 */
export async function renameUnlocking(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
  }
  const seen = await lstat(from);
  if (seen.isDirectory()) {
    try {
      const handle = await open(from, DIRECTORY);
      try {
        await handle.chmod(0o700);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EACCES") throw error;
      const again = await lstat(from);
      if (!again.isDirectory() || again.dev !== seen.dev || again.ino !== seen.ino) throw error;
      await chmod(from, 0o700);
    }
  }
  await rename(from, to);
}

/** Every directory below `dir` (found by lstat, never through a link) made the owner's again. */
async function unlock(dir: string): Promise<void> {
  const stat = await lstat(dir).catch(() => undefined);
  if (stat?.isDirectory() !== true) return;
  await chmod(dir, 0o700).catch(() => undefined);
  for (const name of await readdir(dir).catch(() => [] as string[])) await unlock(join(dir, name));
}

/** The macOS profile of a removal: everything but writing, which only the quarantine allows. */
const removalProfile = (quarantine: string): string =>
  [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${JSON.stringify(quarantine)}))`,
  ].join("");

/**
 * Removes a quarantine and all in it; on macOS under `sandbox-exec`, writing in the quarantine
 * only (flags a session set — `uchg`, `uappnd` — cleared first). What cannot be removed stays,
 * and the error names it.
 */
export async function deleteQuarantine(
  quarantine: string,
  deps: RemovalDeps = HOST_REMOVAL,
): Promise<void> {
  const kept = (why: string): Error =>
    new Error(`${why}: not removed, the quarantine ${quarantine} is kept`);
  if (deps.platform === "darwin") {
    // the first chmod opens locked directories for chflags (it may stop at a flagged file);
    // the second, after the flags are gone, must reach everything
    for (const [strict, ...args] of [
      [false, "/bin/chmod", "-R", "u+rwx", quarantine],
      [true, "/usr/bin/chflags", "-R", "nouchg,nouappnd", quarantine],
      [true, "/bin/chmod", "-R", "u+rwx", quarantine],
      [true, "/bin/rm", "-rf", quarantine],
    ] as const) {
      const done = await deps.run("/usr/bin/sandbox-exec", [
        "-p",
        removalProfile(quarantine),
        ...args,
      ]);
      if (strict && done.exitCode !== 0) {
        throw kept(`${basename(args[0])} failed: ${done.stderr.slice(0, 200)}`);
      }
    }
    if (existsSync(quarantine)) throw kept("it is still there after the removal");
    return;
  }
  try {
    await unlock(quarantine);
    await rm(quarantine, { recursive: true, force: true });
  } catch (error) {
    throw kept(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Removes a tree: renamed first into a fresh 0700 quarantine next to it (unlocked when it was
 * locked against that), then removed there by `deleteQuarantine`.
 */
export async function removeTree(root: string, options: RemoveTreeOptions = {}): Promise<void> {
  if (options.worktreeOf !== undefined) refuseLive(options.worktreeOf);
  if ((await lstat(root).catch(() => undefined)) === undefined) return;
  const quarantine = await makeQuarantine(options.quarantineIn ?? dirname(root));
  try {
    await renameUnlocking(root, join(quarantine, basename(root)));
  } catch (error) {
    await rmdir(quarantine).catch(() => undefined);
    if ((error as { code?: unknown }).code === "ENOENT") return;
    throw error;
  }
  await deleteQuarantine(quarantine, options.deps);
}
