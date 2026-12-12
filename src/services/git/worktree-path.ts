import { resolve, sep } from "node:path";
import { InvalidTargetError } from "../../errors/factory-errors.js";

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** `<worktreeRoot>/<executionId>`: an id that could leave the root is refused. */
export function worktreePathOf(worktreeRoot: string, executionId: string): string {
  if (!EXECUTION_ID.test(executionId) || executionId.includes("..")) {
    throw new InvalidTargetError(`"${executionId}" is not a usable execution id`);
  }
  const root = resolve(worktreeRoot);
  const path = resolve(root, executionId);
  if (!path.startsWith(root + sep)) throw new InvalidTargetError("worktree path leaves the root");
  return path;
}

/** The branch a worktree of an execution lives on. */
export const branchOf = (executionId: string): string => `factory/${executionId}`;
