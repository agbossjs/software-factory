import { describe, expect, it } from "vitest";
import { CollectResultAction } from "../../src/actions/collect-result.action.js";
import { BoundaryViolationError } from "../../src/errors/factory-errors.js";

/** The action with ports that record what was asked: any git call in a tampered tree is a failure. */
function action(over: {
  digest: string;
  nested?: readonly string[];
  discard?: () => Promise<void>;
}) {
  const asked: string[] = [];
  const git = (name: string) => () => {
    asked.push(name);
    return Promise.reject(new Error(`git ${name} must not run in a tampered tree`));
  };
  const reads = {
    nestedGitEntries: () =>
      Promise.resolve((over.nested ?? []).map((path) => ({ path, symlink: false }))),
    metadataDigest: () => Promise.resolve(over.digest),
    status: git("status"),
    diffNames: git("diffNames"),
    linksAmong: git("linksAmong"),
  };
  const writes = {
    discardTampered: () => {
      asked.push("discardTampered");
      return over.discard?.() ?? Promise.resolve();
    },
    removeWorktree: git("removeWorktree"),
    preparePatch: git("preparePatch"),
  };
  const context = {
    subPath: ".",
    allowedPaths: ["**"],
    allowCiWorkflowEdits: false,
    root: { executionId: "exec-1" },
    signal: new AbortController().signal,
  };
  const idempotency = { fenced: (_key: string, fn: () => Promise<unknown>) => fn() };
  const instance = new (
    CollectResultAction as unknown as new (...deps: unknown[]) => CollectResultAction
  )(reads, writes, {}, {}, context, idempotency);
  const input = {
    task: { target: { repoPath: "/repo", subPath: "." } },
    worktree: {
      worktreePath: "/w/exec-1",
      gitDir: "/repo/.git/worktrees/exec-1",
      metadataDigest: "as-made",
      branch: "b",
      baseRef: "r",
      headSha: "h",
    },
    report: { summary: "done", filesChanged: [] },
  };
  return { asked, run: () => instance.execute(input as never) };
}

describe("collect-result in a worktree whose git metadata changed", () => {
  it("runs no git command at all: the tree goes by file-system operations, and the run is refused", async () => {
    const { asked, run } = action({ digest: "changed" });
    await expect(run()).rejects.toBeInstanceOf(BoundaryViolationError);
    expect(asked).toEqual(["discardTampered"]);
  });

  it("does the same for a .git entry below the root", async () => {
    const { asked, run } = action({ digest: "as-made", nested: ["src/fixtures/gd/.git"] });
    await expect(run()).rejects.toBeInstanceOf(BoundaryViolationError);
    expect(asked).toEqual(["discardTampered"]);
  });

  it("is refused even when the clean-up fails, the clean-up's error kept as the cause", async () => {
    const failure = new Error("EBUSY");
    const { run } = action({ digest: "changed", discard: () => Promise.reject(failure) });
    const error = (await run().catch((caught: unknown) => caught)) as BoundaryViolationError;
    expect(error).toBeInstanceOf(BoundaryViolationError);
    expect(error.cause).toBe(failure);
  });
});
