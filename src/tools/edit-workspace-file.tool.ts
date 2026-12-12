import { Idempotency, Tool, type ToolHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { EditFileDto, WriteDoneDto } from "../dto/tools/workspace-tool.dto.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { WorkspaceWritePort } from "../services/workspace/workspace.ports.js";
import { workspaceOf } from "./execution-workspace.js";

/** Replaces one occurrence of a text in a file; a repeat after it applied finds no old text and the port says so. */
@Tool({
  name: "edit-workspace-file-tool",
  description:
    "Replaces a text that occurs once in a file of the target directory in the execution's worktree",
  effect: "idempotent",
  timeout: seconds(30),
  input: EditFileDto,
  output: WriteDoneDto,
  deps: [WorkspaceWritePort, GitWorktreeReadPort, FactoryExecutionContext, Idempotency],
})
export class EditWorkspaceFileTool implements ToolHandler<EditFileDto, WriteDoneDto> {
  constructor(
    private readonly workspace: WorkspaceWritePort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: EditFileDto): Promise<WriteDoneDto> {
    this.context.signal.throwIfAborted();
    const ref = workspaceOf(this.context, this.git);
    await this.idempotency.fenced("edit-workspace-file", () =>
      this.workspace.editFile(ref, input.path, input.oldText, input.newText),
    );
    return { path: input.path };
  }
}
