import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { assignmentOf } from "../config/assignment.js";
import { CodingTaskDto } from "../dto/coding-task.dto.js";
import { NodeAssignmentDto } from "../dto/node-assignment.dto.js";
import { FactoryProfileService } from "../services/profile/factory-profile.service.js";

/** Reads the role's entry of the profile once, so the history says how the node ran. */
@Action({
  name: "resolve-node-assignment-action",
  description:
    "Resolves how the task's role runs: its mode, model and ceilings from the factory profile",
  effect: "read-only",
  timeout: seconds(30),
  input: { task: CodingTaskDto },
  output: NodeAssignmentDto,
  deps: [FactoryProfileService],
})
export class ResolveNodeAssignmentAction implements ActionHandler<ResolveNodeAssignmentAction> {
  constructor(private readonly profiles: FactoryProfileService) {}

  async execute(
    input: InputOf<ResolveNodeAssignmentAction>,
  ): Promise<OutputOf<ResolveNodeAssignmentAction>> {
    return assignmentOf(await this.profiles.current(), input.task.role);
  }
}
