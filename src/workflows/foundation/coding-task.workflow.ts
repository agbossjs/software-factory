import { Workflow, onAction, onStart, toAction, toAgent, Ttl } from "@agboss/core";
import { days, seconds } from "@agboss/core/units";
import { CollectResultAction } from "../../actions/collect-result.action.js";
import { ResolveNodeAssignmentAction } from "../../actions/resolve-node-assignment.action.js";
import { RunDelegatedSessionAction } from "../../actions/run-delegated-session.action.js";
import { CreateWorktreeAction } from "../../actions/worktree/create-worktree.action.js";
import { ImplementerAgent } from "../../agents/implementer/implementer.agent.js";
import { NodeModeRouter } from "../../routers/node-mode/node-mode.router.js";
import { AgbossCliService } from "../../services/agboss-cli/agboss-cli.service.js";
import { GitWorktreeService } from "../../services/git/git-worktree.service.js";
import { DelegatedCliSessionRunner } from "../../services/delegated-cli/delegated-cli-session-runner.js";
import { ProjectTestRunnerService } from "../../services/project-tests/project-test-runner.service.js";
import { WorkspaceService } from "../../services/workspace/workspace.service.js";
import { EditWorkspaceFileTool } from "../../tools/edit-workspace-file.tool.js";
import { InspectAgbossProjectTool } from "../../tools/inspect-agboss-project.tool.js";
import { ReadWorkspaceFileTool } from "../../tools/read-workspace-file.tool.js";
import { RunProjectTestsTool } from "../../tools/run-project-tests.tool.js";
import { ScaffoldOrSeedAgbossTool } from "../../tools/scaffold-or-seed-agboss.tool.js";
import { SearchWorkspaceFilesTool } from "../../tools/search-workspace-files.tool.js";
import { WriteWorkspaceFileTool } from "../../tools/write-workspace-file.tool.js";
import { CodingTaskWorkflowFinish } from "./coding-task.workflow-finish.js";
import { CodingTaskWorkflowStart } from "./coding-task.workflow-start.js";

/**
 * The foundation's one workflow, and the proof that its parts fit: a worktree, the role's mode
 * resolved from the profile, a controlled agent or a caged CLI session, the collected result,
 * and the worktree removed once the result is collected. A failure or a cancel before the end removes the worktree through the
 * undo of `CreateWorktreeAction`. The Day-0 and Day-2 workflows build on the same parts.
 */
@Workflow({
  name: "coding-task-workflow",
  version: "0.1.3",
  historyTtl: Ttl.Forever,
  // a finished run's working state (checkpoints): a week to look into a failure; the history stays
  runTtl: days(7),
  defaults: { actions: { timeout: seconds(120) } },
  flow: [
    onStart(CodingTaskWorkflowStart)
      .toAction(CreateWorktreeAction)
      .toAction(ResolveNodeAssignmentAction)
      .toRouter(NodeModeRouter)
      .onRoute(toAgent(ImplementerAgent)
.toAction(CollectResultAction))
      .onRoute(toAction(RunDelegatedSessionAction)
.toAction(CollectResultAction)),
    onAction(CollectResultAction)
.toFinish(CodingTaskWorkflowFinish),
  ],
  providers: [
    GitWorktreeService,
    WorkspaceService,
    AgbossCliService,
    ProjectTestRunnerService,
    DelegatedCliSessionRunner,
    ReadWorkspaceFileTool,
    SearchWorkspaceFilesTool,
    WriteWorkspaceFileTool,
    EditWorkspaceFileTool,
    InspectAgbossProjectTool,
    ScaffoldOrSeedAgbossTool,
    RunProjectTestsTool,
  ],
})
export class CodingTaskWorkflow {}
