import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IsolationMode } from "../../../src/config/factory-config.js";
import {
  FactorySandboxUnavailableError,
  InvalidTargetError,
} from "../../../src/errors/factory-errors.js";
import { runProjectCode } from "../../../src/services/delegated-cli/sandbox/run-sandboxed.js";
import { checkedWorktree } from "../../../src/services/delegated-cli/sandbox/worktree-root.js";
import { WorkspaceBoundaryGuard } from "../../../src/services/delegated-cli/workspace-boundary-guard.js";
import { GitWorktreeService } from "../../../src/services/git/git-worktree.service.js";
import { git, scratchDir, standaloneRepo } from "../../support/git-fixture.js";
import { RealClock, testSettings } from "../../support/settings.js";

const POLICY = { subPath: ".", allowedPaths: ["**"], allowCiWorkflowEdits: false };

async function worktree() {
  const repo = standaloneRepo();
  const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
  const handle = await service.addWorktree({
    repoPath: repo.root,
    baseBranch: "main",
    executionId: "exec-git",
  });
  const guard = new WorkspaceBoundaryGuard(service, service, POLICY);
  return { service, guard, path: handle.worktreePath };
}

describe("a .git entry below the worktree's root (git shows none of them)", () => {
  it("a link named .git is tampering: the worktree is lost, never mounted or reverted around", async () => {
    const { guard, path } = await worktree();
    const snapshot = await guard.snapshot(path);
    mkdirSync(join(path, "packages/app"), { recursive: true });
    symlinkSync(scratchDir("sf-home-"), join(path, "packages/app/.git"));
    const inspection = await guard.inspect(snapshot);
    expect(inspection.tampered).toBe(true);
    expect(inspection.violations).toEqual(["packages/app/.git (a .git link inside the worktree)"]);
  });

  it("a nested repository or a .GIT directory in another case is tampering: git is never asked", async () => {
    const { guard, path } = await worktree();
    const snapshot = await guard.snapshot(path);
    mkdirSync(join(path, "vendor/lib"), { recursive: true });
    git(join(path, "vendor/lib"), "init", "-q");
    mkdirSync(join(path, "src/.GIT"), { recursive: true });
    writeFileSync(join(path, "src/.GIT/config"), "x");
    const inspection = await guard.inspect(snapshot);
    expect(inspection.tampered).toBe(true);
    expect(inspection.violations).toEqual([
      "src/.GIT (a .git entry inside the worktree)",
      "vendor/lib/.git (a .git entry inside the worktree)",
    ]);
  });

  it("a nested repository's fsmonitor never runs: the inspection stops before git", async () => {
    const { guard, path } = await worktree();
    const snapshot = await guard.snapshot(path);
    const marker = join(scratchDir("sf-marker-"), "ran");
    mkdirSync(join(path, "nested"), { recursive: true });
    git(join(path, "nested"), "init", "-q");
    writeFileSync(join(path, "nested/f.txt"), "x\n");
    writeFileSync(join(path, "nested/.git/config"), `[core]\n\tfsmonitor = touch ${marker}\n`, {
      flag: "a",
    });
    expect((await guard.inspect(snapshot)).tampered).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("the revert removes nested repositories and .git entries without following a link", async () => {
    const { service, path } = await worktree();
    const head = git(path, "rev-parse", "HEAD").trim();
    const outside = scratchDir("sf-outside-");
    writeFileSync(join(outside, "keep.txt"), "keep");
    mkdirSync(join(path, "vendor/lib"), { recursive: true });
    git(join(path, "vendor/lib"), "init", "-q");
    mkdirSync(join(path, "a"), { recursive: true });
    symlinkSync(outside, join(path, "a/.git"));
    await service.revert(path, head);
    expect(existsSync(join(path, "vendor/lib"))).toBe(false);
    expect(existsSync(join(path, "a/.git"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("a submodule entry the session added to the index is a violation", async () => {
    const { guard, path } = await worktree();
    const snapshot = await guard.snapshot(path);
    const head = git(path, "rev-parse", "HEAD").trim();
    git(path, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    const inspection = await guard.inspect(snapshot);
    expect(inspection.violations).toContain("sub (a submodule entry added, repointed or removed)");
  });

  /** A worktree whose HEAD already holds a submodule entry `name`, clean. */
  async function withSubmodule(name = "sub") {
    const made = await worktree();
    const head = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "update-index", "--add", "--cacheinfo", `160000,${head},${name}`);
    git(made.path, "commit", "-q", "-m", "a submodule");
    const other = git(made.path, "commit-tree", "HEAD^{tree}", "-m", "another commit").trim();
    return { ...made, other };
  }

  it("a submodule entry repointed to another commit is a violation", async () => {
    const { guard, path, other } = await withSubmodule();
    const snapshot = await guard.snapshot(path);
    git(path, "update-index", "--cacheinfo", `160000,${other},sub`);
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a submodule entry removed is a violation", async () => {
    const { guard, path } = await withSubmodule();
    const snapshot = await guard.snapshot(path);
    git(path, "rm", "-q", "--cached", "sub");
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a submodule entry named __proto__ is compared like any other", async () => {
    const { guard, path, other } = await withSubmodule("__proto__");
    const snapshot = await guard.snapshot(path);
    git(path, "update-index", "--cacheinfo", `160000,${other},__proto__`);
    git(path, "commit", "-q", "-m", "repoint");
    expect((await guard.inspect(snapshot)).violations).toContain(
      "__proto__ (a submodule entry added, repointed or removed)",
    );
    const again = await withSubmodule("__proto__");
    const before = await again.guard.snapshot(again.path);
    git(again.path, "rm", "-q", "--cached", "__proto__");
    expect((await again.guard.inspect(before)).violations).toContain(
      "__proto__ (a submodule entry added, repointed or removed)",
    );
  });

  it("a repointed submodule committed, the index reset afterwards, is still a violation", async () => {
    const { guard, path, other } = await withSubmodule();
    const snapshot = await guard.snapshot(path);
    git(path, "update-index", "--cacheinfo", `160000,${other},sub`);
    git(path, "commit", "-q", "-m", "repoint");
    git(path, "read-tree", snapshot.head);
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a worktree that already holds one is refused before the session", async () => {
    const { guard, path } = await worktree();
    mkdirSync(join(path, "deep"), { recursive: true });
    symlinkSync("/", join(path, "deep/.git"));
    await expect(guard.snapshot(path)).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("the git config is checked before git is asked anything", () => {
  it("a clean filter never runs during the snapshot's status", async () => {
    const { guard, path } = await worktree();
    const marker = join(scratchDir("sf-marker-"), "ran");
    writeFileSync(join(path, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(path, "a.txt"), "changed\n");
    const common = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
    writeFileSync(join(common, "config"), `[filter "x"]\n\tclean = touch ${marker}\n`, {
      flag: "a",
    });
    await expect(guard.snapshot(path)).rejects.toBeInstanceOf(InvalidTargetError);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("what a sandbox mounts", () => {
  it("is the worktree the execution names, and a directory outside it is refused", async () => {
    const { path } = await worktree();
    await expect(
      runProjectCode(
        { isolation: IsolationMode.HostPostCheck },
        {
          command: "true",
          args: [],
          imageCommand: ["true"],
          dir: { worktreePath: path, cwd: "/tmp" },
          timeoutMs: 10_000,
        },
        new RealClock(),
      ),
    ).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("only with a .git that is a plain file resolving where it stands", async () => {
    const { path } = await worktree();
    expect((await checkedWorktree(IsolationMode.Container, path)).dotGit).toMatch(/\/\.git$/u);
    const linked = scratchDir("sf-linked-");
    symlinkSync(scratchDir("sf-home-"), join(linked, ".git"));
    await expect(checkedWorktree(IsolationMode.Container, linked)).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
    await expect(checkedWorktree(IsolationMode.Container, scratchDir("sf-none-"))).rejects.toThrow(
      /no \.git/u,
    );
  });
});
