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
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * The factory's removals of a worktree (or of entries of it) assume no live adversary: they run
 * only once it is proven that no process holds or works in what is removed (`lsof`), and on macOS
 * — where a process that escaped `os-sandbox` may hold nothing and still act (the documented
 * `acceptUntrackedSpawnRisk` gap) — the removal itself runs under `sandbox-exec`, allowed to write
 * in the quarantine only, so a raced path cannot reach outside it. What cannot be proven is not
 * removed: the tree stays in its quarantine, named in the error.
 */
export interface RemovalDeps {
  readonly platform: NodeJS.Platform;
  /** Whether a process holds or works in `dir`: `undefined` when that cannot be told. */
  readonly alive: (dir: string) => Promise<boolean | undefined>;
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

/** `lsof +D`: any process (this one aside) with a file open or its working directory below `dir`. */
const lsofAlive: RemovalDeps["alive"] = (dir) =>
  new Promise((resolve) => {
    execFile("lsof", ["-F", "p", "+D", dir], { cwd: "/", timeout: 120_000 }, (error, stdout) => {
      const code = (error as { code?: unknown } | null)?.code;
      // lsof exits 1 with no output when nothing is open; anything else it cannot vouch for
      if (error !== null && !(code === 1 && stdout.trim() === "")) {
        resolve(undefined);
        return;
      }
      const pids = stdout
        .split("\n")
        .filter((line) => line.startsWith("p"))
        .map((line) => Number(line.slice(1)))
        .filter((pid) => pid !== process.pid);
      resolve(pids.length > 0);
    });
  });

export const HOST_REMOVAL: RemovalDeps = {
  platform: process.platform,
  alive: lsofAlive,
  run: runFile,
};

export interface RemoveTreeOptions {
  /** Where the private quarantine is made: by default next to the tree (the same file system). */
  readonly quarantineIn?: string;
  readonly deps?: RemovalDeps;
}

/** A private 0700 directory next to `near` (the same file system), out of every sandbox's reach. */
export async function makeQuarantine(near: string): Promise<string> {
  return realpath(await mkdtemp(join(near, ".sf-removing-")));
}

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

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
 * Removes a quarantine and all in it, once no process holds or works in it; on macOS under
 * `sandbox-exec`, writing in the quarantine only. Otherwise it stays, and the error names it.
 */
export async function deleteQuarantine(
  quarantine: string,
  deps: RemovalDeps = HOST_REMOVAL,
): Promise<void> {
  const kept = (why: string): Error =>
    new Error(`${why}: nothing removed, the quarantine ${quarantine} is kept`);
  const alive = await deps.alive(quarantine);
  if (alive === undefined) throw kept("no proof that no process holds it (lsof)");
  if (alive) throw kept("a process still holds or works in it");
  if (deps.platform === "darwin") {
    for (const args of [
      ["/bin/chmod", "-R", "u+rwx", quarantine],
      ["/bin/rm", "-rf", quarantine],
    ]) {
      const done = await deps.run("/usr/bin/sandbox-exec", [
        "-p",
        removalProfile(quarantine),
        ...args,
      ]);
      if (done.exitCode !== 0)
        throw kept(`${basename(args[0] ?? "")} failed: ${done.stderr.slice(0, 200)}`);
    }
    if (existsSync(quarantine)) throw kept("it is still there after the removal");
    return;
  }
  await unlock(quarantine);
  await rm(quarantine, { recursive: true, force: true });
}

/**
 * Removes a tree: renamed first into a fresh 0700 quarantine next to it (unlocked when it was
 * locked against that), then removed there by `deleteQuarantine`.
 */
export async function removeTree(root: string, options: RemoveTreeOptions = {}): Promise<void> {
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
