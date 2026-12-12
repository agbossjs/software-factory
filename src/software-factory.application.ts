import { Application } from "@agboss/core";
import { FactoryApplicationDailyBudget } from "./budgets/factory-application-daily.budget.js";
import { FactoryExecutionBudget } from "./budgets/factory-execution.budget.js";
import { FactoryExecutionContext } from "./contexts/factory-execution.context.js";
import { AnthropicApiModelProvider } from "./model-providers/anthropic-api.model-provider.js";
import { GeminiApiModelProvider } from "./model-providers/gemini-api.model-provider.js";
import { ClaudeCliModelProvider } from "./model-providers/cli/claude-cli.provider.js";
import { CodexCliModelProvider } from "./model-providers/cli/codex-cli.provider.js";
import { OpenRouterApiModelProvider } from "./model-providers/openrouter-api.model-provider.js";
import { FileHeavySlotStore } from "./services/heavy-slot/file-heavy-slot.store.js";
import { HeavySlotService } from "./services/heavy-slot/heavy-slot.service.js";
import { FactoryProfileService } from "./services/profile/factory-profile.service.js";
import { FactoryStartupService } from "./services/profile/factory-startup.service.js";
import { FactoryDatabaseStorage } from "./storages/factory.database-storage.js";
import { CodingTaskWorkflow } from "./workflows/foundation/coding-task.workflow.js";

/**
 * The Software Factory: builds and maintains AGBoss applications. This is the Wave 1 foundation:
 * the coding-task workflow over the shared services, tools, the worktree saga and the 4-layer
 * CLI cage. The Day-0 and Day-2 workflows join `workflows` from `src/workflows/day0` and `day2`.
 */
@Application({
  name: "software-factory-application",
  version: "0.1.3",
  executionContext: FactoryExecutionContext,
  workflows: [CodingTaskWorkflow],
  storage: FactoryDatabaseStorage,
  modelProvider: AnthropicApiModelProvider,
  providers: [
    AnthropicApiModelProvider,
    GeminiApiModelProvider,
    OpenRouterApiModelProvider,
    ClaudeCliModelProvider,
    CodexCliModelProvider,
    FileHeavySlotStore, // `@agboss/core` 0.1.2 lets no service inject RateLimitRepository: a core gap, see the README
    HeavySlotService,
    FactoryProfileService,
    FactoryStartupService,
  ],
  budgets: [FactoryApplicationDailyBudget, FactoryExecutionBudget],
  defaults: { models: { maxTokens: 8000 } },
})
export class SoftwareFactoryApplication {}
