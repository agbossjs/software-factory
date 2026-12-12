import { Idempotency, Tool, type ToolHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { WriteDoneDto, WriteFileDto } from "../dto/tools/workspace-tool.dto.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { WorkspaceWritePort } from "../services/workspace/workspace.ports.js";
import { workspaceOf } from "./execution-workspace.js";

/** Writes a whole file; the boundary policy (protected files, `allowedPaths`) is enforced by the port. */
@Tool({
  name: "write-workspace-file-tool",
  description: "Writes one whole file of the target directory in the execution's worktree",
  effect: "idempotent",
  timeout: seconds(30),
  input: WriteFileDto,
  output: WriteDoneDto,
  deps: [WorkspaceWritePort, GitWorktreeReadPort, FactoryExecutionContext, Idempotency],
})
export class WriteWorkspaceFileTool implements ToolHandler<WriteFileDto, WriteDoneDto> {
  constructor(
    private readonly workspace: WorkspaceWritePort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: WriteFileDto): Promise<WriteDoneDto> {
    this.context.signal.throwIfAborted();
    const ref = workspaceOf(this.context, this.git);
    await this.idempotency.fenced("write-workspace-file", () =>
      this.workspace.writeFile(ref, input.path, input.content),
    );
    return { path: input.path };
  }
}
