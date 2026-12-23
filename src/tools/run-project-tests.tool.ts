import { Tool, type ToolHandler } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { ProjectTestsDto, TestRunDto } from "../dto/tools/agboss-tool.dto.js";
import { GitWorktreeReadPort } from "../services/git/git-worktree.ports.js";
import { HeavySlotService } from "../services/heavy-slot/heavy-slot.service.js";
import { ProjectTestPort } from "../services/project-tests/project-tests.port.js";
import { projectDirOf } from "./agboss-tool-support.js";

@Tool({
  name: "run-project-tests-tool",
  description:
    "Runs the target project's npm test in the execution's worktree, under a heavy-check slot",
  effect: "at-least-once",
  reason:
    "A test run repeats safely; it takes a heavy-check slot that expires on its own and writes only inside the isolated worktree",
  timeout: minutes(20),
  input: ProjectTestsDto,
  output: TestRunDto,
  deps: [ProjectTestPort, HeavySlotService, GitWorktreeReadPort, FactoryExecutionContext],
})
export class RunProjectTestsTool implements ToolHandler<ProjectTestsDto, TestRunDto> {
  constructor(
    private readonly tests: ProjectTestPort,
    private readonly slots: HeavySlotService,
    private readonly git: GitWorktreeReadPort,
    private readonly context: FactoryExecutionContext,
  ) {}

  async execute(): Promise<TestRunDto> {
    const { signal } = this.context;
    const dir = projectDirOf(this.context, this.git);
    return this.slots.withSlot(signal, () => this.tests.run(dir, signal));
  }
}
