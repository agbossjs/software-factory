import { WorkflowFinish } from "@agboss/core";
import { CodingTaskResultDto } from "../../dto/coding-task-result.dto.js";

@WorkflowFinish({
  name: "coding-task-workflow-finish",
  description: "The task's changes, report and project check",
  output: CodingTaskResultDto,
})
export class CodingTaskWorkflowFinish {}
