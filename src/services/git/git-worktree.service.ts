import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AllowAmbientEffects, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import {
  GitWorktreeReadPort,
  GitWorktreeWritePort,
  type WorktreeHandle,
  type WorktreeRef,
} from "./git-worktree.ports.js";
import { nestedGitEntries, removeNestedGitEntries, type NestedGitEntry } from "./nested-git.js";
import { parsePorcelainZ, parseWorktreeList, type ChangedPath } from "./porcelain.js";
import {
  gitMetadataDigest,
  refuseRepositoryConfig,
  signatureOf,
  type RepositoryDirs,
} from "./git-integrity.js";
import { hookSourceDirs } from "../workspace/hook-source-dirs.js";
import { deleteQuarantine, liveMarkerOf, refuseLive, removeTree } from "./remove-tree.js";
import { runGit, SAFE_DIFF_FLAGS } from "./run-git.js";
import { branchOf, worktreePathOf } from "./worktree-path.js";

/** `path → object id` of the submodule entries (mode 160000) of a NUL-separated listing. */
function gitlinksOf(listing: string, line: RegExp): Readonly<Record<string, string>> {
  // own properties, whatever the path is called (`__proto__` included): never an assignment
  const pairs: [string, string][] = [];
  for (const entry of listing.split("\0")) {
    const match = line.exec(entry);
    if (match?.[1] !== undefined && match[2] !== undefined) pairs.push([match[2], match[1]]);
  }
  return Object.fromEntries(pairs);
}

/** `git --git-dir=<recorded> --work-tree=<path> <args>`, run in the worktree. */
const inWorktree = (worktree: WorktreeRef, args: readonly string[]): Promise<string> =>
  runGit(worktree.worktreePath, [
    `--git-dir=${worktree.gitDir}`,
    `--work-tree=${worktree.worktreePath}`,
    ...args,
  ]);

/** `git --git-dir=<the checked repository> <args>`: git never finds the repository by itself. */
const inRepository = (
  repoPath: string,
  dirs: RepositoryDirs,
  args: readonly string[],
): Promise<string> => runGit(repoPath, [`--git-dir=${dirs.gitDir}`, ...args]);

/**
 * git's admin entry for the worktree at `worktreePath`: a direct child of `<commonDir>/worktrees`
 * whose `gitdir` file (the repository's, which the factory trusts) names `<worktreePath>/.git`.
 * The worktree's own `.git` is never read nor resolved (a session can point it at another
 * execution's). With `recorded` (the gitdir recorded when the worktree was made), that entry
 * only, and it must be such a child; `undefined` when git has none.
 */
async function adminEntryOf(
  dirs: RepositoryDirs,
  worktreePath: string,
  recorded?: string,
): Promise<string | undefined> {
  const parent = join(dirs.commonDir, "worktrees");
  if (recorded !== undefined && dirname(recorded) !== parent) {
    throw new InvalidTargetError(
      `"${recorded}" is not an entry of ${parent}: not a worktree's gitdir, nothing removed`,
    );
  }
  // the worktree directory resolved (its parents are the factory's), never its .git entry
  const wanted = await realpath(worktreePath).catch(() => worktreePath);
  const names =
    recorded === undefined
      ? await readdir(parent).catch(() => [] as string[])
      : [basename(recorded)];
  for (const name of names) {
    const pointer = (await readFile(join(parent, name, "gitdir"), "utf8").catch(() => "")).trim();
    if (basename(pointer) !== ".git") continue;
    const dir = await realpath(dirname(pointer)).catch(() => dirname(pointer));
    if (dir === wanted) return join(parent, name);
  }
  if (recorded !== undefined && existsSync(recorded)) {
    throw new InvalidTargetError(
      `"${recorded}" is not git's entry for ${worktreePath}: nothing removed`,
    );
  }
  return undefined;
}

/** Whether `git rev-parse --verify` finds the ref. */
const hasRef = (repoPath: string, dirs: RepositoryDirs, ref: string): Promise<boolean> =>
  inRepository(repoPath, dirs, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(
    () => true,
    () => false,
  );

/** The base a worktree starts from: `origin/<branch>` when the clone has it, else the local branch. */
async function baseRefOf(
  repoPath: string,
  dirs: RepositoryDirs,
  baseBranch: string,
): Promise<string> {
  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
    if (await hasRef(repoPath, dirs, ref)) return ref;
  }
  throw new InvalidTargetError(`base branch "${baseBranch}" does not exist in the repository`);
}

/**
 * The factory's git worktrees, split into a reading and a writing port. It runs `git` and removes
 * directories itself, so it says so (`@AllowAmbientEffects`); its writes are keyed by the
 * execution id and safe to repeat.
 */
@Injectable({
  deps: [factoryEnv],
  effect: "writes-idempotent",
  reason:
    "worktree add/remove/revert are keyed by execution id and end in the same state when repeated",
  injectAs: [GitWorktreeReadPort, GitWorktreeWritePort],
})
@AllowAmbientEffects({
  reason: "runs git and removes a worktree directory under the worktree root",
})
export class GitWorktreeService implements GitWorktreeReadPort, GitWorktreeWritePort {
  constructor(private readonly settings: InferEnv<typeof factoryEnv>) {}

  worktreePathOf(executionId: string): string {
    return worktreePathOf(this.settings.worktreeRoot, executionId);
  }

  async status(worktree: WorktreeRef): Promise<readonly ChangedPath[]> {
    return parsePorcelainZ(
      await inWorktree(worktree, [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        // git never enters a submodule: its config and hooks would run here
        "--ignore-submodules=all",
      ]),
    );
  }

  metadataDigest(worktree: WorktreeRef): Promise<string> {
    return gitMetadataDigest(worktree.worktreePath, worktree.gitDir);
  }

  async ignoredSignature(worktree: WorktreeRef): Promise<Readonly<Record<string, string>>> {
    const out = await inWorktree(worktree, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
    ]);
    return signatureOf(
      worktree.worktreePath,
      out.split("\0").filter((name) => name !== ""),
    );
  }

  async head(worktree: WorktreeRef): Promise<string> {
    return (await inWorktree(worktree, ["rev-parse", "HEAD"])).trim();
  }

  async diffNames(worktree: WorktreeRef, from: string, to = "HEAD"): Promise<readonly string[]> {
    const out = await inWorktree(worktree, [
      "diff",
      ...SAFE_DIFF_FLAGS,
      "--ignore-submodules=all",
      "--name-only",
      "-z",
      from,
      to,
    ]);
    return out.split("\0").filter((name) => name !== "");
  }

  async addWorktree(input: {
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly executionId: string;
  }): Promise<WorktreeHandle> {
    const worktreePath = this.worktreePathOf(input.executionId);
    const branch = branchOf(input.executionId);
    // the repository is resolved once and its config checked before git checks anything out (a
    // smudge filter runs then); every command below names that repository
    const dirs = await refuseRepositoryConfig(input.repoPath);
    const baseRef = await baseRefOf(input.repoPath, dirs, input.baseBranch);
    await inRepository(input.repoPath, dirs, ["worktree", "prune"]);
    const listed = parseWorktreeList(
      await inRepository(input.repoPath, dirs, ["worktree", "list", "--porcelain"]),
    );
    if (!listed.includes(worktreePath)) {
      // an add that crashed halfway leaves a directory git does not know: start clean
      await rm(worktreePath, { recursive: true, force: true });
      await inRepository(input.repoPath, dirs, [
        "worktree",
        "add",
        // no upstream: making the branch writes nothing into the shared config
        "--no-track",
        "-B",
        branch,
        worktreePath,
        baseRef,
      ]);
    }
    // the gitdir is asked of the repository (which the factory trusts), never read from the
    // worktree's .git pointer: from now on every git command names it
    const gitDir = await adminEntryOf(dirs, worktreePath);
    if (gitDir === undefined) {
      throw new InvalidTargetError(`git has no worktree registered at ${worktreePath}`);
    }
    const worktree = { worktreePath, gitDir };
    return {
      worktreePath,
      gitDir,
      metadataDigest: await this.metadataDigest(worktree),
      branch,
      baseRef,
      headSha: await this.head(worktree),
    };
  }

  async removeWorktree(input: {
    readonly repoPath: string;
    readonly executionId: string;
    readonly gitDir?: string;
  }): Promise<void> {
    const dirs = await refuseRepositoryConfig(input.repoPath);
    const worktreePath = this.worktreePathOf(input.executionId);
    // no git command runs in the worktree (its .git pointer may have been rewritten): the files
    // and git's admin entry go by file-system operations, then git forgets the worktree
    const admin = await adminEntryOf(dirs, worktreePath, input.gitDir);
    // a run that may still be in it (its live mark is there) stops the removal, the tree untouched
    refuseLive(worktreePath);
    await removeTree(worktreePath, { worktreeOf: worktreePath });
    if (admin !== undefined) await removeTree(admin, { quarantineIn: dirs.commonDir });
    await inRepository(input.repoPath, dirs, ["worktree", "prune"]);
    const branch = branchOf(input.executionId);
    if (await hasRef(input.repoPath, dirs, `refs/heads/${branch}`)) {
      await inRepository(input.repoPath, dirs, ["branch", "-D", branch]);
    }
  }

  async preparePatch(worktree: WorktreeRef, head: string): Promise<string> {
    await inWorktree(worktree, ["add", "--intent-to-add", "--all"]);
    return inWorktree(worktree, [
      "diff",
      ...SAFE_DIFF_FLAGS,
      "--ignore-submodules=all",
      "--no-color",
      head,
    ]);
  }

  async revert(worktree: WorktreeRef, head: string): Promise<void> {
    await inWorktree(worktree, ["reset", "--hard", head]);
    // -ff: nested repositories too; git skips every entry named .git, so those go by hand
    await inWorktree(worktree, ["clean", "-ffdx"]);
    await removeNestedGitEntries(worktree.worktreePath);
  }

  async gitlinks(worktree: WorktreeRef): Promise<Readonly<Record<string, string>>> {
    // "160000 <oid> <stage>\t<path>"
    const out = await inWorktree(worktree, ["ls-files", "--stage", "-z"]);
    return gitlinksOf(out, /^160000 ([0-9a-f]+) \d+\t(.+)$/su);
  }

  async linksAmong(
    worktree: WorktreeRef,
    paths: readonly string[],
    refs: readonly string[],
    options: { readonly hardLinks?: boolean } = {},
  ): Promise<readonly string[]> {
    // a file linked twice matters on macOS only: elsewhere a hard link cannot leave the sandbox's
    // mount (EXDEV), and build tools (cargo, pnpm) make them inside the worktree all the time
    const hardLinks = options.hardLinks ?? process.platform === "darwin";
    const wanted = new Set(paths);
    const found = new Set<string>();
    const listings = [
      // "120000 <oid> <stage>\t<path>" and "120000 blob <oid>\t<path>"
      gitlinksOf(
        await inWorktree(worktree, ["ls-files", "--stage", "-z"]),
        /^120000 ([0-9a-f]+) \d+\t(.+)$/su,
      ),
      ...(await Promise.all(
        refs.map(async (ref) =>
          gitlinksOf(
            await inWorktree(worktree, ["ls-tree", "-r", "-z", "--full-tree", ref]),
            /^120000 blob ([0-9a-f]+)\t(.+)$/su,
          ),
        ),
      )),
    ];
    for (const listing of listings) {
      for (const path of Object.keys(listing)) if (wanted.has(path)) found.add(path);
    }
    for (const path of wanted) {
      const stat = await lstat(join(worktree.worktreePath, path)).catch(() => undefined);
      // a symbolic link, or a file linked twice (a hard link to one outside the worktree would
      // make a write through the worktree land there)
      if (
        stat?.isSymbolicLink() === true ||
        (hardLinks && stat?.isFile() === true && stat.nlink > 1)
      ) {
        found.add(path);
      }
    }
    return [...found].sort();
  }

  hookSourceDirs(worktree: WorktreeRef): Promise<readonly string[]> {
    return hookSourceDirs(worktree.worktreePath);
  }

  async treeGitlinks(
    worktree: WorktreeRef,
    ref: string,
  ): Promise<Readonly<Record<string, string>>> {
    // "160000 commit <oid>\t<path>"
    const out = await inWorktree(worktree, ["ls-tree", "-r", "-z", "--full-tree", ref]);
    return gitlinksOf(out, /^160000 commit ([0-9a-f]+)\t(.+)$/su);
  }

  /**
   * Discards a worktree whose git metadata can no longer be trusted, with no git command at all:
   * its directory and git's admin entry for it go by file-system operations (links removed, never
   * followed). Its branch stays in the repository, for a human to look at.
   */
  /**
   * The quarantines a removal left behind under the worktree root (it could not prove its tree
   * safe to remove, or it was cut off), removed now — but not one whose run may still be live.
   * Gives the ones kept.
   */
  async sweepQuarantines(): Promise<readonly string[]> {
    const root = this.settings.worktreeRoot;
    const kept: string[] = [];
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (!name.startsWith(".sf-removing-")) continue;
      const quarantine = join(root, name);
      const inside = await readdir(quarantine).catch(() => [] as string[]);
      if (inside.some((entry) => existsSync(liveMarkerOf(join(root, entry))))) {
        kept.push(quarantine);
        continue;
      }
      await deleteQuarantine(quarantine).catch(() => kept.push(quarantine));
    }
    return kept;
  }

  async discardTampered(worktree: WorktreeRef): Promise<void> {
    // the recorded gitdir is git's admin entry for a worktree, never anything else
    if (basename(dirname(worktree.gitDir)) !== "worktrees") {
      throw new InvalidTargetError(`"${worktree.gitDir}" is not a worktree's gitdir: not removed`);
    }
    // the admin entry goes even when the worktree cannot: git must not use it again
    refuseLive(worktree.worktreePath);
    const failures: unknown[] = [];
    await removeTree(worktree.worktreePath).catch((error: unknown) => failures.push(error));
    await removeTree(worktree.gitDir, { quarantineIn: dirname(dirname(worktree.gitDir)) }).catch(
      (error: unknown) => failures.push(error),
    );
    if (failures.length > 0) throw failures[0];
  }

  nestedGitEntries(worktree: WorktreeRef): Promise<readonly NestedGitEntry[]> {
    return nestedGitEntries(worktree.worktreePath);
  }
}
