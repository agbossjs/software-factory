import { Tool, type ToolHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { SearchQueryDto, SearchResultsDto } from "../dto/tools/workspace-tool.dto.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { WorkspaceReadPort } from "../services/workspace/workspace.ports.js";
import { workspaceOf } from "./execution-workspace.js";

@Tool({
  name: "search-workspace-files-tool",
  description:
    "Finds the lines of the target directory's files that contain a text; to read a file whose path you know, use read-workspace-file-tool instead",
  effect: "read-only",
  timeout: seconds(60),
  input: SearchQueryDto,
  output: SearchResultsDto,
  deps: [WorkspaceReadPort, GitWorktreeReadPort, FactoryExecutionContext],
})
export class SearchWorkspaceFilesTool implements ToolHandler<SearchQueryDto, SearchResultsDto> {
  constructor(
    private readonly workspace: WorkspaceReadPort,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(input: SearchQueryDto): Promise<SearchResultsDto> {
    this.context.signal.throwIfAborted();
    const hits = await this.workspace.search(
      workspaceOf(this.context, this.git),
      input.query,
      input.glob,
    );
    return { hits: hits.map((hit) => ({ ...hit })) };
  }
}
