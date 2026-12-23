import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  rmSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InvalidTargetError } from "../../../src/errors/factory-errors.js";
import {
  changedBetween,
  framed,
  gitMetadataDigest,
  repositoryDirsOf,
  signatureOf,
} from "../../../src/services/git/git-integrity.js";
import { runGit, sanitizedGitEnv } from "../../../src/services/git/run-git.js";
import { git, scratchDir, standaloneRepo } from "../../support/git-fixture.js";

/** Runs around git's parse of a config: lets a test swap the file on disk while the check runs. */
const aroundParse: { before?: () => void; after?: () => void } = {};

vi.mock("../../../src/services/git/run-git.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/services/git/run-git.js")>();
  return {
    ...real,
    runGit: vi.fn(async (cwd: string, args: readonly string[], input?: Buffer) => {
      const parsesConfig = args[0] === "config";
      if (parsesConfig) aroundParse.before?.();
      const out = await real.runGit(cwd, args, input);
      if (parsesConfig) aroundParse.after?.();
      return out;
    }),
  };
});

afterEach(() => {
  delete aroundParse.before;
  delete aroundParse.after;
  vi.mocked(runGit).mockClear();
});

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
    ["a section named like a prototype property", '[constructor "x"]\n\turl = y\n'],
    ["a section named __proto__", '[__proto__ "x"]\n\turl = y\n'],
    ["a section named toString", '[toString "x"]\n\tmerge = y\n'],
    ["core.worktree", "[core]\n\tworktree = /elsewhere\n"],
    ["a remote vcs helper", '[remote "origin"]\n\tvcs = evil\n'],
    ["an interactive diff filter", "[interactive]\n\tdiffFilter = touch /tmp/p\n"],
    ["a submodule", '[submodule "s"]\n\turl = ../s\n\tupdate = !touch /tmp/p\n'],
    ["a gc hook", "[gc]\n\tauto = 1\n"],
    ["a protocol setting", "[protocol]\n\tallow = always\n"],
    ["a promisor remote", '[remote "origin"]\n\tpromisor = true\n'],
    ["a remote with an empty subsection", '[remote ""]\n\turl = x\n'],
    ["a plain key under a subsection", '[core "sub"]\n\tbare = false\n'],
    ["a key git may add tomorrow", "[future]\n\tthing = x\n"],
  ])("refuses %s", async (_name, config) => {
    await expect(digestWith(config)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("takes a config of plain settings", async () => {
    const digest = await digestWith(
      '[user]\n\tname = x\n[branch "main"]\n\tremote = origin\n[core]\n\tIgnoreCase = false\n' +
        '[remote "origin"]\n\turl = https://example.test/r.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' +
        '[branch "feat.x"]\n\tmerge = refs/heads/feat.x\n[extensions]\n\tworktreeConfig = true\n',
    );
    expect(digest).toMatch(/^[^\n]+\t[0-9a-f]{64}(?:\n[^\n]+\t[0-9a-f]{64})+$/u);
  });

  it("takes the config of a linked worktree (common config and config.worktree)", async () => {
    const repo = standaloneRepo();
    const linked = join(repo.worktreeRoot, "w1");
    git(repo.root, "worktree", "add", "-q", "-b", "w1", linked);
    writeFileSync(
      join(repo.root, ".git/worktrees/w1/config.worktree"),
      "[core]\n\tautocrlf = false\n",
    );
    expect(await gitMetadataDigest(linked)).toMatch(
      /^[^\n]+\t[0-9a-f]{64}(?:\n[^\n]+\t[0-9a-f]{64})+$/u,
    );
  });

  it("refuses a config that is a symbolic link", async () => {
    const repo = standaloneRepo();
    const config = join(repo.root, ".git/config");
    renameSync(config, join(repo.root, "real-config"));
    symlinkSync(join(repo.root, "real-config"), config);
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("refuses the same in the worktree's own config", async () => {
    const repo = standaloneRepo();
    writeFileSync(join(repo.root, ".git/config.worktree"), "[core]\n\tfsmonitor = x\n");
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("a config file is read once: the bytes checked are the bytes hashed", () => {
  const EVIL = "[core]\n\tfsmonitor = touch /tmp/p\n";

  it("git parses the bytes the factory read, on stdin, never the path", async () => {
    const repo = standaloneRepo();
    await gitMetadataDigest(repo.root);
    const parses = vi.mocked(runGit).mock.calls.filter(([, args]) => args[0] === "config");
    expect(parses.length).toBeGreaterThan(0);
    for (const [, args, input] of parses) {
      expect(args).toEqual(["config", "--list", "--null", "--no-includes", "--file", "-"]);
      expect(input).toBeInstanceOf(Buffer);
    }
  });

  it("a config swapped to code after the check is not what gets hashed", async () => {
    const repo = standaloneRepo();
    const config = join(repo.root, ".git/config");
    const plain = readFileSync(config);
    const baseline = await gitMetadataDigest(repo.root);
    aroundParse.after = () => {
      writeFileSync(config, Buffer.concat([plain, Buffer.from(EVIL)]));
    };
    // the swap lands between the check and any later read: the digest is still the checked bytes'
    expect(await gitMetadataDigest(repo.root)).toBe(baseline);
    delete aroundParse.after;
    // and the swapped file is refused on the next look, so it can never become a baseline
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("a config of code swapped to a plain one before git parses it is still refused", async () => {
    const repo = standaloneRepo();
    const config = join(repo.root, ".git/config");
    const plain = readFileSync(config);
    appendFileSync(config, EVIL);
    aroundParse.before = () => {
      writeFileSync(config, plain);
    };
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });
});

describe("what else steers the objects git shows is in the digest", () => {
  it.each([
    [
      "a replace ref",
      "refs/replace/0123456789012345678901234567890123456789",
      "0123456789012345678901234567890123456789\n",
    ],
    [
      "a packed replace ref",
      "packed-refs",
      "0123456789012345678901234567890123456789 refs/replace/0123456789012345678901234567890123456789\n",
    ],
    ["an alternate object store", "objects/info/alternates", "/elsewhere/objects\n"],
    ["a graft", "info/grafts", "0123456789012345678901234567890123456789\n"],
    ["a shallow file", "shallow", "0123456789012345678901234567890123456789\n"],
    ["a new hook", "hooks/post-checkout", "#!/bin/sh\n"],
  ])("%s changes it", async (_name, path, content) => {
    const repo = standaloneRepo();
    const before = await gitMetadataDigest(repo.root);
    mkdirSync(dirname(join(repo.root, ".git", path)), { recursive: true });
    writeFileSync(join(repo.root, ".git", path), content);
    expect(await gitMetadataDigest(repo.root)).not.toBe(before);
  });

  it("a FIFO among the hooks refuses the repository instead of hanging the factory", async () => {
    const repo = standaloneRepo();
    execFileSync("mkfifo", [join(repo.root, ".git/hooks/pre-commit")]);
    await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("a missing directory and an empty one are told apart", async () => {
    const repo = standaloneRepo();
    const before = await gitMetadataDigest(repo.root);
    mkdirSync(join(repo.root, ".git/refs/replace"), { recursive: true });
    expect(await gitMetadataDigest(repo.root)).not.toBe(before);
  });

  it("a directory that cannot be listed refuses the repository", async () => {
    const repo = standaloneRepo();
    const hooks = join(repo.root, ".git/hooks");
    chmodSync(hooks, 0o000);
    try {
      await expect(gitMetadataDigest(repo.root)).rejects.toBeInstanceOf(InvalidTargetError);
    } finally {
      chmodSync(hooks, 0o755);
    }
  });

  it("two hooks and one hook whose text spells both never hash alike", async () => {
    const repo = standaloneRepo();
    const hooks = join(repo.root, ".git/hooks");
    for (const name of readdirSync(hooks)) rmSync(join(hooks, name));
    writeFileSync(join(hooks, "a"), "x");
    writeFileSync(join(hooks, "b"), "y");
    const two = await gitMetadataDigest(repo.root);
    rmSync(join(hooks, "b"));
    writeFileSync(join(hooks, "a"), "x\nb=y");
    expect(await gitMetadataDigest(repo.root)).not.toBe(two);
  });

  it("a hook made executable changes it", async () => {
    const repo = standaloneRepo();
    writeFileSync(join(repo.root, ".git/hooks/pre-push"), "#!/bin/sh\n", { mode: 0o644 });
    const before = await gitMetadataDigest(repo.root);
    chmodSync(join(repo.root, ".git/hooks/pre-push"), 0o755);
    expect(await gitMetadataDigest(repo.root)).not.toBe(before);
  });

  it("frames each part: present or not, its length, its bytes", () => {
    expect(framed(undefined).equals(framed(""))).toBe(false);
    expect(framed("<missing>").equals(framed(undefined))).toBe(false);
    expect(
      Buffer.concat([framed("ab"), framed("c")]).equals(Buffer.concat([framed("a"), framed("bc")])),
    ).toBe(false);
  });

  it("a repository is resolved once and must be a real one", async () => {
    const repo = standaloneRepo();
    expect((await repositoryDirsOf(repo.root)).gitDir).toBe(join(repo.root, ".git"));
    // a pointer of more than one line
    const twoLines = scratchDir("sf-ptr-");
    writeFileSync(
      join(twoLines, ".git"),
      `gitdir: ${join(repo.root, ".git")}\ngitdir: /elsewhere\n`,
    );
    await expect(repositoryDirsOf(twoLines)).rejects.toBeInstanceOf(InvalidTargetError);
    // a pointer to a directory that is no repository (no HEAD, objects, refs)
    const fake = scratchDir("sf-fakegit-");
    writeFileSync(join(fake, "config"), "[core]\n\tbare = true\n");
    const pointing = scratchDir("sf-ptr-");
    writeFileSync(join(pointing, ".git"), `gitdir: ${fake}\n`);
    await expect(repositoryDirsOf(pointing)).rejects.toBeInstanceOf(InvalidTargetError);
    // a repository with no config
    const noConfig = standaloneRepo();
    rmSync(join(noConfig.root, ".git/config"));
    await expect(repositoryDirsOf(noConfig.root)).rejects.toBeInstanceOf(InvalidTargetError);
    // a relative path: git would resolve it against another directory than the check did
    await expect(repositoryDirsOf(relative(process.cwd(), repo.root))).rejects.toBeInstanceOf(
      InvalidTargetError,
    );
    // every directory it gives is absolute
    const dirs = await repositoryDirsOf(repo.root);
    expect(isAbsolute(dirs.gitDir) && isAbsolute(dirs.commonDir)).toBe(true);
    // a link in place of .git
    const linked = scratchDir("sf-ptr-");
    symlinkSync(join(repo.root, ".git"), join(linked, ".git"));
    await expect(repositoryDirsOf(linked)).rejects.toBeInstanceOf(InvalidTargetError);
  });

  it("a worktree with no .git at all is refused, not a crash", async () => {
    await expect(gitMetadataDigest(scratchDir("sf-nogit-"))).rejects.toBeInstanceOf(
      InvalidTargetError,
    );
  });

  it("git runs with no replace objects, no grafts, no lazy fetch", () => {
    const env = sanitizedGitEnv({ PATH: "/usr/bin" });
    expect(env["GIT_NO_LAZY_FETCH"]).toBe("1");
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_VALUE_0: "explicit",
    });
    expect(env["GIT_NO_REPLACE_OBJECTS"]).toBe("1");
    expect(env["GIT_GRAFT_FILE"]).toBe("/dev/null");
  });
});

describe("the signature of ignored files", () => {
  it("does not follow a symlink and does not block on a FIFO", async () => {
    const dir = scratchDir("sf-sig-");
    writeFileSync(join(dir, "real.txt"), "secret\n");
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const signature = await signatureOf(dir, ["real.txt", "link.txt", "pipe", "missing"]);
    expect(signature["link.txt"]).toMatch(/^symlink:/u);
    expect(signature["pipe"]).toMatch(/^fifo:/u);
    expect(signature["pipe"]).toMatch(/:-$/u);
    expect(signature["missing"]).toBe("gone");
    expect(signature["real.txt"]).toMatch(/^file:/u);
  });

  it("sees an ignored link retargeted", async () => {
    const dir = scratchDir("sf-sig-");
    writeFileSync(join(dir, "a"), "A");
    writeFileSync(join(dir, "b"), "B");
    symlinkSync(join(dir, "a"), join(dir, "link"));
    const before = await signatureOf(dir, ["link"]);
    rmSync(join(dir, "link"));
    symlinkSync(join(dir, "b"), join(dir, "link"));
    expect(changedBetween(before, await signatureOf(dir, ["link"]))).toEqual(["link"]);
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
