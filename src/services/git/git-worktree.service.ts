import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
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
 * The gitdir git registered for the worktree at `worktreePath`, from the repository's own
 * `worktrees/<name>/gitdir` files (each holds the path of its worktree's `.git`): the worktree's
 * pointer file is not asked.
 */
async function registeredGitDirOf(dirs: RepositoryDirs, worktreePath: string): Promise<string> {
  const admin = join(dirs.commonDir, "worktrees");
  const wanted = await realpath(join(worktreePath, ".git")).catch(() => join(worktreePath, ".git"));
  for (const name of await readdir(admin).catch(() => [] as string[])) {
    const pointer = await readFile(join(admin, name, "gitdir"), "utf8").catch(() => "");
    const target = await realpath(pointer.trim()).catch(() => pointer.trim());
    if (target === wanted) return join(admin, name);
  }
  throw new InvalidTargetError(`git has no worktree registered at ${worktreePath}`);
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
        "-B",
        branch,
        worktreePath,
        baseRef,
      ]);
    }
    // the gitdir is asked of the repository (which the factory trusts), never read from the
    // worktree's .git pointer: from now on every git command names it
    const gitDir = await registeredGitDirOf(dirs, worktreePath);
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
  }): Promise<void> {
    const dirs = await refuseRepositoryConfig(input.repoPath);
    const worktreePath = this.worktreePathOf(input.executionId);
    const listed = parseWorktreeList(
      await inRepository(input.repoPath, dirs, ["worktree", "list", "--porcelain"]),
    );
    if (listed.includes(worktreePath)) {
      await inRepository(input.repoPath, dirs, ["worktree", "remove", "--force", worktreePath]);
    }
    await rm(worktreePath, { recursive: true, force: true });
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
  ): Promise<readonly string[]> {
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
      if (stat?.isSymbolicLink() === true) found.add(path);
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
  async discardTampered(worktree: WorktreeRef): Promise<void> {
    await rm(worktree.worktreePath, { recursive: true, force: true });
    await rm(worktree.gitDir, { recursive: true, force: true });
  }

  nestedGitEntries(worktree: WorktreeRef): Promise<readonly NestedGitEntry[]> {
    return nestedGitEntries(worktree.worktreePath);
  }
}
