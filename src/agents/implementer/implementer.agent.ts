import { Agent } from "@agboss/core";
import { CodingTaskDto } from "../../dto/coding-task.dto.js";
import { ExitReportDto } from "../../dto/exit-report.dto.js";
import { AnthropicApiModelProvider } from "../../model-providers/anthropic-api.model-provider.js";
import { EditWorkspaceFileTool } from "../../tools/edit-workspace-file.tool.js";
import { InspectAgbossProjectTool } from "../../tools/inspect-agboss-project.tool.js";
import { ReadWorkspaceFileTool } from "../../tools/read-workspace-file.tool.js";
import { RunProjectTestsTool } from "../../tools/run-project-tests.tool.js";
import { ScaffoldOrSeedAgbossTool } from "../../tools/scaffold-or-seed-agboss.tool.js";
import { SearchWorkspaceFilesTool } from "../../tools/search-workspace-files.tool.js";
import { WriteWorkspaceFileTool } from "../../tools/write-workspace-file.tool.js";

/**
 * A `controlled-api` / `controlled-cli` node: a native agent over the jailed workspace tools. Its
 * model and its provider come from the profile (`src/config/<profile>.config.yaml`); the model
 * written here is the default profile's (`anthropic-api`).
 */
@Agent({
  name: "implementer-agent",
  description:
    "Implements one coding task in the execution's worktree with jailed workspace tools and reports honestly",
  prompt: "./implementer.prompt.md",
  model: "claude-sonnet-5-5",
  modelProvider: AnthropicApiModelProvider,
  input: { task: CodingTaskDto },
  output: ExitReportDto,
  tools: [
    ReadWorkspaceFileTool,
    SearchWorkspaceFilesTool,
    WriteWorkspaceFileTool,
    EditWorkspaceFileTool,
    InspectAgbossProjectTool,
    ScaffoldOrSeedAgbossTool,
    RunProjectTestsTool,
  ],
  maxTokens: 8000,
  executionLimits: { maxModelCalls: 40, maxToolCalls: 120 },
})
export class ImplementerAgent {}
