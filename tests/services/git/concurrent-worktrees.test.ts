import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InvalidTargetError } from "../../../src/errors/factory-errors.js";
import { metadataUnchanged } from "../../../src/services/git/git-integrity.js";
import { GitWorktreeService } from "../../../src/services/git/git-worktree.service.js";
import { git, standaloneRepo } from "../../support/git-fixture.js";
import { testSettings } from "../../support/settings.js";

/** A repository with an origin/main, as a clone has: worktrees start from the remote branch. */
function cloneLike() {
  const repo = standaloneRepo();
  git(repo.root, "remote", "add", "origin", "https://example.test/repo.git");
  git(repo.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
  return { repo, service };
}

describe("executions on one repository at once", () => {
  it("adding or removing one worktree does not change another's metadata digest", async () => {
    const { repo, service } = cloneLike();
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    expect(a.metadataDigest).toBe(before);
    await service.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-b" });
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(true);
    await service.removeWorktree({ repoPath: repo.root, executionId: "exec-b" });
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(true);
  });

  it("nor does the developer's own tracking branch in the main checkout", async () => {
    const { repo, service } = cloneLike();
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    git(repo.root, "branch", "--track", "feature", "origin/main");
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(true);
    git(repo.root, "branch", "-D", "feature");
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(true);
  });

  it("a key that is not about another branch still changes it", async () => {
    const { repo, service } = cloneLike();
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    git(repo.root, "config", "remote.origin.url", "https://elsewhere.test/repo.git");
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(false);
  });

  it("starts the execution's branch with no upstream: adding it writes no config", async () => {
    const { repo, service } = cloneLike();
    await service.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-a" });
    expect(
      git(repo.root, "config", "--list")
        .split("\n")
        .filter((line) => line.startsWith("branch.")),
    ).toEqual([]);
  });
});

describe("the cleanup of one execution never reaches another's", () => {
  it("a .git linked to a second worktree's .git: only the first's admin entry goes", async () => {
    const { repo, service } = cloneLike();
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const b = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-b",
    });
    // the second execution's session links its .git to the first's
    rmSync(join(b.worktreePath, ".git"));
    symlinkSync(join(a.worktreePath, ".git"), join(b.worktreePath, ".git"));
    await service.removeWorktree({ repoPath: repo.root, executionId: "exec-b" });
    expect(existsSync(b.gitDir)).toBe(false);
    expect(existsSync(a.gitDir)).toBe(true);
    expect(metadataUnchanged(a.metadataDigest, await service.metadataDigest(a))).toBe(true);
  });

  it("a recorded gitdir that is not a direct child of <commonDir>/worktrees is refused", async () => {
    const { repo, service } = cloneLike();
    await service.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-a" });
    await expect(
      service.removeWorktree({
        repoPath: repo.root,
        executionId: "exec-a",
        gitDir: join(repo.root, ".git"),
      }),
    ).rejects.toBeInstanceOf(InvalidTargetError);
    expect(existsSync(join(repo.root, ".git"))).toBe(true);
  });
});

describe("another branch's tracking keys", () => {
  it("retargeted to a remote someone added still changes the digest", async () => {
    const { repo, service } = cloneLike();
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    git(repo.root, "branch", "--track", "feature", "origin/main");
    const before = await service.metadataDigest(a);
    git(repo.root, "config", "branch.feature.remote", "https://attacker.example/x.git");
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(false);
  });

  it("an existing branch's upstream moved to another remote is reported", async () => {
    const { repo, service } = cloneLike();
    git(repo.root, "remote", "add", "mirror", "https://mirror.example/repo.git");
    git(repo.root, "branch", "--track", "feature", "origin/main");
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    git(repo.root, "config", "branch.feature.remote", "mirror");
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(false);
  });

  it("a second merge value put before the first is not hidden by it", async () => {
    const { repo, service } = cloneLike();
    git(repo.root, "branch", "--track", "feature", "origin/main");
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    const config = join(repo.root, ".git/config");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        '[branch "feature"]\n',
        '[branch "feature"]\n\tmerge = refs/heads/attacker\n',
      ),
    );
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(false);
  });

  it("another branch's merge key set in config.worktree is always hashed", async () => {
    const { repo, service } = cloneLike();
    git(repo.root, "config", "extensions.worktreeConfig", "true");
    git(repo.root, "branch", "--track", "feature", "origin/main");
    const worktreeConfig = join(repo.root, ".git/config.worktree");
    writeFileSync(worktreeConfig, '[user]\n\tname = "Main checkout"\n');
    const a = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-a",
    });
    const before = await service.metadataDigest(a);
    // the file's other content stays: only another branch's tracking key is added
    writeFileSync(
      worktreeConfig,
      '[user]\n\tname = "Main checkout"\n[branch "feature"]\n\tmerge = refs/heads/attacker\n',
    );
    expect(metadataUnchanged(before, await service.metadataDigest(a))).toBe(false);
  });
});
