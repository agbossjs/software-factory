import { Action, Idempotency, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../../contexts/factory-execution.context.js";
import { CodingTaskDto } from "../../dto/coding-task.dto.js";
import { WorktreeDto } from "../../dto/worktree.dto.js";
import { InvalidTargetError } from "../../errors/factory-errors.js";
import { GitWorktreeWritePort } from "../../services/git/git-worktree.ports.js";
import { normalizeSubPath } from "../../services/workspace/paths.js";
import { WorkspaceReadPort } from "../../services/workspace/workspace.ports.js";
import { RemoveWorktreeAction } from "./remove-worktree.action.js";

/**
 * `<worktreeRoot>/<root execution id>` off `origin/<baseBranch>` (else the local branch). A target
 * that leaves the repository (`..`, a symlink) is refused before a node runs; the undo removes
 * the worktree, so a refusal leaves nothing behind.
 */
@Action({
  name: "create-worktree-action",
  description:
    "Creates the execution's isolated git worktree and checks the target directory in it",
  effect: "idempotent",
  timeout: seconds(120),
  input: { task: CodingTaskDto },
  output: WorktreeDto,
  compensateWith: RemoveWorktreeAction,
  deps: [GitWorktreeWritePort, WorkspaceReadPort, FactoryExecutionContext, Idempotency],
})
export class CreateWorktreeAction implements ActionHandler<CreateWorktreeAction> {
  constructor(
    private readonly git: GitWorktreeWritePort,
    private readonly workspace: WorkspaceReadPort,
    private readonly context: FactoryExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<CreateWorktreeAction>): Promise<OutputOf<CreateWorktreeAction>> {
    const { target } = input.task;
    const subPath = normalizeSubPath(target.subPath);
    if (this.context.subPath !== subPath) {
      throw new InvalidTargetError(
        `the execution context says "${this.context.subPath}", the task says "${subPath}"`,
      );
    }
    const handle = await this.idempotency.fenced("create-worktree", () =>
      this.git.addWorktree({
        repoPath: target.repoPath,
        baseBranch: target.baseBranch,
        executionId: this.context.root.executionId,
      }),
    );
    await this.workspace.checkTarget(handle.worktreePath, subPath);
    return handle;
  }
}
