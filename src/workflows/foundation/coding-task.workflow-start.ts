import { WorkflowStart } from "@agboss/core";
import { CodingTaskDto } from "../../dto/coding-task.dto.js";

@WorkflowStart({
  name: "coding-task-workflow-start",
  description: "A coding task for one role of the factory",
  input: CodingTaskDto,
})
export class CodingTaskWorkflowStart {}
