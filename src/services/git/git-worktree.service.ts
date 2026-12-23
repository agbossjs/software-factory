import { rm } from "node:fs/promises";
import { AllowAmbientEffects, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import {
  GitWorktreeReadPort,
  GitWorktreeWritePort,
  type WorktreeHandle,
} from "./git-worktree.ports.js";
import { nestedGitEntries, removeNestedGitEntries, type NestedGitEntry } from "./nested-git.js";
import { parsePorcelainZ, parseWorktreeList, type ChangedPath } from "./porcelain.js";
import { gitMetadataDigest, signatureOf } from "./git-integrity.js";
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

/** Whether `git rev-parse --verify` finds the ref. */
const hasRef = (cwd: string, ref: string): Promise<boolean> =>
  runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(
    () => true,
    () => false,
  );

/** The base a worktree starts from: `origin/<branch>` when the clone has it, else the local branch. */
async function baseRefOf(repoPath: string, baseBranch: string): Promise<string> {
  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
    if (await hasRef(repoPath, ref)) return ref;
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

  async status(worktreePath: string): Promise<readonly ChangedPath[]> {
    return parsePorcelainZ(
      await runGit(worktreePath, [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        // git never enters a submodule: its config and hooks would run here
        "--ignore-submodules=all",
      ]),
    );
  }

  metadataDigest(worktreePath: string): Promise<string> {
    return gitMetadataDigest(worktreePath);
  }

  async ignoredSignature(worktreePath: string): Promise<Readonly<Record<string, string>>> {
    const out = await runGit(worktreePath, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
    ]);
    return signatureOf(
      worktreePath,
      out.split("\0").filter((name) => name !== ""),
    );
  }

  async head(worktreePath: string): Promise<string> {
    return (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim();
  }

  async diffNames(worktreePath: string, from: string, to = "HEAD"): Promise<readonly string[]> {
    const out = await runGit(worktreePath, [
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
    const baseRef = await baseRefOf(input.repoPath, input.baseBranch);
    await runGit(input.repoPath, ["worktree", "prune"]);
    const listed = parseWorktreeList(
      await runGit(input.repoPath, ["worktree", "list", "--porcelain"]),
    );
    if (!listed.includes(worktreePath)) {
      // an add that crashed halfway leaves a directory git does not know: start clean
      await rm(worktreePath, { recursive: true, force: true });
      await runGit(input.repoPath, ["worktree", "add", "-B", branch, worktreePath, baseRef]);
    }
    return { worktreePath, branch, baseRef, headSha: await this.head(worktreePath) };
  }

  async removeWorktree(input: {
    readonly repoPath: string;
    readonly executionId: string;
  }): Promise<void> {
    const worktreePath = this.worktreePathOf(input.executionId);
    const listed = parseWorktreeList(
      await runGit(input.repoPath, ["worktree", "list", "--porcelain"]),
    );
    if (listed.includes(worktreePath)) {
      await runGit(input.repoPath, ["worktree", "remove", "--force", worktreePath]);
    }
    await rm(worktreePath, { recursive: true, force: true });
    await runGit(input.repoPath, ["worktree", "prune"]);
    const branch = branchOf(input.executionId);
    if (await hasRef(input.repoPath, `refs/heads/${branch}`)) {
      await runGit(input.repoPath, ["branch", "-D", branch]);
    }
  }

  async preparePatch(worktreePath: string, head: string): Promise<string> {
    await runGit(worktreePath, ["add", "--intent-to-add", "--all"]);
    return runGit(worktreePath, [
      "diff",
      ...SAFE_DIFF_FLAGS,
      "--ignore-submodules=all",
      "--no-color",
      head,
    ]);
  }

  async revert(worktreePath: string, head: string): Promise<void> {
    await runGit(worktreePath, ["reset", "--hard", head]);
    // -ff: nested repositories too; git skips every entry named .git, so those go by hand
    await runGit(worktreePath, ["clean", "-ffdx"]);
    await removeNestedGitEntries(worktreePath);
  }

  async gitlinks(worktreePath: string): Promise<Readonly<Record<string, string>>> {
    // "160000 <oid> <stage>\t<path>"
    const out = await runGit(worktreePath, ["ls-files", "--stage", "-z"]);
    return gitlinksOf(out, /^160000 ([0-9a-f]+) \d+\t(.+)$/su);
  }

  async treeGitlinks(worktreePath: string, ref: string): Promise<Readonly<Record<string, string>>> {
    // "160000 commit <oid>\t<path>"
    const out = await runGit(worktreePath, ["ls-tree", "-r", "-z", "--full-tree", ref]);
    return gitlinksOf(out, /^160000 commit ([0-9a-f]+)\t(.+)$/su);
  }

  nestedGitEntries(worktreePath: string): Promise<readonly NestedGitEntry[]> {
    return nestedGitEntries(worktreePath);
  }
}
