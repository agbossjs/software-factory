import type { BoundaryPolicy } from "../services/workspace/boundary-policy.js";
import type { WorkspaceRef } from "../services/workspace/workspace.ports.js";
import type { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import type { FactoryExecutionContext } from "../contexts/factory-execution.context.js";

/** The boundary policy the execution was started with. */
export const policyOf = (context: FactoryExecutionContext): BoundaryPolicy => ({
  subPath: context.subPath,
  allowedPaths: context.allowedPaths,
  allowCiWorkflowEdits: context.allowCiWorkflowEdits,
});

/** The execution's worktree is keyed by the root execution, so a child workflow shares it. */
export const worktreeOf = (context: FactoryExecutionContext, git: GitWorktreeReadPort): string =>
  git.worktreePathOf(context.root.executionId);

/** Where a tool works: the worktree and the jail of its execution. */
export function workspaceOf(
  context: FactoryExecutionContext,
  git: GitWorktreeReadPort,
): WorkspaceRef {
  return { worktreePath: worktreeOf(context, git), policy: policyOf(context) };
}
