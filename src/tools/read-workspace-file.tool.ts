import { Tool, type ToolHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { FileContentDto, FilePathDto } from "../dto/tools/workspace-tool.dto.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { WorkspaceReadPort } from "../services/workspace/workspace.ports.js";
import { workspaceOf } from "./execution-workspace.js";

@Tool({
  name: "read-workspace-file-tool",
  description: "Reads one text file of the target directory in the execution's worktree",
  effect: "read-only",
  timeout: seconds(30),
  input: FilePathDto,
  output: FileContentDto,
  deps: [WorkspaceReadPort, GitWorktreeReadPort, FactoryExecutionContext],
})
export class ReadWorkspaceFileTool implements ToolHandler<FilePathDto, FileContentDto> {
  constructor(
    private readonly workspace: WorkspaceReadPort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(input: FilePathDto): Promise<FileContentDto> {
    this.context.signal.throwIfAborted();
    return {
      content: await this.workspace.readFile(workspaceOf(this.context, this.git), input.path),
    };
  }
}
