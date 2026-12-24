import { Action, Idempotency, type ActionHandler, type InputOf } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { FactoryExecutionContext } from "../../contexts/factory-execution.context.js";
import { CodingTaskDto } from "../../dto/coding-task.dto.js";
import { GitWorktreeWritePort } from "../../services/git/git-worktree.ports.js";

/**
 * Removes the execution's worktree and its branch: the undo of `CreateWorktreeAction` (on a
 * failure, a cancel, an unfinished run) and the clean-up step of a finished one. Safe to run again.
 */
@Action({
  name: "remove-worktree-action",
  description: "Removes the execution's git worktree, its branch and its stale refs",
  effect: "idempotent",
  // longer than what it waits on: the sandboxed removal (up to 5 minutes per command)
  timeout: minutes(20),
  input: { task: CodingTaskDto },
  deps: [GitWorktreeWritePort, FactoryExecutionContext, Idempotency],
})
export class RemoveWorktreeAction implements ActionHandler<RemoveWorktreeAction> {
  constructor(
    private readonly git: GitWorktreeWritePort,
    private readonly context: FactoryExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<RemoveWorktreeAction>): Promise<void> {
    await this.idempotency.fenced("remove-worktree", () =>
      this.git.removeWorktree({
        repoPath: input.task.target.repoPath,
        executionId: this.context.root.executionId,
      }),
    );
  }
}
