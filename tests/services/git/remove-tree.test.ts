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
import { removeTree, type RemovalDeps } from "../../../src/services/git/remove-tree.js";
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

  it("a process still alive in it: nothing removed, the quarantine kept and named", async () => {
    const { base, root } = tree();
    const deps: RemovalDeps = {
      platform: "linux",
      alive: () => Promise.resolve(true),
      run: () => Promise.reject(new Error("no command may run")),
    };
    const error = (await removeTree(root, { deps }).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toContain("still holds");
    const [quarantine] = readdirSync(base);
    expect(error.message).toContain(String(quarantine));
    expect(existsSync(join(base, String(quarantine), "worktree/inner/a.txt"))).toBe(true);
  });

  it("no proof either way (lsof failed): nothing removed", async () => {
    const { base, root } = tree();
    const deps: RemovalDeps = {
      platform: "linux",
      alive: () => Promise.resolve(undefined),
      run: () => Promise.reject(new Error("no command may run")),
    };
    await expect(removeTree(root, { deps })).rejects.toThrow(/no proof/u);
    expect(readdirSync(base)).toHaveLength(1);
  });

  it("on macOS the removal runs under sandbox-exec, writing in the quarantine only", async () => {
    const { base, root } = tree();
    const calls: (readonly string[])[] = [];
    const deps: RemovalDeps = {
      platform: "darwin",
      alive: () => Promise.resolve(false),
      run: (command, args) => {
        calls.push([command, ...args]);
        // stands in for the sandboxed rm: the test's own removal
        if (args.includes("/bin/rm")) rmSync(String(args.at(-1)), { recursive: true, force: true });
        return Promise.resolve({ exitCode: 0, stderr: "" });
      },
    };
    await removeTree(root, { deps });
    expect(calls.map((call) => call[0])).toEqual([
      "/usr/bin/sandbox-exec",
      "/usr/bin/sandbox-exec",
    ]);
    const quarantine = String(calls[0]?.at(-1));
    for (const call of calls) {
      expect(call[2]).toContain("(deny file-write*)");
      expect(call[2]).toContain(`(allow file-write* (subpath ${JSON.stringify(quarantine)}))`);
    }
    expect(calls.map((call) => call[3])).toEqual(["/bin/chmod", "/bin/rm"]);
    expect(readdirSync(base)).toEqual([]);
  });
});
