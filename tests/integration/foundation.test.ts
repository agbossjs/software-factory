import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ExecutionStatus } from "@agboss/core";
import { callTool, replyWith, testWith } from "@agboss/core/testing";
import { describe, expect } from "vitest";
import { ImplementerAgent } from "../../src/agents/implementer/implementer.agent.js";
import type { CodingTaskDto } from "../../src/dto/coding-task.dto.js";
import { ExitReportDto } from "../../src/dto/exit-report.dto.js";
import { SoftwareFactoryApplication } from "../../src/software-factory.application.js";
import { WriteWorkspaceFileTool } from "../../src/tools/write-workspace-file.tool.js";
import { CodingTaskWorkflowStart } from "../../src/workflows/foundation/coding-task.workflow-start.js";
import { claudeStream, exitReportText } from "../support/fake-cli.js";
import { foundationEnv } from "../support/foundation.js";
import { git, monorepo, standaloneRepo, type RepoFixture } from "../support/git-fixture.js";

const REPORT = {
  summary: "wrote the feature",
  filesChanged: ["src/feature.ts"],
  commandsRun: [],
  decisionsMade: [],
  surprisesOrBlockers: [],
  residualRisks: [],
};

const TARGETS = [
  { name: "a standalone repository", subPath: ".", make: standaloneRepo },
  { name: "a monorepo directory", subPath: "packages/app-a", make: monorepo },
] as const;

const execOptions = (
  subPath: string,
): {
  ownerId: string;
  execution: { subPath: string; allowedPaths: string[]; allowCiWorkflowEdits: boolean };
} => ({
  ownerId: "tester",
  execution: { subPath, allowedPaths: ["**"], allowCiWorkflowEdits: false },
});

const inputOf = (repo: RepoFixture, subPath: string): CodingTaskDto => ({
  task: "Add src/feature.ts.",
  target: { repoPath: repo.root, baseBranch: "main", subPath },
  role: "implementer",
});

const worktreesOf = (repo: RepoFixture): string =>
  git(repo.root, "worktree", "list", "--porcelain");
const featurePath = (subPath: string): string =>
  subPath === "." ? "src/feature.ts" : `${subPath}/src/feature.ts`;

describe.each(TARGETS)("the foundation on $name", ({ subPath, make }) => {
  const repo = make();

  const api = testWith(SoftwareFactoryApplication, { env: foundationEnv(repo, "t-api").env });
  api(
    "controlled-api: the implementer agent edits through the jailed tool, the check runs, the worktree is gone",
    async ({ app, mockModel }) => {
      mockModel(ImplementerAgent).thenReturn(
        callTool(WriteWorkspaceFileTool, {
          path: "src/feature.ts",
          content: "export const feature = 1;\n",
        }),
        replyWith(ExitReportDto, REPORT),
      );
      const run = await app.execute(
        CodingTaskWorkflowStart,
        inputOf(repo, subPath),
        execOptions(subPath),
      );
      expect(run.status).toBe(ExecutionStatus.Finished);
      const output = run.output as {
        changedFiles: string[];
        patch: string;
        checkExitCode: number;
        report: { summary: string };
      };
      expect(output.changedFiles).toEqual([featurePath(subPath)]);
      expect(output.patch).toContain("export const feature = 1;");
      expect(output.checkExitCode).toBe(0);
      expect(output.report.summary).toBe("wrote the feature");
      expect(worktreesOf(repo)).not.toContain("worktrees");
    },
  );

  const cli = testWith(SoftwareFactoryApplication, { env: foundationEnv(repo, "t-cli").env });
  cli(
    "controlled-cli: the same agent over a tools-off CLI model, here scripted",
    async ({ app, mockModel }) => {
      mockModel(ImplementerAgent).thenReturn(
        callTool(WriteWorkspaceFileTool, {
          path: "src/feature.ts",
          content: "export const feature = 2;\n",
        }),
        replyWith(ExitReportDto, REPORT),
      );
      const run = await app.execute(
        CodingTaskWorkflowStart,
        inputOf(repo, subPath),
        execOptions(subPath),
      );
      expect(run.status).toBe(ExecutionStatus.Finished);
      expect((run.output as { patch: string }).patch).toContain("feature = 2");
    },
  );

  const fake = foundationEnv(repo, "t-delegated", [
    { write: "src/feature.ts", content: "export const feature = 3;\n" },
    ...claudeStream(exitReportText("by the CLI")),
  ]);
  const delegated = testWith(SoftwareFactoryApplication, { env: fake.env });
  delegated("delegated-cli: a caged claude session, its digest in the result", async ({ app }) => {
    const run = await app.execute(
      CodingTaskWorkflowStart,
      inputOf(repo, subPath),
      execOptions(subPath),
    );
    expect(run.status).toBe(ExecutionStatus.Finished);
    const output = run.output as {
      changedFiles: string[];
      digest: { terminatedReason: string; cli: string };
      report: { summary: string };
    };
    expect(output.changedFiles).toEqual([featurePath(subPath)]);
    expect(output.digest).toMatchObject({ cli: "claude", terminatedReason: "completed" });
    expect(output.report.summary).toBe("by the CLI");
    expect(existsSync(join(repo.worktreeRoot))).toBe(true);
    expect(readdirSync(repo.worktreeRoot)).toEqual([]);
  });
});
