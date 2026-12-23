import { Tool, type ToolHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { AgbossOutputDto, InspectProjectDto } from "../dto/tools/agboss-tool.dto.js";
import { AgbossCliReadPort } from "../services/agboss-cli/agboss-cli.ports.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { projectDirOf, argvOf, outputOf } from "./agboss-tool-support.js";

@Tool({
  name: "inspect-agboss-project-tool",
  description:
    "Runs a read-only agboss command (check, describe, explain, gate check, eval surfaces …) in the target",
  effect: "read-only",
  timeout: seconds(300),
  input: InspectProjectDto,
  output: AgbossOutputDto,
  deps: [AgbossCliReadPort, GitWorktreeReadPort, FactoryExecutionContext],
})
export class InspectAgbossProjectTool implements ToolHandler<InspectProjectDto, AgbossOutputDto> {
  constructor(
    private readonly cli: AgbossCliReadPort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(input: InspectProjectDto): Promise<AgbossOutputDto> {
    this.context.signal.throwIfAborted();
    return outputOf(
      await this.cli.read(
        projectDirOf(this.context, this.git),
        argvOf(input.command, input.args ?? []),
      ),
    );
  }
}
