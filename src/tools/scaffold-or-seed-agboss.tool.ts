import { Tool, type ToolHandler } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { AgbossOutputDto, ScaffoldProjectDto } from "../dto/tools/agboss-tool.dto.js";
import { AgbossCliWritePort } from "../services/agboss-cli/agboss-cli.ports.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { projectDirOf, argvOf, outputOf } from "./agboss-tool-support.js";

/** Never `eval approve`, `eval deprecate`, `signers` or a holdout: the command list refuses them in the port. */
@Tool({
  name: "scaffold-or-seed-agboss-tool",
  description:
    "Runs agboss create --yes, generate, eval seed, eval seed-judge or eval migrate-cases in the target worktree",
  effect: "at-least-once",
  reason: "Runs scaffold/seed CLI in isolated git worktree",
  timeout: minutes(10),
  input: ScaffoldProjectDto,
  output: AgbossOutputDto,
  deps: [AgbossCliWritePort, GitWorktreeReadPort, FactoryExecutionContext],
})
export class ScaffoldOrSeedAgbossTool implements ToolHandler<ScaffoldProjectDto, AgbossOutputDto> {
  constructor(
    private readonly cli: AgbossCliWritePort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(input: ScaffoldProjectDto): Promise<AgbossOutputDto> {
    this.context.signal.throwIfAborted();
    const argv = argvOf(input.command, input.args ?? []);
    return outputOf(
      await this.cli.write(
        projectDirOf(this.context, this.git),
        input.command === "create" ? [...argv, "--yes"] : argv,
      ),
    );
  }
}
