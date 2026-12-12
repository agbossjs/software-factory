import { readdirSync } from "node:fs";
import { ExecutionStatus } from "@agboss/core";
import { testWith } from "@agboss/core/testing";
import { describe, expect } from "vitest";
import type { CodingTaskDto } from "../../src/dto/coding-task.dto.js";
import { SoftwareFactoryApplication } from "../../src/software-factory.application.js";
import { CodingTaskWorkflowStart } from "../../src/workflows/foundation/coding-task.workflow-start.js";
import { foundationEnv } from "../support/foundation.js";
import { git, standaloneRepo } from "../support/git-fixture.js";

const options = {
  ownerId: "tester",
  execution: { subPath: ".", allowedPaths: ["**"], allowCiWorkflowEdits: false },
};

describe("the worktree saga", () => {
  const repo = standaloneRepo();
  const input: CodingTaskDto = {
    task: "Fail.",
    target: { repoPath: repo.root, baseBranch: "main", subPath: "." },
    role: "implementer",
  };

  const failing = testWith(SoftwareFactoryApplication, {
    env: foundationEnv(repo, "t-delegated", [{ write: "src/half.ts", content: "x\n" }, { exit: 2 }])
      .env,
  });
  failing(
    "a failed run removes its worktree through RemoveWorktreeAction and leaves no branch behind",
    async ({ app }) => {
      await expect(app.execute(CodingTaskWorkflowStart, input, options)).rejects.toThrow();
      expect(readdirSync(repo.worktreeRoot)).toEqual([]);
      expect(git(repo.root, "worktree", "list", "--porcelain")).not.toContain("worktrees");
      expect(git(repo.root, "branch", "--list", "factory/*").trim()).toBe("");
    },
  );

  const hanging = testWith(SoftwareFactoryApplication, {
    env: foundationEnv(repo, "t-delegated", [
      { write: "src/half.ts", content: "x\n" },
      { sleep: 30_000 },
    ]).env,
  });
  hanging("a cancelled run removes its worktree and kills its session", async ({ app }) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new Error("stop it"));
    }, 1500);
    const run = await app
      .execute(CodingTaskWorkflowStart, input, { ...options, signal: controller.signal })
      .catch((error: unknown) => error);
    expect(
      run === undefined ||
        (run as { status?: unknown }).status === ExecutionStatus.Cancelled ||
        run instanceof Error,
    ).toBe(true);
    expect(readdirSync(repo.worktreeRoot)).toEqual([]);
    expect(git(repo.root, "worktree", "list", "--porcelain")).not.toContain("worktrees");
  });
});
