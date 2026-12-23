import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { NodeAutonomyMode } from "../config/factory-config.js";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { DelegatedSessionOutputDto } from "../dto/coding-task-result.dto.js";
import { CodingTaskDto } from "../dto/coding-task.dto.js";
import { NodeAssignmentDto } from "../dto/node-assignment.dto.js";
import { WorktreeDto } from "../dto/worktree.dto.js";
import { UnsupportedModeError } from "../errors/factory-errors.js";
import { DelegatedCliSessionRunner } from "../services/delegated-cli/delegated-cli-session-runner.js";
import { normalizeSubPath } from "../services/workspace/paths.js";

/** A whole coding session of a vendor CLI, inside the 4-layer cage. */
@Action({
  name: "run-delegated-session-action",
  description:
    "Runs the assigned vendor CLI as a bounded coding session in the worktree, inside the 4-layer cage",
  effect: "at-least-once",
  reason:
    "A repeat runs a new session in the same worktree; the cage reverts every violation and a killed session",
  timeout: minutes(60),
  input: { task: CodingTaskDto, assignment: NodeAssignmentDto, worktree: WorktreeDto },
  output: DelegatedSessionOutputDto,
  deps: [DelegatedCliSessionRunner, FactoryExecutionContext],
})
export class RunDelegatedSessionAction implements ActionHandler<RunDelegatedSessionAction> {
  constructor(
    private readonly runner: DelegatedCliSessionRunner,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(
    input: InputOf<RunDelegatedSessionAction>,
  ): Promise<OutputOf<RunDelegatedSessionAction>> {
    const { assignment } = input;
    if (
      assignment.mode !== NodeAutonomyMode.DelegatedCli ||
      assignment.delegatedCli === undefined
    ) {
      throw new UnsupportedModeError(`role ${assignment.role} is not a delegated-cli node`);
    }
    const result = await this.runner.run({
      cli: assignment.delegatedCli,
      model: assignment.model,
      isolation: assignment.isolation,
      task: input.task.task,
      worktreePath: input.worktree.worktreePath,
      gitDir: input.worktree.gitDir,
      metadataDigest: input.worktree.metadataDigest,
      policy: {
        subPath: normalizeSubPath(input.task.target.subPath),
        allowedPaths: this.context.allowedPaths,
        allowCiWorkflowEdits: this.context.allowCiWorkflowEdits,
      },
      limits: {
        maxUsd: assignment.maxUsd,
        maxTokens: assignment.maxTokens,
        stallSeconds: assignment.stallSeconds,
        timeoutSeconds: assignment.timeoutSeconds,
      },
      signal: this.context.signal,
    });
    return {
      report: result.report,
      digest: result.digest,
      postCheckExitCode: result.postCheck.exitCode,
    };
  }
}
