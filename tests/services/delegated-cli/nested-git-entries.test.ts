import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IsolationMode } from "../../../src/config/factory-config.js";
import {
  BoundaryViolationError,
  FactorySandboxUnavailableError,
  InvalidTargetError,
  WorktreeGoneError,
} from "../../../src/errors/factory-errors.js";
import { runProjectCode } from "../../../src/services/delegated-cli/sandbox/run-sandboxed.js";
import { checkedWorktree } from "../../../src/services/delegated-cli/sandbox/worktree-root.js";
import { WorkspaceBoundaryGuard } from "../../../src/services/delegated-cli/workspace-boundary-guard.js";
import { GitWorktreeService } from "../../../src/services/git/git-worktree.service.js";
import { removeNestedGitEntries } from "../../../src/services/git/nested-git.js";
import { liveMarkerOf } from "../../../src/services/git/remove-tree.js";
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
  const ref = { worktreePath: handle.worktreePath, gitDir: handle.gitDir };
  return { service, guard, path: handle.worktreePath, ref, handle };
}

describe("a .git entry below the worktree's root (git shows none of them)", () => {
  it("a link named .git is tampering: the worktree is lost, never mounted or reverted around", async () => {
    const { guard, path, ref } = await worktree();
    const snapshot = await guard.snapshot(ref);
    mkdirSync(join(path, "packages/app"), { recursive: true });
    symlinkSync(scratchDir("sf-home-"), join(path, "packages/app/.git"));
    const inspection = await guard.inspect(snapshot);
    expect(inspection.tampered).toBe(true);
    expect(inspection.violations).toEqual(["packages/app/.git (a .git link inside the worktree)"]);
  });

  it("a nested repository or a .GIT directory in another case is tampering: git is never asked", async () => {
    const { guard, path, ref } = await worktree();
    const snapshot = await guard.snapshot(ref);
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
    const { guard, path, ref } = await worktree();
    const snapshot = await guard.snapshot(ref);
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
    const { service, path, ref } = await worktree();
    const head = git(path, "rev-parse", "HEAD").trim();
    const outside = scratchDir("sf-outside-");
    writeFileSync(join(outside, "keep.txt"), "keep");
    mkdirSync(join(path, "vendor/lib"), { recursive: true });
    git(join(path, "vendor/lib"), "init", "-q");
    mkdirSync(join(path, "a"), { recursive: true });
    symlinkSync(outside, join(path, "a/.git"));
    await service.revert(ref, head);
    expect(existsSync(join(path, "vendor/lib"))).toBe(false);
    expect(existsSync(join(path, "a/.git"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("a submodule entry the session added to the index is a violation", async () => {
    const { guard, path, ref } = await worktree();
    const snapshot = await guard.snapshot(ref);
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
    const { guard, path, ref, other } = await withSubmodule();
    const snapshot = await guard.snapshot(ref);
    git(path, "update-index", "--cacheinfo", `160000,${other},sub`);
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a submodule entry removed is a violation", async () => {
    const { guard, path, ref } = await withSubmodule();
    const snapshot = await guard.snapshot(ref);
    git(path, "rm", "-q", "--cached", "sub");
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a submodule entry named __proto__ is compared like any other", async () => {
    const { guard, path, ref, other } = await withSubmodule("__proto__");
    const snapshot = await guard.snapshot(ref);
    git(path, "update-index", "--cacheinfo", `160000,${other},__proto__`);
    git(path, "commit", "-q", "-m", "repoint");
    expect((await guard.inspect(snapshot)).violations).toContain(
      "__proto__ (a submodule entry added, repointed or removed)",
    );
    const again = await withSubmodule("__proto__");
    const before = await again.guard.snapshot(again.ref);
    git(again.path, "rm", "-q", "--cached", "__proto__");
    expect((await again.guard.inspect(before)).violations).toContain(
      "__proto__ (a submodule entry added, repointed or removed)",
    );
  });

  it("a repointed submodule committed, the index reset afterwards, is still a violation", async () => {
    const { guard, path, ref, other } = await withSubmodule();
    const snapshot = await guard.snapshot(ref);
    git(path, "update-index", "--cacheinfo", `160000,${other},sub`);
    git(path, "commit", "-q", "-m", "repoint");
    git(path, "read-tree", snapshot.head);
    expect((await guard.inspect(snapshot)).violations).toContain(
      "sub (a submodule entry added, repointed or removed)",
    );
  });

  it("a worktree that already holds one is refused before the session", async () => {
    const { guard, path, ref } = await worktree();
    mkdirSync(join(path, "deep"), { recursive: true });
    symlinkSync("/", join(path, "deep/.git"));
    await expect(guard.snapshot(ref)).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("the git config is checked before git is asked anything", () => {
  it("a clean filter never runs during the snapshot's status", async () => {
    const { guard, path, ref } = await worktree();
    const marker = join(scratchDir("sf-marker-"), "ran");
    writeFileSync(join(path, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(path, "a.txt"), "changed\n");
    const common = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
    writeFileSync(join(common, "config"), `[filter "x"]\n\tclean = touch ${marker}\n`, {
      flag: "a",
    });
    await expect(guard.snapshot(ref)).rejects.toBeInstanceOf(InvalidTargetError);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a repository's config is checked before git checks anything out", () => {
  it("a smudge filter never runs when the worktree is made", async () => {
    const repo = standaloneRepo();
    const marker = join(scratchDir("sf-marker-"), "ran");
    writeFileSync(join(repo.root, ".gitattributes"), "*.ts filter=x\n");
    git(repo.root, "add", ".gitattributes");
    git(repo.root, "commit", "-q", "-m", "attributes");
    writeFileSync(join(repo.root, ".git/config"), `[filter "x"]\n\tsmudge = touch ${marker}\n`, {
      flag: "a",
    });
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    await expect(
      service.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-smudge" }),
    ).rejects.toBeInstanceOf(InvalidTargetError);
    expect(existsSync(marker)).toBe(false);
  });

  it("nor one placed in config.worktree (extensions.worktreeConfig)", async () => {
    const repo = standaloneRepo();
    const marker = join(scratchDir("sf-marker-"), "ran");
    writeFileSync(join(repo.root, ".gitattributes"), "*.ts filter=x\n");
    git(repo.root, "add", ".gitattributes");
    git(repo.root, "commit", "-q", "-m", "attributes");
    writeFileSync(join(repo.root, ".git/config"), "[extensions]\n\tworktreeConfig = true\n", {
      flag: "a",
    });
    writeFileSync(
      join(repo.root, ".git/config.worktree"),
      `[filter "x"]\n\tsmudge = touch ${marker}\n`,
    );
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    await expect(
      service.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-wt" }),
    ).rejects.toBeInstanceOf(InvalidTargetError);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("host git never follows the worktree's .git pointer", () => {
  it("a pointer forged to a gitdir of the session's making is not what git reads", async () => {
    const { service, path, ref, handle } = await worktree();
    const marker = join(scratchDir("sf-marker-"), "ran");
    // a gitdir inside the worktree, with a clean filter, and the pointer turned to it
    const forged = join(path, "src/fixtures/gd");
    mkdirSync(forged, { recursive: true });
    git(forged, "init", "-q", "--bare");
    writeFileSync(
      join(forged, "config"),
      `[core]\n\tbare = false\n[filter "x"]\n\tclean = touch ${marker}\n`,
      { flag: "a" },
    );
    mkdirSync(join(forged, "info"), { recursive: true });
    writeFileSync(join(forged, "info/attributes"), "* filter=x\n");
    writeFileSync(join(path, ".git"), `gitdir: ${forged}\n`);
    writeFileSync(join(path, "src/app.ts"), "export const app = 2;\n");
    await service.status(ref);
    await service.diffNames(ref, "HEAD");
    expect(existsSync(marker)).toBe(false);
    // and the digest the factory recorded no longer matches: the pointer changed
    expect(await service.metadataDigest(ref)).not.toBe(handle.metadataDigest);
  });

  it("the gitdir is the one git registered, not the pointer's", async () => {
    const { handle, path } = await worktree();
    expect(handle.gitDir).toMatch(/\/worktrees\/[^/]+$/u);
    expect(git(path, "rev-parse", "--path-format=absolute", "--git-dir").trim()).toBe(
      realpathSync(handle.gitDir),
    );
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

describe("a worktree that changed outside a session, or cannot be read", () => {
  it("a snapshot refuses metadata that differs from what was recorded when the worktree was made", async () => {
    const { guard, path, ref, handle } = await worktree();
    writeFileSync(join(path, ".git"), "gitdir: /elsewhere\n");
    await expect(guard.snapshot(ref, handle.metadataDigest)).rejects.toBeInstanceOf(
      BoundaryViolationError,
    );
    // discarded by file-system operations: no git ran in it
    expect(existsSync(path)).toBe(false);
    expect(existsSync(handle.gitDir)).toBe(false);
  });

  it("the undo removes a worktree whose .git pointer was rewritten, and its branch", async () => {
    const repo = standaloneRepo();
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    const handle = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-undo",
    });
    writeFileSync(join(handle.worktreePath, ".git"), "gitdir: /elsewhere\n");
    await service.removeWorktree({ repoPath: repo.root, executionId: "exec-undo" });
    expect(existsSync(handle.worktreePath)).toBe(false);
    expect(existsSync(handle.gitDir)).toBe(false);
    expect(git(repo.root, "branch", "--list", handle.branch).trim()).toBe("");
  });

  it("a directory the session made unreadable is a violation, and the discard still removes it", async () => {
    const { guard, path, ref, service } = await worktree();
    const snapshot = await guard.snapshot(ref);
    mkdirSync(join(path, "locked/inner"), { recursive: true });
    chmodSync(join(path, "locked"), 0o000);
    try {
      const inspection = await guard.inspect(snapshot);
      expect(inspection.tampered).toBe(true);
      expect(inspection.violations.join(" ")).toContain("locked");
      await service.discardTampered(ref);
      expect(existsSync(path)).toBe(false);
    } finally {
      if (existsSync(join(path, "locked"))) chmodSync(join(path, "locked"), 0o700);
    }
  });

  it("a worktree that is gone is a typed refusal, not a crash", async () => {
    const { path, ref, service } = await worktree();
    rmSync(path, { recursive: true, force: true });
    const gone = await service.nestedGitEntries(ref).catch((caught: unknown) => caught);
    expect(gone).toBeInstanceOf(WorktreeGoneError);
    expect(String(gone)).toContain("not recorded");
  });
});

describe("removing nested .git entries while someone swaps a directory", () => {
  it("a parent swapped for a link mid-walk: nothing outside the worktree is moved", async () => {
    const { path } = await worktree();
    mkdirSync(join(path, "pkg/sub/.git"), { recursive: true });
    const victim = scratchDir("sf-victim-");
    mkdirSync(join(victim, "sub/.git"), { recursive: true });
    writeFileSync(join(victim, "sub/.git/HEAD"), "ref: refs/heads/main\n");
    let swapped = false;
    await removeNestedGitEntries(path, {
      beforeDescent: (dir) => {
        if (!swapped && dir.endsWith("/pkg")) {
          swapped = true;
          rmSync(dir, { recursive: true, force: true });
          symlinkSync(victim, dir);
        }
      },
    }).catch(() => undefined);
    expect(swapped).toBe(true);
    expect(existsSync(join(victim, "sub/.git/HEAD"))).toBe(true);
  });

  it("an entry that is not the one looked at: the quarantine stays, named in the error, nothing deleted", async () => {
    const { path } = await worktree();
    mkdirSync(join(path, "pkg/.git"), { recursive: true });
    writeFileSync(join(path, "pkg/.git/HEAD"), "ref: refs/heads/main\n");
    const error = (await removeNestedGitEntries(path, {
      beforeRemove: (entry) => {
        // swapped for another directory between the look and the removal
        rmSync(entry, { recursive: true, force: true });
        mkdirSync(entry);
        writeFileSync(join(entry, "keep.txt"), "someone else's");
      },
    }).catch((caught: unknown) => caught)) as Error;
    expect(error).toBeInstanceOf(Error);
    const quarantine = /(\S*\.sf-removing-[^\s/]+)/u.exec(error.message)?.[1] ?? "";
    expect(quarantine).not.toBe("");
    expect(existsSync(quarantine)).toBe(true);
    const kept = readdirSync(quarantine, { recursive: true }).map(String);
    expect(kept.some((name) => name.endsWith("keep.txt"))).toBe(true);
  });

  it("an ancestor swapped for a link as the walk enters its child: nothing outside is removed", async () => {
    const { path } = await worktree();
    mkdirSync(join(path, "pkg/sub/.git"), { recursive: true });
    const victim = scratchDir("sf-victim-");
    mkdirSync(join(victim, "sub/.git"), { recursive: true });
    writeFileSync(join(victim, "sub/.git/HEAD"), "ref: refs/heads/main\n");
    let swapped = false;
    await removeNestedGitEntries(path, {
      beforeDescent: (dir) => {
        if (!swapped && dir.endsWith("/pkg/sub")) {
          swapped = true;
          const parent = dir.slice(0, -"/sub".length);
          rmSync(parent, { recursive: true, force: true });
          symlinkSync(victim, parent);
        }
      },
    }).catch(() => undefined);
    expect(swapped).toBe(true);
    expect(existsSync(join(victim, "sub/.git/HEAD"))).toBe(true);
  });

  it.each([
    ["555", 0o555],
    ["000", 0o000],
  ])("a nested .git locked at mode %s is removed", async (_name, mode) => {
    const { path } = await worktree();
    mkdirSync(join(path, "pkg/.git/objects"), { recursive: true });
    chmodSync(join(path, "pkg/.git"), mode);
    try {
      await removeNestedGitEntries(path);
    } finally {
      if (existsSync(join(path, "pkg/.git"))) chmodSync(join(path, "pkg/.git"), 0o700);
    }
    expect(existsSync(join(path, "pkg/.git"))).toBe(false);
    expect(existsSync(join(path, "pkg"))).toBe(true);
  });

  it("a walk that fails puts the worktree back and names the quarantine", async () => {
    const { path } = await worktree();
    mkdirSync(join(path, "pkg/sub"), { recursive: true });
    const error = (await removeNestedGitEntries(path, {
      beforeDescent: (dir) => {
        if (dir.endsWith("/pkg"))
          throw Object.assign(new Error("too long"), { code: "ENAMETOOLONG" });
      },
    }).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toContain(".sf-removing-");
    expect(existsSync(join(path, "pkg/sub"))).toBe(true);
  });
});

describe("a revert on macOS, where a process that escaped the sandbox may still act", () => {
  it("discards the worktree instead of running git in it; elsewhere it reverts in place", async () => {
    const darwin = await worktree();
    const guard = new WorkspaceBoundaryGuard(darwin.service, darwin.service, POLICY, true);
    const snapshot = await guard.snapshot(darwin.ref);
    mkdirSync(join(darwin.path, "junk/deep"), { recursive: true });
    await guard.revert(snapshot);
    expect(existsSync(darwin.path)).toBe(false);
    const linux = await worktree();
    const inPlace = new WorkspaceBoundaryGuard(linux.service, linux.service, POLICY, false);
    const kept = await inPlace.snapshot(linux.ref);
    mkdirSync(join(linux.path, "junk/deep"), { recursive: true });
    await inPlace.revert(kept);
    expect(existsSync(join(linux.path, "junk"))).toBe(false);
    expect(existsSync(linux.path)).toBe(true);
  });
});

describe("a worktree a run may still be in", () => {
  it("is not removed while its live marker is there: kept in place, the marker named", async () => {
    const repo = standaloneRepo();
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    const handle = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-live",
    });
    writeFileSync(liveMarkerOf(handle.worktreePath), "run");
    const refused = (await service
      .removeWorktree({ repoPath: repo.root, executionId: "exec-live" })
      .catch((caught: unknown) => caught)) as Error;
    expect(refused.message).toContain(liveMarkerOf(handle.worktreePath));
    expect(existsSync(handle.worktreePath)).toBe(true);
    rmSync(liveMarkerOf(handle.worktreePath));
    await service.removeWorktree({ repoPath: repo.root, executionId: "exec-live" });
    expect(existsSync(handle.worktreePath)).toBe(false);
  });

  it("kept quarantines are swept at start, but not one whose run may still be live", async () => {
    const repo = standaloneRepo();
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    mkdirSync(join(repo.worktreeRoot, ".sf-removing-old/exec-old/src"), { recursive: true });
    mkdirSync(join(repo.worktreeRoot, ".sf-removing-live/exec-live/src"), { recursive: true });
    writeFileSync(join(repo.worktreeRoot, "exec-live.live"), "run");
    const kept = await service.sweepQuarantines();
    expect(existsSync(join(repo.worktreeRoot, ".sf-removing-old"))).toBe(false);
    expect(existsSync(join(repo.worktreeRoot, ".sf-removing-live"))).toBe(true);
    expect(kept.join(" ")).toContain(".sf-removing-live");
  });
});
