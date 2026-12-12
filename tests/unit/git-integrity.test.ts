import { appendFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InvalidTargetError } from "../../src/errors/factory-errors.js";
import {
  changedBetween,
  gitMetadataDigest,
  signatureOf,
} from "../../src/services/git/git-integrity.js";
import { scratchDir, standaloneRepo } from "../support/git-fixture.js";

const digestWith = async (config: string): Promise<string> => {
  const repo = standaloneRepo();
  appendFileSync(join(repo.root, ".git/config"), config);
  return gitMetadataDigest(repo.root);
};

describe("the git config is read as git parses it", () => {
  it.each([
    ["a filter section", '[filter "x"]\n\tclean = touch /tmp/p\n'],
    ["a filter section in capitals", '[FILTER "x"]\n\tCLEAN = touch /tmp/p\n'],
    ["the legacy [section.sub] spelling", "[Filter.x]\n\tsmudge = touch /tmp/p\n"],
    ["an include", "[include]\n\tpath = /tmp/evil\n"],
    ["an includeIf", '[includeIf "gitdir:/"]\n\tpath = /tmp/evil\n'],
    ["an alias", "[alias]\n\tst = !touch /tmp/p\n"],
    ["a credential helper", '[credential "https://x"]\n\thelper = !x\n'],
    ["a diff driver", '[diff "d"]\n\ttextconv = x\n'],
    ["fsmonitor in mixed case", "[core]\n\tFsMonitor = touch /tmp/p\n"],
    ["hooksPath without spaces", "[core]\n\thooksPath=/tmp/hooks\n"],
    ["a section header with spaces", "[  core  ]\n\t  fsmonitor   =   x\n"],
    ["a value with a continuation", "[core]\n\tsshCommand = a \\\n b\n"],
    ["a quoted value and a comment", '[core]\n\tpager = "x y" ; comment\n'],
    ["a variable under a subsection", '[core "sub"]\n\tpager = x\n'],
    ["a remote program", '[remote "o"]\n\tuploadpack = x\n'],
    ["an editor", "[core]\n\teditor = x\n"],
    ["a config git cannot parse", "[core\n\tbroken\n"],
    ["a key with a tab before the equals sign", "[core]\n\tattributesFile\t=\t/tmp/a\n"],
  ])("refuses %s", async (_name, config) => {
    await expect(digestWith(config)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("takes a config of plain settings", async () => {
    const digest = await digestWith(
      '[user]\n\tname = x\n[branch "main"]\n\tremote = origin\n[core]\n\tIgnoreCase = false\n',
    );
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("refuses the same in the worktree's own config", async () => {
    const repo = standaloneRepo();
    writeFileSync(join(repo.root, ".git/config.worktree"), "[core]\n\tfsmonitor = x\n");
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("the signature of ignored files", () => {
  it("does not follow a symlink and does not block on a FIFO", async () => {
    const dir = scratchDir("sf-sig-");
    writeFileSync(join(dir, "real.txt"), "secret\n");
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const signature = await signatureOf(dir, ["real.txt", "link.txt", "pipe", "missing"]);
    expect(signature["link.txt"]).toBe("symlink");
    expect(signature["pipe"]).toMatch(/^fifo:/u);
    expect(signature["pipe"]).toMatch(/:-$/u);
    expect(signature["missing"]).toBe("gone");
    expect(signature["real.txt"]).toMatch(/^file:/u);
  });

  it("sees a file turned into a symlink or a FIFO, and a rewrite that keeps size and mtime", async () => {
    const dir = scratchDir("sf-sig-");
    writeFileSync(join(dir, "a"), "AAAA");
    writeFileSync(join(dir, "b"), "BBBB");
    writeFileSync(join(dir, "c"), "CCCC");
    const before = await signatureOf(dir, ["a", "b", "c"]);
    execFileSync("rm", [join(dir, "a"), join(dir, "b")]);
    symlinkSync(join(dir, "c"), join(dir, "a"));
    execFileSync("mkfifo", [join(dir, "b")]);
    writeFileSync(join(dir, "c"), "DDDD");
    expect(changedBetween(before, await signatureOf(dir, ["a", "b", "c"]))).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
