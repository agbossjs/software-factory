import { join } from "node:path";
import type { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import type { AgbossOutputDto } from "../dto/tools/agboss-tool.dto.js";
import { ForbiddenCliCommandError } from "../errors/factory-errors.js";
import type { AgbossRun, ProjectDir } from "../services/agboss-cli/agboss-cli.ports.js";
import type { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { worktreeOf } from "./execution-workspace.js";

const OUTPUT_CHARS = 20_000;

/** The directory an `agboss` command runs in: the target inside the execution's worktree. */
export const projectDirOf = (
  context: FactoryExecutionContext,
  git: GitWorktreeReadPort,
): ProjectDir => {
  const worktreePath = worktreeOf(context, git);
  return { worktreePath, cwd: join(worktreePath, context.subPath) };
};

/** A model's argument that could name a path outside the target or hide a flag value is refused. */
function assertSafeArg(arg: string): void {
  const escapes =
    arg.startsWith("/") ||
    /(^|[=/\\])\.\.([/\\]|$)/u.test(arg) ||
    /=\//u.test(arg) ||
    arg.includes("\0");
  if (escapes) throw new ForbiddenCliCommandError(`argument "${arg}" leaves the target directory`);
}

/** The words of a command, then its arguments: both checked, the command list does the rest. */
export function argvOf(command: string, args: readonly string[]): readonly string[] {
  args.forEach(assertSafeArg);
  return [...command.split(" "), ...args];
}

export const outputOf = (run: AgbossRun): AgbossOutputDto => ({
  exitCode: run.exitCode,
  output: `${run.stdout}${run.stderr === "" ? "" : `\n${run.stderr}`}`.slice(0, OUTPUT_CHARS),
});
