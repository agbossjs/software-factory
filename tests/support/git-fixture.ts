import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A scratch directory removed after the file's tests (real path: macOS temp is a symlink). */
export function scratchDir(prefix = "sf-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: scratchHome(), GIT_CONFIG_NOSYSTEM: "1" },
  });
}

let home: string | undefined;
function scratchHome(): string {
  home ??= scratchDir("sf-home-");
  return home;
}

export function put(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export interface RepoFixture {
  readonly root: string;
  readonly worktreeRoot: string;
}

/** A git repository with one commit of `files` on `main`, and a directory for its worktrees. */
export function makeRepo(files: Readonly<Record<string, string>>): RepoFixture {
  const base = scratchDir("sf-repo-");
  const root = join(base, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "factory@example.test");
  git(root, "config", "user.name", "Factory Test");
  git(root, "config", "commit.gpgsign", "false");
  put(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "initial");
  return { root, worktreeRoot: join(base, "worktrees") };
}

const PROJECT = (name: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name, private: true, scripts: { test: "node test.js" } }),
  "test.js": "process.exit(0);\n",
  "src/app.ts": "export const app = 1;\n",
});

/** A standalone repository: the project is the root. */
export const standaloneRepo = (): RepoFixture =>
  makeRepo({
    ...PROJECT("standalone"),
    "gates.yaml": "gates: {}\n",
    ".gitignore": "*.log\ncache/\n",
  });

/** A monorepo: two projects, a protected file in each, a CI workflow at the root. */
export const monorepo = (): RepoFixture =>
  makeRepo({
    "package.json": JSON.stringify({ name: "mono", private: true }),
    ".gitignore": "*.log\ncache/\n",
    ".github/workflows/ci.yml": "name: ci\n",
    ...Object.fromEntries(
      ["app-a", "app-b", "packages/app-a"].flatMap((dir) =>
        Object.entries({
          ...PROJECT(dir),
          "gates.yaml": "gates: {}\n",
          "eval/approvals.jsonl": "",
          "signers.jsonl": "",
        }).map(([path, content]) => [`${dir}/${path}`, content] as const),
      ),
    ),
  });

export function linkInside(root: string, from: string, to: string): void {
  symlinkSync(to, join(root, from));
}
