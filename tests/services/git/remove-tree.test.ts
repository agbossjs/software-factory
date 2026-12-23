import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  liveMarkerOf,
  removeTree,
  withLiveMarker,
  type RemovalDeps,
} from "../../../src/services/git/remove-tree.js";
import { scratchDir } from "../../support/git-fixture.js";

describe("removing a tree that someone may change while it goes", () => {
  it("a root that is itself a link: the link goes, its target stays", async () => {
    const base = scratchDir("sf-rm-");
    const victim = join(base, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "mine");
    symlinkSync(victim, join(base, "worktree"));
    await removeTree(join(base, "worktree"));
    expect(readdirSync(victim)).toEqual(["keep.txt"]);
    expect(existsSync(join(base, "worktree"))).toBe(false);
  });

  it("leaves no quarantine behind", async () => {
    const base = scratchDir("sf-rm-");
    mkdirSync(join(base, "worktree/x"), { recursive: true });
    await removeTree(join(base, "worktree"));
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("a tree locked against its removal", () => {
  it.each([
    ["000", 0o000],
    ["555", 0o555],
  ])("a root with mode %s is unlocked and removed", async (_name, mode) => {
    const base = scratchDir("sf-rm-");
    const root = join(base, "worktree");
    mkdirSync(join(root, "inner"), { recursive: true });
    writeFileSync(join(root, "inner/a.txt"), "a");
    chmodSync(root, mode);
    try {
      await removeTree(root);
    } finally {
      if (existsSync(root)) chmodSync(root, 0o700);
    }
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("a removal proven safe first", () => {
  const tree = () => {
    const base = scratchDir("sf-rm-");
    const root = join(base, "worktree");
    mkdirSync(join(root, "inner"), { recursive: true });
    writeFileSync(join(root, "inner/a.txt"), "a");
    return { base, root };
  };

  it("on macOS the removal runs under sandbox-exec, writing in the quarantine only", async () => {
    const { base, root } = tree();
    const calls: (readonly string[])[] = [];
    const deps: RemovalDeps = {
      platform: "darwin",
      run: (command, args) => {
        calls.push([command, ...args]);
        // stands in for the sandboxed rm: the test's own removal
        if (args.includes("/bin/rm")) rmSync(String(args.at(-1)), { recursive: true, force: true });
        return Promise.resolve({ exitCode: 0, stderr: "" });
      },
    };
    await removeTree(root, { deps });
    expect(new Set(calls.map((call) => call[0]))).toEqual(new Set(["/usr/bin/sandbox-exec"]));
    const quarantine = String(calls[0]?.at(-1));
    for (const call of calls) {
      expect(call[2]).toContain("(deny file-write*)");
      expect(call[2]).toContain(`(allow file-write* (subpath ${JSON.stringify(quarantine)}))`);
    }
    // flags a session set (uchg, uappnd) are cleared first: they would stop the removal
    expect(calls.map((call) => call[3])).toEqual([
      "/bin/chmod",
      "/usr/bin/chflags",
      "/bin/chmod",
      "/bin/rm",
    ]);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe.skipIf(process.platform !== "darwin")("the macOS removal for real (sandbox-exec)", () => {
  it("a link to a canary outside, swapped in for a directory: the canary survives", async () => {
    const base = scratchDir("sf-rm-");
    const canary = join(scratchDir("sf-canary-"), "keep");
    mkdirSync(canary);
    writeFileSync(join(canary, "keep.txt"), "mine");
    const root = join(base, "worktree");
    mkdirSync(join(root, "a"), { recursive: true });
    symlinkSync(canary, join(root, "src"));
    await removeTree(root);
    expect(readdirSync(canary)).toEqual(["keep.txt"]);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("the live marker of a run", () => {
  it("is there while the run is, gone once it is over, kept when its end was not proven", async () => {
    const root = join(scratchDir("sf-live-"), "exec-1");
    mkdirSync(root);
    let during = false;
    await withLiveMarker(root, () => {
      during = existsSync(liveMarkerOf(root));
      return Promise.resolve();
    });
    expect(during).toBe(true);
    expect(existsSync(liveMarkerOf(root))).toBe(false);
    await expect(
      withLiveMarker(root, () => Promise.reject(new Error("teardown failed"))),
    ).rejects.toThrow("teardown failed");
    expect(existsSync(liveMarkerOf(root))).toBe(true);
  });

  it("a file a session made immutable (chflags uchg) still goes", async () => {
    const base = scratchDir("sf-rm-");
    const root = join(base, "worktree");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a/locked.txt"), "x");
    execFileSync("/usr/bin/chflags", ["uchg", join(root, "a/locked.txt")]);
    await removeTree(root);
    expect(readdirSync(base)).toEqual([]);
  });
});
