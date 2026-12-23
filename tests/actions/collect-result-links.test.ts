import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CollectResultAction } from "../../src/actions/collect-result.action.js";
import { BoundaryViolationError } from "../../src/errors/factory-errors.js";
import { GitWorktreeService } from "../../src/services/git/git-worktree.service.js";
import { git, scratchDir, standaloneRepo } from "../support/git-fixture.js";
import { testSettings } from "../support/settings.js";

/** Reached only when the boundary held: collect-result then runs agboss check. */
class ReachedCheck extends Error {}

/**
 * collect-result over a real worktree: what ran there after the session (npm test, agboss check
 * of the target's code) is checked again, links included, before anything is collected.
 */
async function collect(change: (path: string) => void) {
  const repo = standaloneRepo();
  const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
  const handle = await service.addWorktree({
    repoPath: repo.root,
    baseBranch: "main",
    executionId: "exec-links",
  });
  change(handle.worktreePath);
  const agboss = { checkJson: () => Promise.reject(new ReachedCheck()) };
  const slots = { withSlot: (_signal: AbortSignal, fn: () => Promise<unknown>) => fn() };
  const context = {
    subPath: ".",
    allowedPaths: ["**"],
    allowCiWorkflowEdits: false,
    root: { executionId: "exec-links" },
    signal: new AbortController().signal,
  };
  const idempotency = { fenced: (_key: string, fn: () => Promise<unknown>) => fn() };
  const action = new (
    CollectResultAction as unknown as new (...deps: unknown[]) => CollectResultAction
  )(service, service, agboss, slots, context, idempotency);
  return action
    .execute({
      task: { target: { repoPath: repo.root, subPath: "." } },
      worktree: handle,
      report: { summary: "done", filesChanged: [] },
    } as never)
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

describe("collect-result's last boundary check", () => {
  it("refuses a link made after the session guard (by a run of the target's code)", async () => {
    const error = await collect((path) => {
      mkdirSync(join(path, "lib"), { recursive: true });
      symlinkSync("..", join(path, "lib/up"));
    });
    expect(error).toBeInstanceOf(BoundaryViolationError);
    expect((error as BoundaryViolationError).paths.join(" ")).toContain("lib/up");
  });

  it("refuses a link committed and then removed from the worktree", async () => {
    const error = await collect((path) => {
      symlinkSync("..", join(path, "away"));
      git(path, "add", "-A");
      git(path, "-c", "user.email=a@b.c", "-c", "user.name=n", "commit", "-q", "-m", "link");
      git(path, "rm", "-q", "away");
    });
    expect(error).toBeInstanceOf(BoundaryViolationError);
    expect((error as BoundaryViolationError).paths.join(" ")).toContain("away");
  });

  it("refuses a file that is a hard link to one outside the worktree", async () => {
    const outside = join(scratchDir("sf-outside-"), "config");
    writeFileSync(outside, "[core]\n");
    const error = await collect((path) => {
      linkSync(outside, join(path, "innocent.txt"));
    });
    // macOS only: elsewhere a hard link cannot leave the sandbox's mount (EXDEV), and build tools
    // (cargo, pnpm) make them inside the worktree all the time
    if (process.platform === "darwin") {
      expect(error).toBeInstanceOf(BoundaryViolationError);
      expect((error as BoundaryViolationError).paths.join(" ")).toContain("innocent.txt");
    } else {
      expect(error).toBeInstanceOf(ReachedCheck);
    }
  });

  it("tells hard links apart on macOS only", async () => {
    const repo = standaloneRepo();
    const service = new GitWorktreeService(testSettings({ worktreeRoot: repo.worktreeRoot }));
    const handle = await service.addWorktree({
      repoPath: repo.root,
      baseBranch: "main",
      executionId: "exec-hard",
    });
    writeFileSync(join(handle.worktreePath, "a.txt"), "a");
    linkSync(join(handle.worktreePath, "a.txt"), join(handle.worktreePath, "b.txt"));
    const paths = ["a.txt", "b.txt"];
    expect(await service.linksAmong(handle, paths, [], { hardLinks: true })).toEqual(paths);
    expect(await service.linksAmong(handle, paths, [], { hardLinks: false })).toEqual([]);
  });

  it("lets ordinary changes through to the check", async () => {
    const error = await collect((path) => {
      mkdirSync(join(path, "lib"), { recursive: true });
      git(path, "status");
    });
    expect(error).toBeInstanceOf(ReachedCheck);
  });
});
