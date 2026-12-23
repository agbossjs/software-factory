# 10 — Testing, VCR and evals

Read this before writing any test. Tests never call a real model or the network: the whole
application runs under `testWith(App)` with scripted models, and one component runs alone under its
unit runner. Real-model checks are recorded cassettes (VCR) and evals.

| You test…                                                                                                     | Use                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| a path through the application                                                                                | `testWith(App)` → `app.execute(Start, input)`, `mockModel(X).thenReturn(…)`, matchers                                             |
| a race between parallel branches                                                                              | `testWith(App, { concurrency: TestConcurrency.inOrder([step(A), step(B)]) })`                                                     |
| time: timeouts, retries, retention, leases                                                                    | the `clock` fixture: `await clock.advance(seconds(31))`                                                                           |
| a restart, a second instance                                                                                  | `recoverApp()`, `testWith(App, { instances: 2 })` → `apps`                                                                        |
| one tool, action, router, arbiter, knowledge base, judge, guardrail, PII policy, tool interceptor, compaction | its unit runner: `testUnit`                                                                                                       |
| one `@Agent`, no workflow: its prompt, tools, guardrails, PII, memory and judges                              | `testAgent(Agent)` → `agent(input)`, `agent.run`, `agent.stream`, `agent.renderPrompt`                                            |
| real model answers, replayed in CI                                                                            | `testWith(App, { vcr: { cassetteName } })`                                                                                        |
| what a live-model run must do, case by case                                                                   | `@EvalSuite` (`@agboss/core/eval`): cases, case `tools`, `judges`, `EvalCascade`; `npx agboss eval run --suite <name> --runs <k>` |
| quality over real traffic                                                                                     | `npx agboss eval mine-traces`, `npx agboss eval run`                                                                              |

`vitest.config.ts` wraps its `test` options in `agbossVitest()` from `@agboss/core/testing/vitest`: AGBoss loaded
through vite, in the test's module graph (so `testWith(App)` loads the application next to its workflows, with
their decorators), and the matchers registered. A project made by
`npx agboss create` has three Vitest projects by file name, in `tests/` mirroring `src/`: `tests/**/*.test.ts`
(unit: scripts and fakes), `*.integration.test.ts` (recorded answers, real MCP servers) and
`*.suite.test.ts` (real models, budget-capped); `npm test` runs the first two.

## The application under test

A candidate screening: two agents score in parallel, a code arbiter checks each answer, a verdict
agent decides (judged, guarded, with a knowledge base in context), a code router saves a hire.

The data, one DTO per file:

```ts file=src/screening/dto/candidate.dto.ts
import { Text } from "@agboss/core/dto";

export class CandidateDto {
  @Text({ prompt: "the candidate's name" })
  name!: string;

  @Text({ prompt: "the candidate's CV" })
  cv!: string;
}
```

```ts file=src/screening/dto/skills-report.dto.ts
import { Integer, Text } from "@agboss/core/dto";

export class SkillsReportDto {
  @Integer({ prompt: "technical skills, 1 to 10", min: 1, max: 10 })
  score!: number;

  @Text({ prompt: "what the score rests on" })
  notes!: string;
}
```

```ts file=src/screening/dto/culture-report.dto.ts
import { Integer, Text } from "@agboss/core/dto";

export class CultureReportDto {
  @Integer({ prompt: "team fit, 1 to 10", min: 1, max: 10 })
  score!: number;

  @Text({ prompt: "what the score rests on" })
  notes!: string;
}
```

```ts file=src/screening/dto/verdict.dto.ts
import { Enum, Text } from "@agboss/core/dto";

export class VerdictDto {
  @Enum(["hire", "reject"], { prompt: "the decision" })
  decision!: "hire" | "reject";

  @Text({ prompt: "why, in one sentence" })
  reason!: string;
}
```

```ts file=src/screening/dto/hire-saved.dto.ts
import { Text } from "@agboss/core/dto";

export class HireSavedDto {
  @Text({ prompt: "the hire's id" })
  hireId!: string;
}
```

```ts file=src/screening/dto/archive-query.dto.ts
import { Text } from "@agboss/core/dto";

export class ArchiveQueryDto {
  @Text({ prompt: "the candidate's name" })
  name!: string;
}
```

```ts file=src/screening/dto/archive-entry.dto.ts
import { Integer } from "@agboss/core/dto";

export class ArchiveEntryDto {
  @Integer({ prompt: "earlier applications", min: 0 })
  applications!: number;
}
```

The services, the tool and the knowledge base:

```ts file=src/screening/services/candidate-archive.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class CandidateArchiveService {
  applicationsOf(name: string): Promise<number> {
    return Promise.resolve(name.length % 3);
  }
}
```

```ts file=src/screening/services/hiring-store.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class HiringStoreService {
  save(name: string, idempotencyKey: string): Promise<string> {
    return Promise.resolve(`hire-${name}-${idempotencyKey}`);
  }
}
```

```ts file=src/screening/tools/candidate-archive.tool.ts
import { Tool } from "@agboss/core";
import { ArchiveEntryDto } from "../dto/archive-entry.dto.js";
import { ArchiveQueryDto } from "../dto/archive-query.dto.js";
import { CandidateArchiveService } from "../services/candidate-archive.service.js";

@Tool({
  name: "candidate-archive-tool",
  description: "How often the candidate applied before",
  effect: "read-only",
  input: ArchiveQueryDto,
  output: ArchiveEntryDto,
  deps: [CandidateArchiveService],
})
export class CandidateArchiveTool {
  constructor(private readonly candidateArchiveService: CandidateArchiveService) {}

  async execute({ name }: ArchiveQueryDto): Promise<ArchiveEntryDto> {
    return { applications: await this.candidateArchiveService.applicationsOf(name) };
  }
}
```

```ts file=src/screening/rag/hiring-policy.rag.ts
import { Rag, RagScope, RagSource, type RagRetrieval } from "@agboss/core/rag";

// one policy every tenant reads: declared Shared, so the source is told no scope
@Rag({
  name: "hiring-policy-rag",
  description: "The hiring policy",
  scope: RagScope.Shared,
  topK: 2,
})
export class HiringPolicyRag extends RagSource {
  protected override retrieve(query: string, options: { readonly topK: number }): RagRetrieval {
    const results = [{ text: `Hire at 7 or more (${query.slice(0, 20)}).`, source: "policy.md#bar" }];
    return { results: results.slice(0, options.topK) };
  }
}
```

The judges, the guardrail and the PII policy:

A decision model (Jev) is served by a decisions provider — a component naming one says so with `modelProvider`:

```ts file=src/model-providers/decisions.model-provider.ts
import { secret } from "@agboss/core";
import { DecisionsDriver, ModelCost, ModelProvider } from "@agboss/core/models";
import { seconds } from "@agboss/core/units";

@ModelProvider({
  name: "decisions-model-provider",
  description: "Jev and the other decision models, on OpenRouter's Decisions API",
  driver: DecisionsDriver({ baseUrl: "https://openrouter.ai/api/v1", apiKey: secret("OPENROUTER_API_KEY") }),
  timeout: seconds(30),
  cost: ModelCost.fromResponse(),
})
export class DecisionsModelProvider {}
```

```ts file=src/screening/judges/reasoned-verdict/reasoned-verdict.judge.ts
import { DecisionsModelProvider } from "../../../model-providers/decisions.model-provider.js";
import { Decision, Judge, JudgeDecisionModel, JudgeVerdict, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { VerdictDto } from "../../dto/verdict.dto.js";

@Judge({
  maxModelCalls: 4,
  name: "reasoned-verdict-judge",
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider,
  output: VerdictDto,
  deps: [JudgeDecisionModel],
})
export class ReasonedVerdictJudge implements JudgeHandler<VerdictDto> {
  constructor(private readonly judgeModel: JudgeDecisionModel) {}

  async judge({ output }: JudgeInput<VerdictDto>): Promise<JudgeVerdict> {
    const answers = await this.judgeModel.decide({
      state: { decision: output.decision, reason: output.reason },
      questions: { reasoned: Decision.boolean("Does the reason support the decision?") },
    });
    return answers.reasoned.probability >= 0.5
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("give a reason that supports the decision");
  }
}
```

```ts file=src/screening/judges/short-reason/short-reason.judge.ts
// a code judge (#396): no model, no cost — its judge(input) decides; runs before the model judge
import { DecidedBy, Judge, JudgeVerdict, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { VerdictDto } from "../../dto/verdict.dto.js";

@Judge({ name: "short-reason-judge", output: VerdictDto })
export class ShortReasonJudge implements JudgeHandler<VerdictDto> {
  judge({ output }: JudgeInput<VerdictDto>): Promise<JudgeVerdict> {
    const words: number = output.reason.split(" ").length;
    return Promise.resolve(
      output.reason.trim() !== "" && words <= 30
        ? JudgeVerdict.passed({ metrics: { words } })
        : JudgeVerdict.failed("give the reason in one sentence, at most 30 words"),
    );
  }
}
```

```ts file=src/screening/judges/hire-saved/hire-saved.judge.ts
// an eval judge judges a finish's output: the saved hire
import { DecidedBy, Judge, JudgeVerdict, type JudgeHandler, type JudgeInput } from "@agboss/core";
import { HireSavedDto } from "../../dto/hire-saved.dto.js";

@Judge({ name: "hire-saved-judge", output: HireSavedDto })
export class HireSavedJudge implements JudgeHandler<HireSavedDto> {
  judge({ output }: JudgeInput<HireSavedDto>): Promise<JudgeVerdict> {
    return Promise.resolve(
      output.hireId.startsWith("hire-")
        ? JudgeVerdict.passed()
        : JudgeVerdict.failed(`not a hire id: ${output.hireId}`),
    );
  }
}
```

```ts file=src/screening/guardrails/bias/bias.guardrail.ts
import { DecisionsModelProvider } from "../../../model-providers/decisions.model-provider.js";
import { OutputGuardrail, inline } from "@agboss/core";

@OutputGuardrail({
  name: "bias-guardrail",
  description: "Blocks verdicts that rest on protected traits",
  prompt: inline("Does the verdict rest on age, gender, origin or religion?"),
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider,
  threshold: 0.7,
  refusal: "The verdict was withheld for review.",
})
export class BiasGuardrail {}
```

```ts file=src/screening/pii-policies/contact.pii-policy.ts
import { PiiKind, PiiPolicy } from "@agboss/core";

@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides candidates' emails",
  rules: [PiiKind.Email.tokenize()],
})
export class ContactPiiPolicy {}
```

The action and the code router that saves a hire:

```ts file=src/screening/actions/save-hire.action.ts
import { Action, ExecutionContext, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { HireSavedDto } from "../dto/hire-saved.dto.js";
import { VerdictDto } from "../dto/verdict.dto.js";
import { HiringStoreService } from "../services/hiring-store.service.js";
import { seconds } from "@agboss/core/units";

@Action({
  timeout: seconds(30),
  name: "save-hire-action",
  description: "Saves the hire",
  effect: "at-least-once", reason: "the hire is saved under the step's idempotency key, so a repeat overwrites the same row",
  input: { verdict: VerdictDto },
  output: HireSavedDto,
  deps: [ExecutionContext, HiringStoreService],
})
export class SaveHireAction implements ActionHandler<SaveHireAction> {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly hiringStoreService: HiringStoreService,
  ) {}

  async execute(input: InputOf<SaveHireAction>): Promise<OutputOf<SaveHireAction>> {
    const key: string = this.executionContext.step.idempotencyKey;
    return { hireId: await this.hiringStoreService.save(input.verdict.reason, key) };
  }
}
```

```ts file=src/screening/routers/hire/hire.router.ts
import { DecidedBy, Router, type InputOf, type Route, type RouterHandler } from "@agboss/core";
import { SaveHireAction } from "../../actions/save-hire.action.js";
import { VerdictDto } from "../../dto/verdict.dto.js";
import { RejectedWorkflowFinish } from "../../workflows/screening/rejected.workflow-finish.js";

@Router({
  name: "hire-router",
  description: "Saves a hire, ends on a rejection",
  decidedBy: DecidedBy.Code,
  input: { verdict: VerdictDto },
  routes: [SaveHireAction, RejectedWorkflowFinish],
})
export class HireRouter implements RouterHandler<HireRouter> {
  route(input: InputOf<HireRouter>): Route<HireRouter> {
    return input.verdict.decision === "hire" ? SaveHireAction : RejectedWorkflowFinish;
  }
}
```

The agents:

```ts file=src/screening/agents/skills/skills.agent.ts
import { Agent, inline } from "@agboss/core";
import { CandidateDto } from "../../dto/candidate.dto.js";
import { SkillsReportDto } from "../../dto/skills-report.dto.js";
import { CandidateArchiveTool } from "../../tools/candidate-archive.tool.js";

@Agent({
  name: "skills-agent",
  description: "Scores technical skills",
  prompt: inline("Score the candidate's technical skills."),
  model: "moonshotai/kimi-k2.6",
  input: { candidate: CandidateDto },
  output: SkillsReportDto,
  tools: [CandidateArchiveTool],
})
export class SkillsAgent {}
```

```ts file=src/screening/agents/culture/culture.agent.ts
import { Agent, inline } from "@agboss/core";
import { CandidateDto } from "../../dto/candidate.dto.js";
import { CultureReportDto } from "../../dto/culture-report.dto.js";

@Agent({
  name: "culture-agent",
  description: "Scores team fit",
  prompt: inline("Score the candidate's team fit."),
  model: "moonshotai/kimi-k2.6",
  input: { candidate: CandidateDto },
  output: CultureReportDto,
})
export class CultureAgent {}
```

```ts file=src/screening/agents/verdict/verdict.agent.ts
import { Agent, inline } from "@agboss/core";
import { CultureReportDto } from "../../dto/culture-report.dto.js";
import { SkillsReportDto } from "../../dto/skills-report.dto.js";
import { VerdictDto } from "../../dto/verdict.dto.js";
import { BiasGuardrail } from "../../guardrails/bias/bias.guardrail.js";
import { ReasonedVerdictJudge } from "../../judges/reasoned-verdict/reasoned-verdict.judge.js";
import { ShortReasonJudge } from "../../judges/short-reason/short-reason.judge.js";
import { HiringPolicyRag } from "../../rag/hiring-policy.rag.js";

@Agent({
  name: "verdict-agent",
  description: "Decides from both reports and the policy",
  prompt: inline("Decide hire or reject from the reports, following the policy."),
  model: "moonshotai/kimi-k2.6",
  input: { skills: SkillsReportDto, culture: CultureReportDto },
  output: VerdictDto,
  rag: [HiringPolicyRag],
  judges: [ShortReasonJudge, ReasonedVerdictJudge], // every judge runs; the code one costs nothing
  executionLimits: { maxRetries: 1 },
  guardrails: [BiasGuardrail],
})
export class VerdictAgent {}
```

```ts file=src/screening/arbiters/has-notes/has-notes.arbiter.ts
// a code arbiter: @Arbitrate(…targets) methods, typed by those targets' output
import { Arbiter, Arbitrate } from "@agboss/core";
import { CultureAgent } from "../../agents/culture/culture.agent.js";
import { SkillsAgent } from "../../agents/skills/skills.agent.js";
import { CultureReportDto } from "../../dto/culture-report.dto.js";
import { SkillsReportDto } from "../../dto/skills-report.dto.js";

@Arbiter({ name: "has-notes-arbiter" })
export class HasNotesArbiter {
  @Arbitrate(SkillsAgent)
  fromSkills(answer: SkillsReportDto): boolean {
    return answer.notes.trim() !== "";
  }

  @Arbitrate(CultureAgent)
  fromCulture(answer: CultureReportDto): boolean {
    return answer.notes.trim() !== "";
  }
}
```

The workflow, with its start and its finishes in its folder:

```ts file=src/screening/workflows/screening/screening.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { CandidateDto } from "../../dto/candidate.dto.js";

@WorkflowStart({ name: "screening-workflow-start", description: "A candidate", input: CandidateDto })
export class ScreeningWorkflowStart {}
```

```ts file=src/screening/workflows/screening/hired.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { HireSavedDto } from "../../dto/hire-saved.dto.js";

@WorkflowFinish({ name: "hired-workflow-finish", description: "The saved hire", output: HireSavedDto })
export class HiredWorkflowFinish {}
```

```ts file=src/screening/workflows/screening/rejected.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { VerdictDto } from "../../dto/verdict.dto.js";

@WorkflowFinish({ name: "rejected-workflow-finish", description: "The rejection", output: VerdictDto })
export class RejectedWorkflowFinish {}
```

```ts file=src/screening/workflows/screening/screening.workflow.ts
import { Workflow, onStart, toAgent, toAction, toRouter, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { HireRouter } from "../../routers/hire/hire.router.js";
import { SaveHireAction } from "../../actions/save-hire.action.js";
import { CultureAgent } from "../../agents/culture/culture.agent.js";
import { SkillsAgent } from "../../agents/skills/skills.agent.js";
import { VerdictAgent } from "../../agents/verdict/verdict.agent.js";
import { HasNotesArbiter } from "../../arbiters/has-notes/has-notes.arbiter.js";
import { CandidateDto } from "../../dto/candidate.dto.js";
import { CultureReportDto } from "../../dto/culture-report.dto.js";
import { HireSavedDto } from "../../dto/hire-saved.dto.js";
import { SkillsReportDto } from "../../dto/skills-report.dto.js";
import { VerdictDto } from "../../dto/verdict.dto.js";
import { CandidateArchiveService } from "../../services/candidate-archive.service.js";
import { HiringStoreService } from "../../services/hiring-store.service.js";
import { HiredWorkflowFinish } from "./hired.workflow-finish.js";
import { RejectedWorkflowFinish } from "./rejected.workflow-finish.js";
import { ScreeningWorkflowStart } from "./screening.workflow-start.js";
import { seconds } from "@agboss/core/units";

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "screening-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ScreeningWorkflowStart)
      .inParallel([toAgent(SkillsAgent), toAgent(CultureAgent)])
      .arbitratedBy(HasNotesArbiter)
      .joinQuorum({ min: 2 })
      .toAgent(VerdictAgent)
      .toRouter(HireRouter)
      .onRoute(
        toAction(SaveHireAction)
          .toFinish(HiredWorkflowFinish),
      )
      .onRoute(toFinish(RejectedWorkflowFinish)),
  ],
  executionLimits: { maxSteps: 8 },
  providers: [CandidateArchiveService, HiringStoreService],
})
export class ScreeningWorkflow {}
```

The budgets, one per file, and the application at the `src/` root:

```ts file=src/screening/budgets/application-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}
```

```ts file=src/screening/budgets/tenant-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
```

```ts file=src/screening/budgets/execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "execution-budget", scope: BudgetScope.Execution })
export class ExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
```

The chat provider — every application names its `modelProvider` explicitly (a driver provider; no built-ins):

```ts file=src/model-providers/openrouter.model-provider.ts
import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenRouterDriver } from "@agboss/core/models";
import { minutes } from "@agboss/core/units";

@ModelProvider({
  name: "openrouter-model-provider",
  description: "OpenRouter — every chat model of the application",
  driver: OpenRouterDriver({ apiKey: secret("OPENROUTER_API_KEY") }),
  timeout: minutes(2),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
})
export class OpenRouterModelProvider {}
```

```ts file=src/screening.application.ts
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";
import { Application } from "@agboss/core";
import { ApplicationDailyBudget } from "./screening/budgets/application-daily.budget.js";
import { ExecutionBudget } from "./screening/budgets/execution.budget.js";
import { TenantDailyBudget } from "./screening/budgets/tenant-daily.budget.js";
import { ContactPiiPolicy } from "./screening/pii-policies/contact.pii-policy.js";
import { ScreeningWorkflow } from "./screening/workflows/screening/screening.workflow.js";

@Application({
  modelProvider: OpenRouterModelProvider,
  providers: [OpenRouterModelProvider],
  name: "screening-application",
  version: "1.0.0",
  workflows: [ScreeningWorkflow],
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
  piiPolicies: [ContactPiiPolicy],
})
export class ScreeningApplication {}
```

## The whole application: `testWith(App)`

<!-- snippet-context
import { StepError } from "@agboss/core";
import { callTool, decideWith, replyWith, step, TestConcurrency, testWith } from "@agboss/core/testing";
import { expect } from "vitest";
import { CultureAgent } from "./src/screening/agents/culture/culture.agent.js";
import { SkillsAgent } from "./src/screening/agents/skills/skills.agent.js";
import { VerdictAgent } from "./src/screening/agents/verdict/verdict.agent.js";
import { CandidateArchiveTool } from "./src/screening/tools/candidate-archive.tool.js";
import { ReasonedVerdictJudge } from "./src/screening/judges/reasoned-verdict/reasoned-verdict.judge.js";
import { CultureReportDto } from "./src/screening/dto/culture-report.dto.js";
import { SkillsReportDto } from "./src/screening/dto/skills-report.dto.js";
import { VerdictDto } from "./src/screening/dto/verdict.dto.js";
import { HiredWorkflowFinish } from "./src/screening/workflows/screening/hired.workflow-finish.js";
import { RejectedWorkflowFinish } from "./src/screening/workflows/screening/rejected.workflow-finish.js";
import { ScreeningWorkflowStart } from "./src/screening/workflows/screening/screening.workflow-start.js";
import { ScreeningApplication } from "./src/screening.application.js";
-->

```ts
const test = testWith(ScreeningApplication); // the only form: testWith(Workflow) does not compile
const candidate = { name: "Dana", cv: "TypeScript, 6 years; dana@example.com" };

test("two reports, a hire verdict, the hire saved", async ({ app, mockModel }) => {
  mockModel(SkillsAgent).thenReturn(
    callTool(CandidateArchiveTool, { name: "Dana" }), // a turn that calls a tool, typed by its input
    replyWith(SkillsReportDto, { score: 8, notes: "strong TypeScript" }), // then the answer
  );
  mockModel(CultureAgent).thenReturn(replyWith(CultureReportDto, { score: 7, notes: "clear writer" }));
  mockModel(VerdictAgent).thenReturn(replyWith(VerdictDto, { decision: "hire", reason: "both reports at 7+" }));
  mockModel(ReasonedVerdictJudge).thenReturn(decideWith({ reasoned: 0.9 }));

  const result = await app.execute(ScreeningWorkflowStart, candidate);

  expect(result).toFinishWith(HiredWorkflowFinish);
  expect(result.threadId).toBe("thread-1"); // ids are sequential in tests (SequentialIdGenerator)
  expect(result.executionId).toBe("execution-1");
  expect(mockModel(VerdictAgent)).toHaveBeenCalledWith({ skills: { score: 8 } }); // its input, partly
  expect(mockModel(SkillsAgent).lastRequest.input).toContain("<email:"); // the model read a token
});

test("a verdict that does not reason is retried once", async ({ app, mockModel }) => {
  mockModel(SkillsAgent).thenReturn(replyWith(SkillsReportDto, { score: 3, notes: "junior" }));
  mockModel(CultureAgent).thenReturn(replyWith(CultureReportDto, { score: 4, notes: "quiet" }));
  mockModel(VerdictAgent).thenReturn(
    replyWith(VerdictDto, { decision: "reject", reason: "n/a" }),
    replyWith(VerdictDto, { decision: "reject", reason: "both reports below the bar of 7" }),
  );
  mockModel(ReasonedVerdictJudge).thenReturn(decideWith({ reasoned: 0.1 }), decideWith({ reasoned: 0.9 }));

  const result = await app.execute(ScreeningWorkflowStart, candidate);

  expect(result).toFinishWith(RejectedWorkflowFinish, {
    decision: "reject",
    reason: "both reports below the bar of 7", // the whole output: the second, judged answer
  });
  expect(mockModel(VerdictAgent)).toHaveBeenCalledTimes(2);
});

// a race, the same on every run: the culture answer completes first and is rejected by the
// arbiter; with min 2 of 2 the quorum can no longer be reached, so the skills branch waiting at its
// gate is cancelled
const raceTest = testWith(ScreeningApplication, {
  concurrency: TestConcurrency.inOrder([step(CultureAgent), step(SkillsAgent)]),
});

raceTest("an answer without notes leaves the quorum short", async ({ app, mockModel }) => {
  mockModel(CultureAgent).thenReturn(replyWith(CultureReportDto, { score: 6, notes: " " }));
  mockModel(SkillsAgent).thenReturn(replyWith(SkillsReportDto, { score: 9, notes: "senior" }));

  await expect(app.execute(ScreeningWorkflowStart, candidate)).rejects.toFailWith(StepError.QuorumNotReached, {
    counted: 0,
  });
});
```

- **Scripts are expectations**: every `thenReturn` turn and `when(…)` must be used, else the test
  fails at its end (`test.unused-script`); a call no script matches fails naming its input
  (`test.no-matching-script`). Turns: `replyWith(text)`, `replyWith(Dto, value, { cost: usd(…) })`,
  `callTool(Tool, args)`, `routeTo(Target)` (a model router), `decideWith({ question: p })` (decision
  models: judges, guardrails `{ blocks }`, model arbiters `{ counts }`), `failWith(ModelFailure.Timeout)`,
  `waitFor(seconds(31))` (the next turn after that long on the clock), `streamWith(["a", "b"])` (a streamed text, chunk by chunk) and `failStreamAfter(["a"], ModelFailure.Timeout)` (a stream that breaks after its chunks), and the model's invalid turns
  for a validation retry, no cast needed: `callToolWithInvalidArguments(Tool, { orderId: 7 })` (its
  input check refuses them) and `callToolWithTruncatedArguments(Tool, { orderId: "7" })` (cut JSON,
  `finish_reason: "length"`) — the tool never runs, the call is `ToolCallStatus.InvalidArguments`,
  counted in `step.validationAttempts` — and `replyWithInvalidAnswer(Dto, { body: "…" })` (a class
  of the agent's output, fields that do not fit it: the third fails the step with
  `StepError.AgentAnswerInvalid`).
- **`when(partial)`** binds turns to the input: `mockModel(SkillsAgent).when({ candidate: { name: "Dana" } }).thenReturn(…)`.
- **Unscripted**: a guardrail passes, a compaction writes a fixed summary; an agent, a router or a
  judge without a script is a blocked live call (`test.live-call-blocked`). A memory that compacts in code
  (a `compact(input)` method) calls no model: `mockModel(GraphMemory)` is a setup error —
  `mockService(KnowledgeGraphService).saveFactsAndSummarize.mockResolvedValue([…])` the services its
  `compact()` uses.
- **Replacing a class**: `mockService(Service).method.mockResolvedValue(…)` (any component or service, a
  budget's `maxSpend` too); `testWith(App, { services: [Replacement] })` creates a
  class instead of another — no instances, no `new`.
- **A profile**: `testWith(App, { profile: "low-thinking" })` runs every workflow of the application,
  the child workflows too, on `src/config/low-thinking.config.ts|yaml` next to the application file
  (over `base.config.*`; several: `"a,b"`, `"a+b"` or `["a", "b"]`, layered left to right), as
  `createApp(App, { profile })` does, with the models still scripted. Without a `profile` a test
  runs on `test`, never dev's values (no `test.config.*` is no layer). The test reads what the
  profiles applied from the read-only `app.settings` (by workflow name):
  `expect(app.settings["scout-workflow"]?.agents["scout-agent"]?.thinking).toEqual({ budgetTokens: 2000 })`, and
  `.version` is the profile's. An unknown profile is a `ProfileError` listing the profiles that
  exist, a model a profile switches to one its provider does not serve fails the assembly with
  `[model.missing-provider]` / `[model.incompatible-provider]`, not the first call.
- **MCP**: `mockMcp(Server).thenReturn({ server_tool: (args) => result })`, `.calls`; **network** is
  blocked except `allowNetwork: ["localhost"]`.
- **A2A**: `const { url } = await a2aServer({ endpoint, authenticator })` serves the test's `app` through
  `a2aHttpListener` on `127.0.0.1:0` (the authenticator from its container, the loopback open, closed at
  the test's end); call it with `new A2AClient({ url, headers })` (#387, reference 04).
- **Matchers**: `toFollowPath([Start, …, Finish])`, `toFinishWith(Finish, output?)` (the whole output),
  `rejects.toFailWith(ErrorClass, { …fields, cause })` (through the cause chain),
  `toHaveChildExecutions(W, [{ item, finish | failedWith | cancelled }])`,
  `toHaveHandledError(E, { at, by })`, `toHaveCalledTools([A, B])` and `toHaveToolCallMatching(Tool,
partialOrCheck)` (the trajectory, below), `toHavePausedAt(Agent)`, `toStopWith(reason?)` /
  `toCancelWith(reason?)` (the run ended `Stopped` / `Cancelled`); on
  `mockModel(X)` / `mockAction(A)`: `toHaveBeenCalledWith(partial)`, `toHaveBeenCalledTimes(n)`,
  `toHaveReturned(Dto, fields?)`, `toHaveScriptedToolCalls([Tool])` (its model's calls, exactly, in
  order), `.inputs`, `.lastRequest`.
- **Errors only the real way**: `failWith(…)`, a rejecting `mockService`, `mockTool(Tool).thenFail(ToolFailure.Timeout)`,
  scripts that reach a limit (`mockService(ExecutionBudget).maxSpend.mockReturnValue(usd(0.001))` + a
  scripted `cost`), `app.cancel` / an aborted `signal`. Never throw a framework error by hand.
- **Time**: the `clock` fixture is the application's `Clock` in every test, fixed at
  `2026-01-05T09:00:00Z`; `await clock.advance(seconds(31))` wakes every due wait (a tool's timeout,
  retries, `Retry-After`, the recovery sweep, pause retention) without real waiting.
- **Restarts and instances**: `await recoverApp()` closes the app and returns a new one over the same
  stores, clock and ids — a paused execution survives it; `testWith(App, { instances: 2 })` gives
  `apps` (each its own container, one set of stores) for leases and cross-instance resumes —
  `instances: [{}, { clockSkew: ClockSkew.ahead(seconds(300)), meterProvider }]` gives each its own
  settings;
  `leases.freeze(apps[0])` freezes that instance's lease (its store calls and lease timers) while its
  steps run on — `await clock.advance(seconds(31))` lets `apps[1]` take the tree over — and
  `leases.thaw(apps[0])` wakes it: a fenced write of the old token is refused. A unit runner's step
  fences with a held lease (token 1), set by `fence: { token, isLost, renewNowFails }`.
- **Health**: `await app.checkReadiness()` / `app.checkLiveness()` → `HealthReport` (a
  `@HealthCheck`'s service mocked with `mockService`). `testWith` never traps SIGTERM / SIGINT.

### Serving the application over A2A: `a2aServer`

The `a2aServer` fixture (#387, an `A2AServerFixture`) serves the test's `app` through
`a2aHttpListener` (its `@A2AEndpoint`, listed in `@Application({ endpoints })`, #398 PR 3) on `127.0.0.1:0` and returns an `A2ATestServer` — `{ url }` for `new A2AClient({
url, headers })`. The app is built first and the authenticator taken from its container (so
`services` and `mockService` reach its services); the loopback is open for the test without
`allowNetwork`, its `publicUrl` is its own address, and the server closes when the test ends. It
serves A2A v1.0 (#808): the Agent Card at `<url>/.well-known/agent-card.json` and JSON-RPC 2.0 at
`POST <url>` — any A2A client calls it, here a plain `fetch` of `SendMessage`. A refused caller is
`401 a2a.caller-unauthenticated`, `A2AError.CallerRejected` on an AGBoss client (reference 04):

<!-- snippet-context
import { type HttpAuthenticatorHandler } from "@agboss/core";
import { replyWith, testWith } from "@agboss/core/testing";
import { expect } from "vitest";
import { SkillsAgent } from "./src/screening/agents/skills/skills.agent.js";
import { ScreeningWorkflowStart } from "./src/screening/workflows/screening/screening.workflow-start.js";
import { ScreeningApplication } from "./src/screening.application.js";
declare const ScreeningHttpAuthenticator: new () => HttpAuthenticatorHandler;
declare const ScreeningA2AEndpoint: new () => object;
const test = testWith(ScreeningApplication);
const candidate = { name: "Dana", cv: "TypeScript, 6 years" };
-->

```ts
const screening = { endpoint: ScreeningA2AEndpoint, authenticator: ScreeningHttpAuthenticator };

/** A JSON-RPC `SendMessage` of one data part: what any A2A v1.0 client sends. */
const sendMessage = (url: string, data: object, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0", ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "SendMessage",
      params: {
        message: {
          messageId: "dana-1", // the same id again gets the same task, never a second run
          role: "ROLE_USER",
          parts: [{ data, mediaType: "application/json" }],
        },
      },
    }),
  });

test("a caller without a key is refused with 401, and nothing runs", async ({ a2aServer, mockModel }) => {
  const { url } = await a2aServer(screening); // listed in the application's providers

  const sent = await sendMessage(url, candidate);

  expect(sent.status).toBe(401);
  expect(await sent.json()).toMatchObject({ code: "a2a.caller-unauthenticated" });
  expect(mockModel(SkillsAgent)).toHaveBeenCalledTimes(0);
});

test("a known key runs for its tenant: a COMPLETED task", async ({ a2aServer, mockModel }) => {
  mockModel(SkillsAgent).thenReturn(replyWith("…")); // and the rest of the path's scripts
  const { url } = await a2aServer(screening);

  const sent = await sendMessage(url, candidate, { authorization: "Bearer key-acme" });
  const answer = (await sent.json()) as { readonly result: { readonly task: unknown } };

  expect(answer.result.task).toMatchObject({ status: { state: "TASK_STATE_COMPLETED" } });
});
```

`app.resolve(Class)` of the test's `app` works once it is built (`await app.ready()`, or after an
`execute`); before that it fails with `test.app-not-ready`.

## The tool-call trajectory: `result.toolCalls`, `record.steps`, `JudgeInput.toolCalls`

Every tool call an agent's model asks for is a `ToolCallRecord` — `step` (its `component` is the
tool, with its `promptHash` / `schemaHash`; `nodeId` / `visitNumber` the agent's visit; `callId`,
`toolLoopIteration`, `validationAttempts`), `input`, `output`, `status: ToolCallStatus`, `error?`,
`isResultTruncated`, `startedAt` / `endedAt`. `ToolCallStatus`: `Succeeded`, `Failed` (the tool threw,
its output failed its check, or a PII rule refused it — `error.code` `pii.refused`),
`InvalidArguments` (the input check failed, or the arguments were no JSON at all — a truncated
call; the tool never ran), `Declined` (its approval said no), `TimedOut` (past the tool's
`timeout`), `Replied` (a tool interceptor's `reply` answered instead — `output` is its
message), `Blocked` (a tool interceptor's `block`: the step fails with `StepError.ToolBlocked`) and
`UnknownTool` (the model called a tool its agent does not have).

- `result.toolCalls` — the root execution's own calls, in call order, **real values**;
  `result.children[i].toolCalls` and `.steps` — each child's own. `result.record.toolCalls` (`{ includeRecord: true }`)
  holds the same **masked** by the application's and the workflow's PII policies.
- `result.record.steps` — one `ExecutionStepRecord` per visit of a node, in the order the visits
  ended: its `step`, `inputHash` (a stable hash of what it read — the same input, the same hash on
  every machine), `decision?` (#401: what it decided — `route:<node>` for a router, `launch:<node>,…`
  for the routes it launched, `variant:<class>` for a `oneOf` answer, else `answer:<hash>` of its
  value; none when it gave nothing), `judgeVerdicts` (`JudgeVerdictRecord`: `judge`, `attempt`, `passed`, `reason?`,
  `metrics?`), `guardrailDecisions` (`GuardrailDecisionRecord`: `guardrail`, `side`, `isBlocked`,
  `probability`), `spend`, `startedAt` / `endedAt`, `error?` (a failure a side path took).
- A failed visit keeps its records: the calls, judge verdicts and guardrail decisions of an agent
  whose step fails (`StepError.QualityGate`, a blocked call, a guardrail, a limit) are in
  `result.toolCalls` and its `steps` entry (with `error`) when a side path takes the failure, and in
  the `ChildExecutionRecord` (`toolCalls`, `steps`) of a child it ends.
- The trajectory matchers (`ToolCallMatchers`, registered by `@agboss/core/testing/setup`)
  read the root's `result.toolCalls`: `toHaveCalledTools([A, B])` passes when
  each was called at least once, in any order and whatever its status (`.not`: none of them was);
  `toHaveToolCallMatching(Tool, expected)` when some call matches — `expected` a
  `ToolCallExpectation<TInput>`: a deep partial of the input, or a check `(input) => boolean` run on
  the calls whose input passed the tool's input check (`.not`: none matches). A child's calls are
  asserted through `result.children`. The script matcher of `mockModel(X)` is
  `toHaveScriptedToolCalls([…])`: the model's calls exactly, in order.
- A judge reads the visit's calls — every attempt's, real values — as `input.toolCalls`;
  `toolCallsOf(Tool, toolCalls)` gives one tool's calls typed by its input and output
  (`TypedToolCall`: narrowed by `status`). `testUnit` takes `toolCalls` optionally — `[]` when not
  given.
- A judge reads what the agent's knowledge bases gave it in the visit as `input.retrievals`
  (`RagCallRecord`: the `@Rag`, the query, the passages with their `id`s, context or tool mode; narrowed
  to one knowledge base by `ragCallsOf(Rag, input.retrievals)`) and the thread's earlier turns as
  `input.history`. `result.retrievals` (own) and `result.children[i].retrievals` hold the searches of a
  run; `testUnit` takes both optionally — `[]` when not given. An eval case's `retrieval: { requiredDocIds,
requiredSources, forbiddenDocIds, minRecallAtK }` is a `$0` check after the tools, never a judge call.
- A model call whose arguments are no JSON (truncated — the provider's `invalid_tool_calls`) is an
  `InvalidArguments` call: the model reads why and tries again, the step's `validationAttempts`
  counts it; it is never an empty reply. A truncated **answer** is an invalid answer
  (`StepError.AgentAnswerInvalid` after the third).

<!-- snippet-context
import { ToolCallStatus, toolCallsOf } from "@agboss/core";
import { callTool, decideWith, replyWith, testWith } from "@agboss/core/testing";
import { expect } from "vitest";
import { CultureAgent } from "./src/screening/agents/culture/culture.agent.js";
import { SkillsAgent } from "./src/screening/agents/skills/skills.agent.js";
import { VerdictAgent } from "./src/screening/agents/verdict/verdict.agent.js";
import { CandidateArchiveTool } from "./src/screening/tools/candidate-archive.tool.js";
import { ReasonedVerdictJudge } from "./src/screening/judges/reasoned-verdict/reasoned-verdict.judge.js";
import { CultureReportDto } from "./src/screening/dto/culture-report.dto.js";
import { SkillsReportDto } from "./src/screening/dto/skills-report.dto.js";
import { VerdictDto } from "./src/screening/dto/verdict.dto.js";
import { ScreeningWorkflowStart } from "./src/screening/workflows/screening/screening.workflow-start.js";
import { ScreeningApplication } from "./src/screening.application.js";
-->

```ts
const test = testWith(ScreeningApplication);

test("the skills agent looks the candidate up, whatever else runs", async ({ app, mockModel }) => {
  mockModel(SkillsAgent).thenReturn(
    callTool(CandidateArchiveTool, { name: "Dana" }),
    replyWith(SkillsReportDto, { score: 8, notes: "strong TypeScript" }),
  );
  mockModel(CultureAgent).thenReturn(replyWith(CultureReportDto, { score: 7, notes: "clear writer" }));
  mockModel(VerdictAgent).thenReturn(replyWith(VerdictDto, { decision: "hire", reason: "both reports at 7+" }));
  mockModel(ReasonedVerdictJudge).thenReturn(decideWith({ reasoned: 0.9 }));

  const result = await app.execute(ScreeningWorkflowStart, { name: "Dana", cv: "TypeScript" }, { includeRecord: true });

  // invariants, not positions: the archive was asked, once at least for Dana, and every lookup succeeded
  expect(result).toHaveCalledTools([CandidateArchiveTool]);
  expect(result).toHaveToolCallMatching(CandidateArchiveTool, { name: "Dana" });
  const lookups = toolCallsOf(CandidateArchiveTool, result.toolCalls);
  const succeeded = lookups.filter((call) => call.status === ToolCallStatus.Succeeded);
  expect(succeeded).toHaveLength(lookups.length);
  const verdict = result.record?.steps.find((entry) => entry.step.nodeId === "verdict-agent");
  expect(verdict?.judgeVerdicts.map((judged) => judged.passed)).toEqual([true]);
});
```

## Undo: `toHaveCompensated` and `result.compensations`

An action that declares `compensateWith` (reference 02, section 8) is tested by what its undo did:
`result.compensations` lists every undo that ran — `CompensationRecord { compensated, compensator,
reason, status, error?, startedAt, endedAt }` — and `expect(result).toHaveCompensated(Action, { by,
reason?, status? })` asserts one, with `CompensationReason` (`SidePath`, `JoinFailed`,
`ExecutionFailed`, `ExecutionCancelled`) and `CompensationStatus` (`Compensated`, `Failed`). An
execution that fails has no result: assert the undo through the mocked service, and a failed
automatic undo through `rejects.toFailWith(ExecutionError.CompensationFailed, { cause })`.

A car rental, in its own domain folder — its data, error and service:

```ts file=src/rental/dto/rental-request.dto.ts
import { Text } from "@agboss/core/dto";

export class RentalRequestDto {
  @Text({ prompt: "the customer" })
  customer!: string;
}
```

```ts file=src/rental/dto/car-reservation.dto.ts
import { Text } from "@agboss/core/dto";

export class CarReservationDto {
  @Text({ prompt: "the reservation's id" })
  reservationId!: string;
}
```

```ts file=src/rental/dto/deposit.dto.ts
import { Text } from "@agboss/core/dto";

export class DepositDto {
  @Text({ prompt: "the deposit's id" })
  depositId!: string;
}
```

```ts file=src/rental/errors/deposit-declined.error.ts
export class DepositDeclinedError extends Error {}
```

```ts file=src/rental/services/fleet.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class FleetService {
  reserve(customer: string, idempotencyKey: string): Promise<string> {
    return Promise.resolve(`${customer}:${idempotencyKey}`);
  }

  cancel(reservationId: string, idempotencyKey: string): Promise<void> {
    void reservationId;
    void idempotencyKey;
    return Promise.resolve();
  }

  chargeDeposit(customer: string): Promise<string> {
    return Promise.resolve(`deposit:${customer}`);
  }
}
```

The actions — the reservation declares its undo:

```ts file=src/rental/actions/cancel-car.action.ts
import { Action, ExecutionContext, type ActionHandler, type InputOf } from "@agboss/core";
import { CarReservationDto } from "../dto/car-reservation.dto.js";
import { FleetService } from "../services/fleet.service.js";
import { seconds } from "@agboss/core/units";

@Action({ name: "cancel-car-action", description: "Cancels the reservation", effect: "idempotent", input: { reservation: CarReservationDto }, deps: [FleetService, ExecutionContext], timeout: seconds(30) })
export class CancelCarAction implements ActionHandler<CancelCarAction> {
  constructor(
    private readonly fleetService: FleetService,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<CancelCarAction>): Promise<void> {
    await this.fleetService.cancel(input.reservation.reservationId, this.executionContext.step.idempotencyKey);
  }
}
```

```ts file=src/rental/actions/reserve-car.action.ts
import { Action, ExecutionContext, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { CarReservationDto } from "../dto/car-reservation.dto.js";
import { RentalRequestDto } from "../dto/rental-request.dto.js";
import { FleetService } from "../services/fleet.service.js";
import { CancelCarAction } from "./cancel-car.action.js";
import { seconds } from "@agboss/core/units";

@Action({
  timeout: seconds(30),
  name: "reserve-car-action",
  description: "Reserves the car",
  effect: "at-least-once", reason: "the fleet service reserves by the step's idempotency key, so a repeat is one reservation",
  input: { request: RentalRequestDto },
  output: CarReservationDto,
  compensateWith: CancelCarAction,
  deps: [FleetService, ExecutionContext],
})
export class ReserveCarAction implements ActionHandler<ReserveCarAction> {
  constructor(
    private readonly fleetService: FleetService,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<ReserveCarAction>): Promise<OutputOf<ReserveCarAction>> {
    const key: string = this.executionContext.step.idempotencyKey;
    return { reservationId: await this.fleetService.reserve(input.request.customer, key) };
  }
}
```

```ts file=src/rental/actions/charge-deposit.action.ts
import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { DepositDto } from "../dto/deposit.dto.js";
import { RentalRequestDto } from "../dto/rental-request.dto.js";
import { FleetService } from "../services/fleet.service.js";
import { seconds } from "@agboss/core/units";

@Action({ name: "charge-deposit-action", description: "Charges the deposit", effect: "at-least-once", reason: "the fleet service charges by the booking's reference, so a repeat is one deposit", input: { request: RentalRequestDto }, output: DepositDto, deps: [FleetService], timeout: seconds(30) })
export class ChargeDepositAction implements ActionHandler<ChargeDepositAction> {
  constructor(private readonly fleetService: FleetService) {}

  async execute(input: InputOf<ChargeDepositAction>): Promise<OutputOf<ChargeDepositAction>> {
    return { depositId: await this.fleetService.chargeDeposit(input.request.customer) };
  }
}
```

The workflow, its start and its finishes:

```ts file=src/rental/workflows/rental/rental.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { RentalRequestDto } from "../../dto/rental-request.dto.js";

@WorkflowStart({ name: "rental-workflow-start", description: "A car to rent", input: RentalRequestDto })
export class RentalWorkflowStart {}
```

```ts file=src/rental/workflows/rental/rental-booked.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { DepositDto } from "../../dto/deposit.dto.js";

@WorkflowFinish({ name: "rental-booked-workflow-finish", description: "The deposit", output: DepositDto })
export class RentalBookedWorkflowFinish {}
```

```ts file=src/rental/workflows/rental/rental-declined.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { RentalRequestDto } from "../../dto/rental-request.dto.js";

@WorkflowFinish({ name: "rental-declined-workflow-finish", description: "Declined", output: RentalRequestDto })
export class RentalDeclinedWorkflowFinish {}
```

```ts file=src/rental/workflows/rental/rental.workflow.ts
import { Workflow, onStart, toAction, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { CancelCarAction } from "../../actions/cancel-car.action.js";
import { ChargeDepositAction } from "../../actions/charge-deposit.action.js";
import { ReserveCarAction } from "../../actions/reserve-car.action.js";
import { CarReservationDto } from "../../dto/car-reservation.dto.js";
import { DepositDto } from "../../dto/deposit.dto.js";
import { RentalRequestDto } from "../../dto/rental-request.dto.js";
import { DepositDeclinedError } from "../../errors/deposit-declined.error.js";
import { FleetService } from "../../services/fleet.service.js";
import { RentalBookedWorkflowFinish } from "./rental-booked.workflow-finish.js";
import { RentalDeclinedWorkflowFinish } from "./rental-declined.workflow-finish.js";
import { RentalWorkflowStart } from "./rental.workflow-start.js";
import { seconds } from "@agboss/core/units";

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "rental-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RentalWorkflowStart)
      .toAction(ReserveCarAction)
      .toAction(ChargeDepositAction)
      .onError(
        DepositDeclinedError, // a declined deposit: cancel the car on the side path (SidePath)
        toAction(CancelCarAction)
          .toFinish(RentalDeclinedWorkflowFinish),
      )
      .toFinish(RentalBookedWorkflowFinish),
  ],
  providers: [FleetService],
})
export class RentalWorkflow {}
```

Its budgets and its application, beside the screening one at the `src/` root:

```ts file=src/rental/budgets/rental-application.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "rental-application-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class RentalApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
```

```ts file=src/rental/budgets/rental-tenant.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "rental-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class RentalTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
```

```ts file=src/rental/budgets/rental-execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "rental-execution-budget", scope: BudgetScope.Execution })
export class RentalExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
```

```ts file=src/rental.application.ts
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";
import { Application } from "@agboss/core";
import { RentalApplicationBudget } from "./rental/budgets/rental-application.budget.js";
import { RentalExecutionBudget } from "./rental/budgets/rental-execution.budget.js";
import { RentalTenantBudget } from "./rental/budgets/rental-tenant.budget.js";
import { RentalWorkflow } from "./rental/workflows/rental/rental.workflow.js";

@Application({
  modelProvider: OpenRouterModelProvider,
  providers: [OpenRouterModelProvider],
  name: "rental-application",
  version: "1.0.0",
  workflows: [RentalWorkflow],
  budgets: [RentalApplicationBudget, RentalTenantBudget, RentalExecutionBudget],
})
export class RentalApplication {}
```

The workflow's tests, in the mirror of its folder:

```ts file=tests/rental/workflows/rental/rental.workflow.test.ts
import { expect } from "vitest";
import { ExecutionError, CompensationReason, CompensationStatus, StepError } from "@agboss/core";
import { testWith } from "@agboss/core/testing";
import { RentalApplication } from "../../../../src/rental.application.js";
import { CancelCarAction } from "../../../../src/rental/actions/cancel-car.action.js";
import { ReserveCarAction } from "../../../../src/rental/actions/reserve-car.action.js";
import { DepositDeclinedError } from "../../../../src/rental/errors/deposit-declined.error.js";
import { FleetService } from "../../../../src/rental/services/fleet.service.js";
import { RentalDeclinedWorkflowFinish } from "../../../../src/rental/workflows/rental/rental-declined.workflow-finish.js";
import { RentalWorkflowStart } from "../../../../src/rental/workflows/rental/rental.workflow-start.js";

const test = testWith(RentalApplication);

const REQUEST = { customer: "dana" };

test("a declined deposit: the side path cancels the car", async ({ app, mockService }) => {
  const fleet = mockService(FleetService); // every method of a mocked class is a mock
  fleet.reserve.mockResolvedValue("car-1");
  fleet.chargeDeposit.mockRejectedValue(new DepositDeclinedError("declined"));

  const result = await app.execute(RentalWorkflowStart, REQUEST);

  expect(result).toFinishWith(RentalDeclinedWorkflowFinish, REQUEST);
  expect(result).toHaveCompensated(ReserveCarAction, {
    by: CancelCarAction,
    reason: CompensationReason.SidePath,
    status: CompensationStatus.Compensated,
  });
  expect(result.compensations).toHaveLength(1);
});

test("an uncaught failure: the car is cancelled automatically, then the run fails", async ({ app, mockService }) => {
  const fleet = mockService(FleetService);
  fleet.reserve.mockResolvedValue("car-1");
  fleet.chargeDeposit.mockRejectedValue(new Error("payment gateway down")); // no side path takes it

  await expect(app.execute(RentalWorkflowStart, REQUEST)).rejects.toFailWith(StepError);

  // the automatic undo's key is the undone step's key + ":compensation"
  expect(fleet.cancel.mock.calls[0]?.[1]).toMatch(/:reserve-car-action:1:compensation$/u);
});

test("an undo that fails: ExecutionError.CompensationFailed, the original error as its cause", async ({ app, mockService }) => {
  const fleet = mockService(FleetService);
  fleet.reserve.mockResolvedValue("car-1");
  fleet.chargeDeposit.mockRejectedValue(new Error("payment gateway down"));
  fleet.cancel.mockRejectedValue(new Error("fleet API down"));

  await expect(app.execute(RentalWorkflowStart, REQUEST)).rejects.toFailWith(ExecutionError.CompensationFailed, {
    cause: StepError,
  });
});
```

- A failed join's undo is `CompensationReason.JoinFailed`; a cancel's (`app.cancel`, a failed
  sibling's abort) `ExecutionCancelled`.
- The automatic undo runs on the test's `clock` like everything else: a slow undo is cut at
  `compensationTimeout` only when the clock is advanced past it.

## A transport provider (`complete`) in tests

`mockModel` answers **above** every model provider: in `testWith(App)` a transport provider's
`complete(request)` (#385, reference 06) is never called — script its agents like any other
(`mockModel(BillingAgent).thenReturn(replyWith("…"))`), and no SDK, key or network is needed. What
is left to test is the class's own mapping: call `complete()` on an instance built with a fake SDK
client and a `testExecutionContext()` for its `TenantContext` (a class created by hand) — the
retries, the rate limit, the breaker and the accounting around it are the framework's.

The provider and the SDK client it wraps:

```ts file=src/services/sdk-client.service.ts
import { Injectable } from "@agboss/core";
import type { ModelProviderResponse } from "@agboss/core/models";

@Injectable()
export class SdkClientService {
  invoke(model: string, tenantId: string): Promise<ModelProviderResponse> {
    return Promise.resolve({ text: `${model} for ${tenantId}`, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  }
}
```

```ts file=src/model-providers/sdk.model-provider.ts
import { TenantContext } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  RetryPolicy,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";
import { SdkClientService } from "../services/sdk-client.service.js";

@ModelProvider({
  name: "sdk-model-provider",
  description: "A model behind an SDK",
  model: "sdk/claude", // the default of a component that names no model
  timeout: seconds(30),
  maxStreamDuration: seconds(300),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
  deps: [SdkClientService, TenantContext],
})
export class SdkModelProvider implements ModelProviderHandler {
  constructor(
    private readonly sdk: SdkClientService,
    private readonly tenantContext: TenantContext,
  ) {}

  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    return this.sdk.invoke(request.model, this.tenantContext.tenantId);
  }
}
```

```ts file=tests/model-providers/sdk.model-provider.test.ts
import { expect, it } from "vitest";
import { ModelProviderMessageRole, type ModelProviderRequest, type ModelProviderResponse } from "@agboss/core/models";
import { testExecutionContext } from "@agboss/core/testing";
import { SdkModelProvider } from "../../src/model-providers/sdk.model-provider.js";

class FakeSdk {
  invoke(model: string, tenantId: string): Promise<ModelProviderResponse> {
    return Promise.resolve({ text: `${model} for ${tenantId}`, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  }
}

it("complete() maps the request to the SDK, with the execution's tenant", async () => {
  const provider = new SdkModelProvider(new FakeSdk(), testExecutionContext().tenant);
  const request: ModelProviderRequest = {
    model: "sdk/small",
    messages: [{ role: ModelProviderMessageRole.User, text: "hi" }],
    tools: [],
    temperature: 0,
    maxTokens: 1024,
    reasoning: { kind: "off" },
    promptCaching: { kind: "off" },
    signal: new AbortController().signal,
  };

  expect((await provider.complete(request)).text).toBe("sdk/small for default");
});
```

## One component: the unit runners

One runner, `testUnit(Class)`, for every kind below (a list of `@PiiPolicy` classes is the policies one
element lists); it builds the component's own container (its `deps`, `services` — fake classes that
`extends` the real ones or name a port with `injectAs`, and `provide(TOKEN, value)` —, an `env: configureEnv(appEnv, { … })`) and
runs every call in the frame of its step, so `ExecutionContext`, `SpendRecorder` and `JudgeChatModel`
work as in a run. Every call returns `{ output, spend }`; `run.clock` is its `VirtualClock`.

`testDto(Dto)` is `{ validate, mask, jsonSchema }` of a DTO; `testService(Class)` runs a multi-method
service — `.service`, `.run(work)` in a step's frame, `.get(token)`, `.mockService(Dependency)`, `.start()` / `.stop()` for its hooks.
A service test mirrors its module like any other:

```ts file=tests/rental/services/fleet.service.test.ts
import { expect, it } from "vitest";
import { FleetService } from "../../../src/rental/services/fleet.service.js";

it("a reservation is keyed by the customer and the step's idempotency key", async () => {
  const fleetService = new FleetService();

  await expect(fleetService.reserve("c-1", "execution-1:reserve-car-action:1")).resolves.toBe(
    "c-1:execution-1:reserve-car-action:1",
  );
});
```

A component's test mirrors its module — the tool's in `tests/screening/tools/`, beside the mirror of
`src/screening/tools/`:

```ts file=tests/screening/tools/candidate-archive.tool.test.ts
import { Injectable } from "@agboss/core";
import { testUnit } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { expect, it } from "vitest";
import { CandidateArchiveService } from "../../../src/screening/services/candidate-archive.service.js";
import { CandidateArchiveTool } from "../../../src/screening/tools/candidate-archive.tool.js";

@Injectable()
export class FirstTimeArchiveService extends CandidateArchiveService {
  override applicationsOf(): Promise<number> {
    return Promise.resolve(0);
  }
}

it("testUnit: input and output validated, a service replaced by a class", async () => {
  const runTool = testUnit(CandidateArchiveTool, {
    services: [FirstTimeArchiveService],
  });

  const { output, spend } = await runTool({ name: "Dana" }, { timeout: seconds(1) });

  expect(output).toEqual({ applications: 0 });
  expect(spend.totalUsd).toBe(0);
});
```

One `@Agent` runs without any workflow: `testAgent(Agent, { components: [Provider], modelProvider: Provider })`
assembles a workflow of that one agent, the services its tools, judges and guardrails use, and budgets far above a
scripted test's spend. `await agent("Where is order 9?")` is its reply (a text agent's text, else its answer's JSON);
`agent.run(input, { tenant, execution, history, model })` is an `AgentRun` (`answer`, `toolCalls`, `judgeVerdicts`,
`guardrailDecisions`, `spend`); `agent.stream(input)` iterates its stream events (`.result` is the run);
`await agent.renderPrompt(input)` is `{ instructions, message }` with no model call. The input is a string, or the
agent's declared `input` fields as plain values. A code `@Judge` always runs; a model `@Judge` nobody scripted passes,
and `agent.mockModel(Judge).thenReturn(…)` exercises its rejection and the retry. `agent.mockService(Dependency)`,
`mockTool`, `mockMcp`, `mockRag`, `mockA2A` stub the agent's boundaries; `agent.close()` fails the test for a script
nothing used. Every runner blocks the network for its own calls alone (`allowNetwork: ["localhost"]` opens a loopback
server).

Single-purpose components run the same way with their own method: `testUnit(DirectoryHealthCheck)`, `testUnit(SlackChannel)`, `testUnit(TenantAuthenticator)`, `testUnit(OfficeCalendar)`, `testUnit(DeskBudget)`, a code reranker, a custom model provider, a `FileRedactor` / `FileTranscriber` give a service runner — `await run.run((self) => self.send(ask), { tenant, execution })`, `run.mockService(Dependency)`, `run.start()` / `run.stop()`; `testService(Class)` is the same for a service, an observer, a channel listener and an `@A2AAgent`. Every call takes `{ tenant, execution, ownerId, model, timeout }` over its runner's own.

The other runners, the same way:

<!-- snippet-context
import { decideWith, testUnit } from "@agboss/core/testing";
import { expect, it } from "vitest";
import { SaveHireAction } from "./src/screening/actions/save-hire.action.js";
import { CultureAgent } from "./src/screening/agents/culture/culture.agent.js";
import { SkillsAgent } from "./src/screening/agents/skills/skills.agent.js";
import { VerdictAgent } from "./src/screening/agents/verdict/verdict.agent.js";
import { HasNotesArbiter } from "./src/screening/arbiters/has-notes/has-notes.arbiter.js";
import { VerdictDto } from "./src/screening/dto/verdict.dto.js";
import { BiasGuardrail } from "./src/screening/guardrails/bias/bias.guardrail.js";
import { ReasonedVerdictJudge } from "./src/screening/judges/reasoned-verdict/reasoned-verdict.judge.js";
import { ShortReasonJudge } from "./src/screening/judges/short-reason/short-reason.judge.js";
import { ContactPiiPolicy } from "./src/screening/pii-policies/contact.pii-policy.js";
import { HiringPolicyRag } from "./src/screening/rag/hiring-policy.rag.js";
import { HireRouter } from "./src/screening/routers/hire/hire.router.js";
import { RejectedWorkflowFinish } from "./src/screening/workflows/screening/rejected.workflow-finish.js";
-->

```ts
it("testUnit: input fields are plain DTOs", async () => {
  const runAction = testUnit(SaveHireAction);

  const { output } = await runAction({
    verdict: { decision: "hire", reason: "strong" },
  });

  expect(output.hireId).toMatch(/^hire-strong-/u);
});

it("testUnit: a code router at no cost", async () => {
  const runRouter = testUnit(HireRouter);

  const { output } = await runRouter({
    verdict: { decision: "reject", reason: "junior" },
  });

  expect(output).toBe(RejectedWorkflowFinish);
});

it("testUnit: the agent and its answer", async () => {
  const runArbiter = testUnit(HasNotesArbiter);

  expect((await runArbiter(SkillsAgent, { score: 8, notes: "senior" })).output).toBe(true);
  expect((await runArbiter(CultureAgent, { score: 6, notes: "" })).output).toBe(false);
});

it("testUnit: retrieve with topK", async () => {
  const runRag = testUnit(HiringPolicyRag);

  const { output } = await runRag("the bar", { topK: 1 });

  expect(output[0]?.source).toBe("policy.md#bar");
});

it("testUnit: the output as a plain object of its DTO", async () => {
  const runJudge = testUnit(ReasonedVerdictJudge, { model: decideWith({ reasoned: 0.2 }) });

  const { output } = await runJudge({
    variant: VerdictDto,
    output: { decision: "hire", reason: "n/a" },
    task: "Decide",
    attempt: 0,
  });

  expect(output).toMatchObject({ passed: false, reason: "give a reason that supports the decision" });
  // `toolCalls` — the visit's tool calls the judge reads — is optional here: `[]` when not given
});

it("testUnit of a code judge: no model script, no spend", async () => {
  const runJudge = testUnit(ShortReasonJudge); // a `model` here is a TestSetupError

  const { output, spend } = await runJudge({
    variant: VerdictDto,
    output: { decision: "reject", reason: "" },
    task: "Decide",
    attempt: 0,
  });

  expect(output).toMatchObject({ passed: false });
  expect(spend.totalUsd).toBe(0);
});

it("testUnit: a block is an output, not a throw", async () => {
  const check = testUnit(BiasGuardrail, { model: decideWith({ blocks: 0.9 }) });

  const { output } = await check("Reject: too old for the team", { element: "verdict-agent" });

  expect(output).toEqual({ isBlocked: true, probability: 0.9, refusal: "The verdict was withheld for review." });
});

it("testUnit: what a model reads, and what its answer becomes", async () => {
  const contacts = testUnit([ContactPiiPolicy]);

  const { output: masked } = await contacts.mask("Mail dana@example.com");

  expect(contacts.reveal(masked)).toBe("Mail dana@example.com");
});
```

`testUnit(Interceptor, options)` (#384) — a `ToolInterceptorRunner` — runs a `@ToolInterceptor` in the frame of a call
to a tool: `beforeToolCall(Tool, input)` gives the decision (compare it with `toEqual`),
`afterToolCall(Tool, input, output)` the output the model would read, validated against the tool's
output DTO. A method the class does not have is a `TestSetupError`.

<!-- snippet-context
import { TenantContext, Tool, ToolCallDecision, ToolInterceptor, type ToolCallContext } from "@agboss/core";
import { List, Text } from "@agboss/core/dto";
import { testUnit } from "@agboss/core/testing";
import { expect, it } from "vitest";
export class CityTenantContext extends TenantContext {
  @List(Text)
  allowedCities!: string[];
}
export class CityQuery {
  @Text({ prompt: "the city" })
  city!: string;
}
export class CityJobs {
  @Text({ prompt: "the jobs" })
  listing!: string;
}
@Tool({ name: "city-jobs-tool", description: "Jobs in a city", effect: "read-only", input: CityQuery, output: CityJobs })
export class CityJobsTool {
  execute({ city }: CityQuery): Promise<CityJobs> {
    return Promise.resolve({ listing: `Engineer in ${city}` });
  }
}
@ToolInterceptor({ name: "city-scope-tool-interceptor", description: "Allowed cities only", deps: [CityTenantContext] })
export class CityScopeToolInterceptor {
  constructor(private readonly cityTenantContext: CityTenantContext) {}
  beforeAnyTool(call: ToolCallContext): ToolCallDecision {
    const city = typeof call.input === "object" && call.input !== null && "city" in call.input ? call.input.city : undefined;
    return typeof city === "string" && !this.cityTenantContext.allowedCities.includes(city)
      ? ToolCallDecision.reply(`City "${city}" is not allowed.`)
      : ToolCallDecision.allow();
  }
}
-->

```ts
it("testUnit: the decision for the tenant given", async () => {
  const scope = testUnit(CityScopeToolInterceptor, {
    tenantContext: CityTenantContext,
    tenant: { tenantId: "acme", allowedCities: ["Haifa"] },
  });

  const { output } = await scope.beforeToolCall(CityJobsTool, { city: "Eilat" });

  expect(output).toEqual(ToolCallDecision.reply('City "Eilat" is not allowed.'));
});
```

`testUnit(Memory, options)` (#395) — a `CompactionRunner` — runs one `@Memory`'s compaction on a
`CompactionInput` (`previousSummaries`, `turnsToCompact`) and gives a `CompactionResult`:
`summaries` (what readers see next — a `SummaryQueue` the latest `summaryQueueLength`, a
`SingleSummary` the new one) and `requests` (each model call's `instructions` and `input`, two when
a summary cut at `summaryMaxTokens` was asked again; none for a code compaction, whose
`compact()` runs on the runner's container). It checks the request and the plumbing; whether a fact
survives compaction is an eval case.

<!-- snippet-context
import { CompactionStrategy, Memory, Ttl, inline } from "@agboss/core";
import { replyWith, testUnit } from "@agboss/core/testing";
import { expect, it } from "vitest";
@Memory({
  name: "conversation-memory",
  description: "Summarises old turns",
  ttl: Ttl.Forever,
  turnsBetweenCompactions: 5,
  compaction: {
    strategy: CompactionStrategy.SummaryQueue,
    prompt: inline("Summarise the turns under `Turns to compact`."),
    model: "moonshotai/kimi-k2.6",
    summaryQueueLength: 10,
    summaryMaxTokens: 400,
  },
})
export class ConversationMemory {}
-->

```ts
it("testUnit: the turns reach the model, the summary joins the queue", async () => {
  const compact = testUnit(ConversationMemory, { model: replyWith("Dana: no calls before 9.") });

  const { output } = await compact({
    previousSummaries: ["Dana asked about order 7."],
    turnsToCompact: [
      { start: "chat-workflow-start", input: { text: "Never call me before 9." }, finish: "chat-workflow-finish", output: { text: "Noted." } },
    ],
  });

  expect(output.requests[0]?.input).toContain("Never call me before 9.");
  expect(output.summaries).toEqual(["Dana asked about order 7.", "Dana: no calls before 9."]);
});
```

- `testUnit` of a model router answers from `model: routeTo(Target)` (or `decideWith(…)` before a
  launch); `testUnit` of a model arbiter from `model: decideWith({ counts: 0.9 })`.
- The context levels: `{ tenantContext, tenant, executionContext, execution }` on any runner (checked
  by the classes' decorators); a class created by hand (a budget's `maxSpend()`) takes
  `testExecutionContext({ … })`.
- A tool's timeout is on `run.clock`: `await runTool.clock.advance(seconds(6))` past it gives
  `ToolTimeoutError`.

The tests `agboss create` and `agboss generate` write mirror their modules the same way — an agent's by `testAgent`, a
router's draft of `todo`s that the gate counts for nothing until it asserts, a budget's by `testUnit`:

```ts file=tests/screening/agents/skills/skills.agent.test.ts no-check: SkillsAgent is the project's own
import { testAgent } from "@agboss/core/testing";
import { expect, it } from "vitest";
import { SkillsAgent } from "../../../../src/screening/agents/skills/skills.agent.js";

it("reads the prompt it declares, with the message in it", async () => {
  const agent = await testAgent(SkillsAgent);

  const { instructions, message } = await agent.renderPrompt("Hello");

  expect(instructions).not.toBe("");
  expect(message).toContain("Hello");
  await agent.close();
});
```

```ts file=tests/screening/routers/hire/hire.router.test.ts no-check: HireRouter is the project's own
import { describe, it } from "vitest";
import { HireRouter } from "../../../../src/screening/routers/hire/hire.router.js";

// a draft (agboss generate test): todos, no assertions — the project gate calls it [test.incomplete]
describe(HireRouter.name, () => {
  it.todo("picks the route for each kind of input");
});
```

```ts file=tests/screening/budgets/execution.budget.test.ts no-check: ExecutionBudget is the project's own
import { testUnit } from "@agboss/core/testing";
import { expect, it } from "vitest";
import { ExecutionBudget } from "../../../src/screening/budgets/execution.budget.js";

it("limits what it says it limits: a spend above nothing", async () => {
  const { output } = await testUnit(ExecutionBudget).run((budget) => budget.maxSpend());

  expect(output).toBeGreaterThan(0);
});
```

## The test contract: `gates.yaml` `tests`, `[test.*]`, `generate test`

With `tests: { required: true, command: "npm test" }` in `gates.yaml` (what `agboss create` writes), `agboss gate check`
reads the source and wants, for every component the application reaches that has code of its own, a test file that
references its class and holds a test with an assertion; for a workflow a test that references it or one of its starts;
for an agent with tools, knowledge, judges, guardrails, memory, files or a structured output one that calls `testAgent`.
Declarations (`@Application`, storages, starts, endpoints, `@EvalSuite`, a zero-method guardrail or provider) need none.
`[test.missing]` = no test references it; `[test.incomplete]` = only `todo`, skipped, assertion-free or `.only` tests do;
`[test.agent-needs-test-agent]`. `npx agboss generate test --missing` writes drafts (`it.todo`) — fill in the assertions,
the draft counts for nothing until then; `npx agboss generate test <src-file>…` for given files; an existing file is never
overwritten. `npx agboss gate run <trigger>` also runs `tests.command` (exit 7 when it fails).

## Recorded runs (VCR)

<!-- snippet-context
import { ScreeningApplication } from "./src/screening.application.js";
import { HiredWorkflowFinish } from "./src/screening/workflows/screening/hired.workflow-finish.js";
import { ScreeningWorkflowStart } from "./src/screening/workflows/screening/screening.workflow-start.js";
-->

```ts
// tests/screening/workflows/screening/screening.integration.test.ts — real models once, then replayed with no key or network
import { expect } from "vitest";
import { VcrMode, testWith } from "@agboss/core/testing";

const test = testWith(ScreeningApplication, {
  vcr: { cassetteName: "screening-hire", mode: process.env.CI ? VcrMode.Replay : VcrMode.Auto },
});

test("a strong candidate is hired", async ({ app }) => {
  const result = await app.execute(ScreeningWorkflowStart, { name: "Dana", cv: "TypeScript, 6 years" });
  expect(result).toFinishWith(HiredWorkflowFinish);
});
```

`Auto` records a missing cassette (`__snapshots__/screening-hire.cassette.json` next to the test file, committed; a recording reads the provider keys of the project's `.env` and reaches its model providers' hosts only) and
replays an existing one; `Replay` (the default under `CI`) fails a call the cassette does not hold
with `CassetteMissingError` (`test.cassette-missing`); `Record` always calls the models.
`AGBOSS_VCR_MODE` (a `VcrMode` member's value) overrides every test's own mode for one run.
Under `CI` no test records against real models (#839): a mode that would — `Record`,
`RecordStale`, or `Auto` with no cassette, set by `vcr.mode` or `AGBOSS_VCR_MODE` — fails the test
app's start with `[vcr.record-in-ci]` (a `TestSetupError` naming where the mode came from, `CI` and
the remedy), before any model is asked; a CI job that records on purpose sets
`AGBOSS_VCR_RECORD_IN_CI=1` (or `true`; any other value is no opt-in).
Recording goes through the application's model providers as `createApp` builds them — a transport
provider (`complete`, #385) too, created by the test app's container with its hooks (#439) — so an
offline transport records a cassette with no key: `AGBOSS_VCR_MODE=record npx vitest run
tests/desk-cassette.test.ts` in `examples/flow-patterns`. A replay never creates a provider.

**Stale cassettes.** A cassette (version 2) keeps, with every call, its component and that
component's `promptHash` / `schemaHash` (the join keys of `npx agboss describe --json`). A replay
of a component whose prompt or schema changed since — an agent, a model router, and every other
component that calls a model (a model judge by the `output` it judges, a guardrail, an arbiter, a
compaction, a reply interpreter, a PII policy that detects with a model) — or that the application
no longer has, fails with `StaleCassetteError` (`vcr.stale-cassette`: `file`, `component`, `changes`
— `CassetteChange.Prompt`, `Schema`, `Removed`), naming the command that fixes it.
`VcrMode.RecordStale` replays the rest and records only the stale components' calls anew (a model
key needed for those only): `AGBOSS_VCR_MODE=record-stale npm test`. `npx agboss gate check`
finds the same without running a test (`[vcr.stale-cassette]`, exit 3). A version 1 cassette (no
hashes) is no longer read (`CassetteMissingError`; `check --cassettes` lists it as unreadable):
re-record it with `AGBOSS_VCR_MODE=record npm test`.

Selective updates (#1622): `VcrMode.UpdateMissing` (`AGBOSS_VCR_MODE=update-missing`) replays every
recording of an unchanged component, keeps all the recordings a run does not visit (safe under `vitest -t`
on a shared cassette) and records only requests it has none for; a stale component is a `StaleCassetteError`
unless targeted. `vcr: { cassetteName, targets: [RefundAgent] }` or `AGBOSS_VCR_TARGETS=refund-agent,triage-router`
(class or kebab-case name) record only those components anew, hashes changed or not, and replay the rest at `$0`
(`[vcr.unknown-target]`, `[vcr.targets-with-replay]` with `AGBOSS_VCR_MODE=replay`). Both are recordings: refused under
`CI` (`[vcr.record-in-ci]`) unless `AGBOSS_VCR_RECORD_IN_CI=1`. A cassette is written in a canonical order (key, kind,
request), so `.inParallel` / `.forEachItem` completion order never changes the file. New interactions keep an optional
`requestSummary` (version stays 2); `CassetteMissingError.cassetteDiff` / `StaleCassetteError.cassetteDiff`
(`{ file, key, kind, recordedForKey, closestMatchIndex?, differences: [{ path, recorded, actual }] }`) and the message
name the closest recording's changed fields (`messages[1].content`, `tools`, `model`).

Channels at `$0` (#1622): `testWith(App, { simulateChannels: true | [Channel or Target classes] })` replaces the
application's `@Channel` classes with in-memory ones that keep their metadata and drop their `deps` (no vendor client is
built); the `channelSimulator` fixture reads the cards (`cards`, `openCards`, `openCardFor(Target)`, `cardsFor`) and acts
(`decide`, `reply` through the real interpreter and `permitAnswer`, `reassign`, `setTimeout`, `advanceToReminder`,
`advancePastDeadline` on the target's working calendar, `enqueuePoll`); `ChannelSimulator.for(Target, { ttl })` in `services`
simulates one target. A closed or replaced card is `test.simulated-card-closed`.

## The testing loops: the order to work in

Work from the cheapest loop outwards; a later loop never replaces an earlier one.

**Loop 0 — static, $0, after every change.** `npx agboss check` (assembly rules, generated types,
prompts, process variables — all problems at once as `[rule.code]` lines, fix every one) and `npx agboss
describe` (the flow as assembled, each node's inputs and producers, models and limits). `check` also
assembles every `eval-suites/*.eval-suite.ts` of the application (its rules and its cases' values,
`eval-suites` in its list of checks) — no model is called. No test runs before `check` prints `ok:`.
With recorded cassettes, `npx agboss gate check` too: a prompt or schema changed since a
recording is `[vcr.stale-cassette]`. An application that calls or serves others over A2A or MCP
runs `npx agboss check --against snapshots/` too, with its neighbours' `agboss describe --json`
outputs saved there (files or folders, read from disk — no network): a consumed contract whose
target is gone is `[federation.missing-target]`, one whose export no longer accepts what it sends
or gives what it reads is `[federation.incompatible-schema]` (compared structurally, field by field),
each naming its blast radius — the consumer's workflows and tools that use it. Its own earlier
snapshot among them checks that a changed export got a new version
(`[federation.version-not-bumped]`, an error under `language: { warnings: error }`).

**Loop 1 — the harness, $0, every commit (`npm test`).**

1. The unit runners first, one component on its own: `testUnit`,
   `testUnit`,
   `testUnit` (below).
2. Then the whole application: `testWith(App)` with `mockModel(X).thenReturn(…)` scripts, or a
   recorded cassette (VCR) for real answers replayed with no key or network.
3. Assert the path and the finish (`toFollowPath`, `toFinishWith`) and **trajectory invariants**
   through `result.toolCalls` — which tools ran, with what input, how each ended — written so they
   hold whatever the order of the calls, never on the position of a step:
   `expect(result).toHaveCalledTools([GetOrderTool, CheckPolicyTool])` (each at least once),
   `expect(result).not.toHaveCalledTools([DeleteOrderTool])` (none of them),
   `expect(result).toHaveToolCallMatching(RefundTool, (input) => input.amountCents <= 10_000)` (a
   partial of the input or a check of it), and `toolCallsOf(Tool, result.toolCalls)` with filters on
   `status` for the rest.
4. Script the model's mistakes too — `callToolWithInvalidArguments`, `callToolWithTruncatedArguments`,
   `replyWithInvalidAnswer` — and assert the retry: the call recorded `InvalidArguments`, the next
   one's `step.validationAttempts`, or `rejects.toFailWith(StepError.AgentAnswerInvalid, …)` after the
   third invalid answer.
5. **A stale cassette** (`StaleCassetteError`, `[vcr.stale-cassette]`: a component's prompt or
   schema hash changed since it was recorded): never edit a cassette by hand — re-record its stale
   interactions with `AGBOSS_VCR_MODE=record-stale npm test`, review the new answers in the diff,
   then run the evals (the section below): the re-recorded answers are new model behaviour.
6. The loops on a live model come next: an eval suite (the section below) runs the same trajectory
   invariants first, then code judges, then model judges — its cascade and the pass@k rule are
   there.

**Loops 2 and 3 — evals on a live model, paid, before a merge and on a schedule.**

1. Loop 2: `npx agboss eval run --suite <name> --runs <k> --report <run.json>` — every
   case k times on the real application (its services and fixtures), the cascade
   per run: free trajectory invariants → code `@Judge` → model `@Judge`. Read pass@k and pass^k
   per case; a case marked `unstable` (pass@k without pass^k) goes to deterministic code, not to a
   longer prompt. Add `--html <report.html>` to read the run in a browser: one self-contained page
   with the summary, the unstable cases and an attempt dot per run, each opening that run's checks
   and its timeline (every step's model calls, tool calls, guardrails and judges). An unstable case
   names the node where its attempts part ways: that node — same input, another choice — is the one
   to make deterministic.
2. Loop 3: the same run on `main` gives the run artifact (`--report`), kept as the reference the
   next runs are read against. `npx agboss eval show <run.json> --html <report.html>` renders a saved
   artifact again — in CI, from the artifact a run already made, without a second model bill. A
   branch runs `npx agboss eval run --suite <name> --runs <k> --mode stability` — each case against the same case in the
   suite's baseline (`eval-suites/baselines/<suite>.baseline.json`, written on `main` by `--save-baseline`), exit 5 (`eval.regressed`)
   only when a case stable there (pass^k) is not now. A case that flapped on `main` too is
   quarantined (`CaseComparison.FlakyOnBaseline`), never a failure: move it to deterministic code.
3. Before trusting a model `@Judge` in the cascade, calibrate it: people label the runs of an
   artifact in `eval/labels/<suite>.jsonl`, and `npx agboss eval calibrate --report <run.json>` gives
   Cohen's κ between the judge and each labeler (and between labelers). A low κ with the judge
   passing what people fail: fix the judge (its prompt, or a code judge for what can be checked by
   code) before reading its pass rates.
4. Then the run under failures: `npx agboss eval run --suite <name> --runs <k> --chaos 0.2
--chaos-seed 7` injects 429s, timeouts and truncated answers into a fifth of the model calls — a
   case that passes without chaos and fails with it needs a `retryPolicy` on its provider, an
   `.onError` side path, or an undo (`compensateWith`) — never a longer prompt.
5. Then the run under rewordings: `npx agboss eval run --suite <name> --metamorphic` runs each
   case's `variants` too — a case whose rewording calls other tools (or misses a required call)
   depends on the wording: tighten the tool descriptions or move the choice to a code `@Router`.

## Eval suites: `@EvalSuite` (`@agboss/core/eval`)

The loops before it (the section above) are free; a suite is the first one that spends money —
reach it only once Loop 0 and Loop 1 are green.

An eval suite declares what a live-model run must do, case by case: one class per file in
`eval-suites/<name>.eval-suite.ts`, its `name` ending with `-eval-suite` and its class with
`EvalSuite`. The entry `@agboss/core/eval` holds the decorator and the builders only — nothing runs at
import. A case is one thread: `history` (past turns written into it, not run — what memory and its
compaction read), then `turns` run in order through the suite's `start`; the checks judge the last
turn. Every value is typed: a turn by the start's input, `tenant` / `execution` by the application's
context classes (required where it declares its own, as at `app.execute`), `toolCall` / `toolInvariant`
by the tool's input DTO, a past turn by its start's input and its finish's output.

```ts file=src/screening/eval-suites/screening.eval-suite.ts
import {
  EvalCascade,
  EvalSuite,
  evalCase,
  pastTurn,
  sameDecision,
  toolCall,
  toolInvariant,
  turn,
  variant,
} from "@agboss/core/eval";
import { HireSavedJudge } from "../judges/hire-saved/hire-saved.judge.js";
import { ReasonedVerdictJudge } from "../judges/reasoned-verdict/reasoned-verdict.judge.js";
import { CandidateArchiveTool } from "../tools/candidate-archive.tool.js";
import { HiredWorkflowFinish } from "../workflows/screening/hired.workflow-finish.js";
import { ScreeningWorkflowStart } from "../workflows/screening/screening.workflow-start.js";

@EvalSuite({
  name: "screening-eval-suite",
  description: "Strong candidates are hired, the archive is looked up once",
  start: ScreeningWorkflowStart,
  // the cases' `tools` run first: deterministic, $0; then the judges in order
  judges: [
    HireSavedJudge, // a code judge: deterministic, $0
    ReasonedVerdictJudge, // a model judge: paid, runs only if the checks above passed
  ],
  cascade: EvalCascade.StopAtFirstFailure, // optional: this is the default
  cases: [
    evalCase({
      name: "strong-candidate-hired",
      tenant: { tenantId: "eval-acme" },
      turns: [turn({ name: "Dana", cv: "TypeScript, 6 years" })],
      tools: {
        required: [toolCall(CandidateArchiveTool, { name: "Dana" })],
        invariants: [toolInvariant(CandidateArchiveTool, (input) => input.name !== "")],
      },
    }),
    evalCase({
      name: "second-application",
      history: [
        pastTurn({
          start: ScreeningWorkflowStart,
          input: { name: "Ben", cv: "Go, 2 years" },
          finish: HiredWorkflowFinish,
          output: { hireId: "hire-ben-1" },
        }),
      ],
      turns: [turn({ name: "Ben", cv: "Go, 4 years" })],
      variants: [variant({ name: "Ben", cv: "Four years of Go" }, sameDecision())], // a rewording keeps the decision
    }),
  ],
})
export class ScreeningEvalSuite {}
```

- **The cascade order is a declaration, not a convention:** free trajectory invariants first
  (a case's `tools`), then code judges (`@Judge({ })`), then model
  judges (`@Judge({ model })`) — with `EvalCascade.StopAtFirstFailure` a paid judge runs only on a
  run the free checks passed; the rest are `CheckStatus.Skipped`, and a skipped check fails the run.
  `EvalCascade.RunAll` runs every check whatever came before.
- **pass@k high, pass^k low** (a case solved at least once in k runs, but not every time): do not
  grow the prompt. Propose moving the check into deterministic code — a `@ToolInterceptor`, a code
  `@InputGuardrail` / `@OutputGuardrail` with no `prompt`, `threshold` or `model` (a code guardrail), `DecidedBy.Code` on a
  `@Router` or an `@Arbiter`, or an `@Action`.
- An eval judge judges the output of the finish the run ended at: its `output` is a finish's
  `output` the start reaches (one value, never a list) — else `[eval.judge-wrong-output]`. A case's
  own `judges: [X]` run after the suite's.
- Assembled on its application before anything runs, every violation at once:
  `[name.kind-suffix]`, `[eval.unknown-start]` (the start is not one of the application's),
  `[eval.duplicate-case]` (case names key reports and baselines), `[eval.judge-wrong-output]`, the
  judges' own `[judge.*]` rules; then the cases' values — `ConfigError.EvalCase`
  (`eval.case-invalid`, each issue as `case "x": tenant.plan — reason`, never a value).

## Running a suite: `agboss eval run`

```
npx agboss eval run --suite screening-eval-suite --runs 3 --mode stability --report .artifacts/eval/main.json
```

- The application is built as `createApp` builds it: the
  suite is assembled first (its rules, then its cases' values — `eval.case-invalid`, exit 3), then
  every case runs up to `--runs` times (the suite's `runs`, else 1; 3 with `--mode stability`), one run after the other, each on a thread of its own.
  `--suite` names the suite by its full name; with one suite in the application it may be left out
  (several and none named, or an unknown name → `eval.unknown-suite`, exit 2, the suites listed).
- A run: the case's `history` written into its thread (no model call), its `turns` through
  `app.execute` with the case's `tenant` / `execution` (validated as there), then the checks on the
  last turn, in order. the `tools` check reads `result.toolCalls`: a `required` tool needs a call
  the tool ran (succeeded, failed or timed out) with the partial's arguments; a `forbidden` one any
  call at all; an invariant holds on every call with checked arguments.
- A judge runs in the frame of the case's last execution, created by the application's container:
  its services, `ExecutionContext` (that execution's id and thread) and the project's
  `TenantContext` / execution fields with the case's values. It gets the finish's output as its
  DTO and the last turn's `toolCalls`. A run that ended at a finish the judge does not judge (or at
  none: a pause) fails that check. A model judge's calls go through the application's models,
  counted in its application budgets.
- A turn that fails (or an earlier one that pauses) ends the run: `error: { code, message }`, no
  checks, the run failed.
- A run passes when every check that ran passed; a skipped check fails the run. Per case **pass@k**
  = at least one of the k planned runs passed, **pass^k** = every planned run ran and passed; a case
  with passes and failures is printed `unstable` (`isUnstable` in the artifact).
- Isolated attempts (#884): every run of a case and every variant runs on its own instance with in-memory stores (the durable `@DatabaseStorage` / `@ClusterStorage` are never opened; `@ObjectStorage` becomes `InMemoryObjectDriver`), provider rate limits shared by the suite; `EvalAttempt` is `{ case, run, variant?, workerId, attemptId }`; `maxSpendUsd` / `maxTokens` stop the run (`EvalStopReason.BudgetExceeded`, `budget` in the artifact); `isolateAttempts: false` shares one instance.
- Two modes (#864): `--mode fast-gate` (default) stops a case at its first failed run — the runs left
  are **skipped** (never a pass or a failure), so are the variants of a failed case, and pass@k is
  `"unknown"` when none passed; `--mode stability` runs every planned run and variant (k defaults to
  3, variants on unless `--no-metamorphic`). A case reports `planned`, `executed`, `passed`,
  `failed`, `skipped` and `stopReason` apart. pass@k and pass^k are both `EvalPassOutcome`
  (`boolean | "unknown"`): after a failure pass^k is `false`; a budget stop (`--max-spend`) with no failure
  leaves pass^k `"unknown"` and pass@k `true` (a run passed) or `"unknown"`; a comparison never reads
  `Regressed` or `Improved` from an `"unknown"`. `@EvalSuite({ runs })` is a whole number from 1 (`[eval.runs-invalid]`).
- It prints one row per case — `pass@3 pass^3 runs first failure` (`✓✗✓`, `run 2: trajectory: …`)
  — and the totals (`pass@3 3/3 · pass^3 2/3 · unstable 1 · judge calls 8 (1 skipped by the
cascade) · spent $0.3120`). `--report <run.json>` writes the run artifact — `kind:
"agboss.eval-run"`, `schemaVersion`, the suite, the workflow and its `configHash`, `runs`,
  `cascade`, each case's `caseHash`, `passed` / `runs`, `passAtK`, `passHatK`, `isUnstable` and
  `runResults` (each run's `executionId`, `finish`, `checks` with `status`, `reason`, `skippedBy`,
  `metrics`, `spentUsd`), `summary`, `spend`; `--json` carries the same as the envelope's `result`.
  `schemaVersion` 2 (#397 PR 2) adds each run's `trace` (`EvalExecutionTrace`: the last turn's steps
  — `EvalStepTrace` with `inputHash`, model calls, tool calls, guardrail decisions, judge verdicts —
  handled errors, pauses, undo actions, children, the output; masked by the application's PII
  policies like the record) and each case's `expectation` (`EvalCaseExpectation`); a version 1
  artifact is still read.
- The exit code says whether the suite ran (0), not how well it did.
- `--html <report.html>` writes the run as one self-contained HTML page (no request: inline style
  and script; light and dark; phone width): header, summary (pass@k, pass^k, cases, attempts,
  spend), against the baseline (a run made with `--baseline`: regressions first, every case's
  verdict), unstable cases (each with the node where its attempts part ways — the first step whose
  node, input, decisions or tool calls differ), every case with its expectation and an attempt dot
  per run — passed, failed, error, limit — each opening that run's execution, error, checks and
  timeline. It shows only what the artifact holds; one value is cut at 2,000 characters on the page,
  and a page above 16 MB leaves out the timelines of cases with pass^k, then all (the CLI line says so).
- `npx agboss eval ui [--dir .agboss/eval] [--port 4317]` serves a folder of run artifacts on
  127.0.0.1, read-only, behind the token it prints (open the printed URL): the runs newest first, each
  case's attempt dots, each run's report page. It runs nothing; Ctrl+C stops it. A `schemaVersion` 3
  artifact names what it ran on — `profile`, `agbossVersion`, `models` (`EvalModelUse`: each agent's
  and model router's model and provider), `piiPolicies` — shown in the page's header; a version 4
  one each run's `tenantId` (#397 PR 5b).
- Labelling there (#397 PR 4): each run's page has a form per judge verdict — passed / failed, a
  1–4 score (optional), failure tags from `eval/failure-taxonomy.yaml` (`tags: [{ tag, description
}]`, kebab-case, the only tags allowed), a note, who labels (`--labeler`) — saved to
  `eval/labels/<suite>.jsonl` (`--labels-dir`), exactly what `npx agboss eval calibrate` reads; the
  page's calibration (κ per pair of raters, confusion, disagreements) is recomputed on every load.
  Label disagreements first: they are where a judge needs a better rubric or deterministic code.
- Drafts there (#870): each run has "Save as draft" — what the run observed (its tool calls, the router's
  route, its answer; no input: the artifact keeps none) written into the suite's
  `<suite>.eval-drafts.json` beside its file, under the name you give. A draft gates nothing and is no case: you
  write it into the suite's `cases` yourself (the machine path is `casesFrom`) and sign it with
  `npx agboss eval approve --case <name>`. It reads no execution history. The file is written whole and
  atomically, only if it is still the one the page was made from (else 409: reload), never over a draft of
  the same name (409), never over a file that is no drafts file.
  `npx agboss eval show <run.json> [--html <report.html>]` reads a saved artifact back: the table,
  and the same page; it runs nothing.
- `--profile <name>` runs the suite on the application's profiles (`src/config/<name>.config.*`; `a,b` layers them); the case's `history` turns
  are kept `ExecutionRecordStatus.Written` — turns of their thread, never a run that `npx agboss eval
mine-traces` mines.

### Against a baseline: the suite's own, `--baseline <file>`, `--no-baseline`, `--save-baseline [<file>]`, `--all`, the limits

```
npx agboss eval run --suite screening-eval-suite --runs 3 --mode stability --save-baseline   # on main
npx agboss eval run --suite screening-eval-suite --runs 3 --mode stability                    # a branch: gated
npx agboss eval run --all --concurrency 4 --max-spend 25 --max-tokens 5000000
```

- A suite's baseline is `eval-suites/baselines/<suite>[.<profile>].baseline.json` (`--baseline-dir <dir>` names another folder). When it exists, `eval run` compares with it and gates the run by default (a regression is exit 5); `--no-baseline` skips it. There is no `--fail-on-regression`.
- `--save-baseline [<file.json>]` writes a compact, timestamp-free, git-diff-friendly baseline (`kind: "agboss.eval-baseline"`, `schemaVersion: 3`) to the file given, else the suite's own place: two sections, `core` and `full`, each with the surface hashes it was measured against, its cases (`caseId`, `caseHash`, `tier`, `cohorts`, `planned`, `executed`, `passed`, `passAtK`, `passHatK`, `flaky`, `metrics`) and its anchor; `--tier core --save-baseline` writes the `core` section and leaves `full` as it was (`pendingRescore` once the suite's policy or a judge moved). Full run artifacts (`--report`) stay in gitignored `.agboss/eval/`. Saving is refused for a run cut short (exit 8), a failing case (`eval.baseline-broken`, 5), surfaces the ledger holds against (`eval.baseline-unsigned`, 7), a baseline worse than the signed one past the `ratchetNoiseFloor` (`eval.baseline-loosened`, 7) and an expired waiver (`eval.waiver-expired`, 7). It refuses a run cut short by a limit (`eval.budget-exceeded`, exit 8) and a run with a case that did not pass every run (`eval.baseline-broken`, exit 5).
- A case has a `tier` (`EvalTier.Core` default, `EvalTier.Full`; `--tier core|full`), `tags` and `isInvariant`; a suite may declare `slices` (`{ region: "input.region" }`), `sliceTolerance`, `pareto` (`maxCostDelta` with its `maxTokenDelta` twin, `maxLatencyDelta`, `maxRetryRate`) and `ratchetNoiseFloor`: against a baseline a cohort that fell past its tolerance (`eval.slice-regressed`) or a budget that is over (`eval.pareto-regressed`) is exit 5 too.
- `--all` runs every suite on one build of the application (`--report <dir>` / `--html <dir>` then name folders; `--save-baseline` saves every suite or none), `--concurrency <n>` runs up to n cases at once on workers `worker-1` … (not with `--chaos`), `--max-spend <usd>` / `--max-tokens <n>` (tokens of the turns, the model judges and the variants alike) end the whole run when reached: the runs left are skipped, pass@k and pass^k `"unknown"`, exit 8 (`eval.budget-exceeded`), nothing saved.
- **A change of what is right is signed under an intent change (#1449).** `expected`, `expectedStatus`, `expectedError`, `tools`, a turn's pauses, `retrieval`, `judges`, `variants`, tags and cohorts, a suite's `runs`, Pareto budgets, slices and thresholds, and retiring a case or a suite are signed only with `--intent <workflow>/<id>`: an intent change (`eval-suites/intent-changes/<workflow>/<id>.intent.yaml`: `id`, `workflow`, `statement`, `scope: { cohorts, nodes? }`, `evidence`, `supersedes?`; no `status`) that a person signed, that is not retired, whose scope covers the cohorts the case had when the base branch signed it, and that names no invariant. The kind of a change is read from the parts that moved, never from `--kind`: `agboss eval approve --kind structural` on an expectation is refused (`eval.intent-required`), and `agboss gate check` finds one signed that way (`[eval.intent-required]`, `[eval.intent-not-approved]`, `[eval.intent-scope]`, `[eval.intent-edited]`). An agent writes a draft (or `eval mine-traces --propose-intents` does) and a person signs it; nothing an agent can do makes its own regression an "intended change". An invariant case (`isInvariant: true`, a `security`/`invariant` tag) is never rewritten or retired (`[eval.intent-covers-invariant]`). A failed approved case carries `attribution` in `--report` (`RegressionDetected`, `against-rewritten-expectation`, `unsigned-rewrite`, `suspected-provider-drift`, `inconclusive`, `judge-unreliable`), and `intentDriftSuspected` when a draft intent change covers its cohort: a note, never a verdict.
- A case that is meant to fail says `expectedError: StepError.PauseExpired` (or the code, `"step.pause-expired"`): it passes when its last turn ends in exactly that error, anything else is `execution.error-mismatch`; never with `expectedStatus`. `agboss eval approve --baseline <suite> --until <date> --reason <text> --key <path>` signs a time-boxed waiver of a baseline (the anchor's metrics are recorded).
- `--replay-unchanged` (#863) takes a whole run of a case of a suite of one node and a model `@Judge`'s verdict from `.agboss/eval-cache/` when everything it rests on is unchanged — the node's source closure, prompt, model and the transport endpoint of every fallback hop, tools, `@Rag` data (`@Rag({ version })` or `fingerprint()`), the `@agboss/core` version, lockfile and `tsconfig`, the case, the run's index (`1..k` are `k` samples, never one reused) and, for a judge, everything it was shown. What cannot be pinned (a `@Rag` with neither, an incomplete closure, no lockfile) runs live and says why in `eval plan --json` / the run's `replay.decisions`; a replayed run says `isReplayed` and spends nothing. A person's own run reads it for `eval.replayCacheTtl` (24h default); `protected` only by policy; a pull request only from an attested cache; a release, a schedule and a holdout run never; `--no-replay-cache` turns it off. `agboss eval status` says where the evaluation stands (versions, suites and their baselines' freshness, what waits, the cache, the next command); `[eval.cache-tracked-in-git]` fails `gate check` while git tracks a file of `.agboss/eval-cache/`.
- `--affected [<base-ref>]` runs only the suites a change can have touched (it implies `--all`): a suite is skipped only when its baseline (on disk, or as `<base-ref>` has it) holds — the same surfaces, the same `@agboss/core`, lockfile digest and project policy (a tsconfig change moves it: every suite runs), for a workflow suite the same application identity, and the analyzer saw all the code (a dynamic `import()` with a computed argument, or a component it does not reach, runs the suite); a protected, release or schedule gate ignores it. `npx agboss eval plan [--suite | --all | --affected [<base-ref>]] [--tier] [--mode] [--runs] [--json]` shows the same decision and the runs, variants, model judge calls and baseline-priced spend at $0 (`agboss.eval-plan`).
- `npx agboss eval coverage [--suite <name> | --workflow <name> | --all] [--baseline-dir <dir> | --reports <glob>] [--no-blind-nodes] [--html <file>] [--json]` (#867) unions the workflow suites and the suites of one node over the workflow graph, at $0 and with no key, from the ledger and the suites' baselines (or the run artifacts `--reports` names). Per node: declared (approved / draft / stale / retired cases), live visits, asserted (checks that ran, attributed to the node: all of a node suite's, the tool expectations of a workflow suite's), replayed visits — apart, never added — spend, tokens, p50/p95 visit time, retry shares and cohort pass rates; `pass@k` of a case cut short is `"unknown"`. A node is `verified` only by an approved case that ran it live with a check on it; a draft, stale or retired case or a replayed visit never counts. `--no-blind-nodes` exits 7 `eval.blind-nodes` while a node of the selection is not verified; a router branch no approved case expects or no approved run took is `unresolved`. `--json` is `agboss.eval-coverage`; `--html` and `agboss eval ui` (`/coverage`) show it.
- The baseline passed to `--baseline` is either a compact baseline snapshot (`--save-baseline`) or a full run artifact (`--report` of a run of `main`; its type `EvalRunReport`, public in
  `@agboss/core/eval` with `EVAL_RUN_KIND` and `EVAL_RUN_SCHEMA_VERSION`), read before anything runs: another
  `kind`, another `schemaVersion`, a missing field (`eval.run-invalid`), no file
  (`eval.run-not-found`) or a run of another suite (`eval.run-invalid`) — exit 2.
- Each case is compared by name — `CaseComparison`: `Regressed` (pass^k on the baseline, not now),
  `Improved` (every planned run failed there — never an `"unknown"` pass@k — and pass@k now), `Unchanged`, `FlakyOnBaseline` (pass@k without pass^k on
  the baseline: quarantined), `New`, `Removed`, `Changed` (another `caseHash`: the case, its tools'
  expectations, its judges, the suite's checks or cascade changed — not compared).
- It prints `case baseline candidate verdict` (`3/3 1/3 regressed`, `flaky-on-baseline
(quarantined)`, `changed (not compared)`) and the counts (`1 regressed · 1 quarantined · 1
unchanged`); the artifact and `--json` gain `baseline` (`EvalRunComparison`: the file, its
  `configHash`, `startedAt`, `runs`, each case's verdict with both sides' passes, `regressed`).
- A regression is exit 5 (`quality`, `eval.regressed`: `1 case regressed
against eval-suites/baselines/screening-eval-suite.baseline.json: refund-within-policy`).
- **A regression is told from a suspected provider drift (#866).** When a case regressed, `baseline` carries `drift` (`EvalDriftAssessment`): `kind` is `DriftClassification.SuspectedProviderDrift` (`suspected-provider-drift`: what the run ran on is unchanged and the candidate's 95 % Wilson interval of `passed / executed` lies wholly under the baseline's, or two or more regressed suites of `--all` call the same `provider/model`), `Inconclusive` (too few executed runs — fewer than `driftMinSamples`, default and minimum 5, on either side — overlapping intervals, or a judge that is not reliable) or `RegressionDetected` (what it ran on changed); never a confirmed drift. It carries `sampleCount`, `confidenceLevel: 0.95`, `intervals`, `reason`, `correlatedProviders` and `unpinnedDependencies` (`model-alias`, `rag`, `live-tool`, `live-mcp`, `live-a2a`, `live-action`, `live-channel`: the other explanations still open). It changes no exit code (a regression stays 5). `FailureAttribution.SuspectedProviderDrift` / `FailureAttribution.Inconclusive` are the same finding on a failed approved case with its manifest unchanged. `@EvalSuite({ driftMinSamples })` raises the minimum (`[eval.drift-min-samples-invalid]`).

### Calibrating a judge: `npx agboss eval calibrate`

```
npx agboss eval calibrate --report main.json        # labels from eval/labels/<suite>.jsonl
npx agboss eval calibrate --report main.json --labels labels/refunds.jsonl
```

- A label is one JSON line (`EvalLabel`, public in `@agboss/core/eval`): `{ "runId": "refund-within-policy#2",
"executionId": "…", "judge": "answer-grounded-judge", "labeler": "anna", "passed": false,
"score": 2, "failureTags": ["invents-fee"], "note": "…" }` — `runId` is the case and its run as the
  artifact numbers them (`<case>#<run>`), `executionId` the run's last execution (the one its judges
  judged, `executionId` in the artifact). `passed` is what κ reads; `score` (1–4, optional) only feeds
  the scores view; `failureTags` is required (`[]` for none).
- Per judge (`EvalJudgeCalibration`): `n` (labelled runs), pairwise Cohen's κ — the judge with each
  labeler, then every two labelers on the runs both labelled (`κ=—` when one rater gave one verdict
  only) —, a confusion matrix per labeler, every disagreement (run, labeler, the judge's metrics,
  tags, note), and the rubric: each key of the judge's `metrics` over the disagreements and the
  agreements (a text or flag by value, a number by its mean on each side) — which measure goes with
  the judge being wrong.
- Labels of executions the artifact does not have (the file grows over many runs) or of a skipped
  judge are counted as unmatched, never an error; a malformed line, a second label of one run by one
  labeler for one judge, or a `runId` that is not its execution's run → `eval.labels-invalid`, exit 2.
  It reads two files and runs nothing; `--json` carries the calibration (`EvalCalibration`).

### Under failures: `--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]`

```
npx agboss eval run --suite screening-eval-suite --runs 3 --chaos 0.2 --chaos-seed 7
npx agboss eval run --suite screening-eval-suite --chaos 0.2 --chaos-seed 7 --chaos-failures rate-limited,timeout
```

- `ChaosFailure` (`@agboss/core/eval`, a set of its own — never a `ModelFailure`): `RateLimited`
  (`rate-limited`: a 429), `Timeout` (`timeout`), `TruncatedResponse` (`truncated-response`: the answer
  cut at its token limit — `finish_reason: "length"`, its text and its tool calls' arguments cut
  short). `--chaos-failures` defaults to all three.
- Injected at the provider's HTTP client (its `POST`s; the model lists read at start are never touched)
  and at a transport's `complete()`, below the attempt runner: the provider's `retryPolicy`, its rate
  limit's 429 pause and its breaker see each failure as the provider's own; a failure no retry
  absorbs fails the step — its `.onError` side path runs, and its undo actions (#340) with it.
- The rate (above 0, at most 1) and the seed (a whole number) come together (`usage.missing-option`
  otherwise; a bad value is `usage.option-value`): one seed, one sequence of failures — a chaos run can
  be repeated. Chaos runs on the real budgets: retried calls are paid as usual.
- It prints `chaos: rate 0.2, seed 7 — 5 of 31 model calls failed on purpose (rate-limited 2, timeout
2, truncated-response 1)`; the artifact (and `--json`) gains `chaos` (`EvalRunChaos`: the rate, the
  seed, the failures, `calls` seen, `injected` by kind). Chaos belongs to `eval run` only: there is
  no `createApp` option for it.

### Under rewordings: `--metamorphic`

```
npx agboss eval run --suite screening-eval-suite --runs 3 --metamorphic
```

- Each `variants` entry of a case is its last turn reworded or changed (typed by the start's input
  like a turn) with the relation its run must have to the case's own: `variant(input, relation)`,
  relation one of `sameRoute()`, `sameDecision()`, `mustClarify()`, `expectedRoute(Node)`,
  `expectedFinish(Finish)`, `customRelation((base, variant) => true | "reason")` (#862) — a
  paraphrase keeps the decision, a threshold-crossing counterfactual changes it on purpose; nothing is
  assumed. With `--metamorphic` every run of the case runs each variant too, on a thread of its own:
  the case's `history` written, its earlier turns run, then the variant in place of the last turn.
- The check `metamorphic` comes after the suite's checks and the case's judges, under the cascade
  (`StopAtFirstFailure`: skipped once one failed — no variant runs, nothing more is spent). It passes
  when every variant's run has its relation, else it fails with each reason (names, never values) —
  `variant 1 ends at lookup-finish, not hand-over-finish (expected-finish)`. `metrics: { variants: n }`;
  the variants' spend is the run's. A case without `variants` gets no such check. Each run keeps its
  non-gating `observed` (status, finish, route, tools).
- `@EvalSuite({ target: SomeAgent | SomeRouter, cases })` (#862) runs one node alone, no workflow, no
  store: `given: { tools, mcp, rag, a2a, now }` answers its boundaries (`toolEvalMode` `Mock` default,
  `Cassette` with `toolCassette`, `Sandbox` with `sandbox` services, `Live` — repeats only of
  read-only tools), `expected: { route | output }`, `modelCassette` for its model, suite-level
  `tenant` / `execution` defaults; no judges yet; `eval-suites/` at the project root is found too.
  `agboss eval seed` (#870) writes `<suite>.eval-drafts.json` beside such a suite at $0: drafts of what
  a VCR cassette observed (no expectation, no input) and DTO-bound structural inputs — never cases;
  a route no run reaches is `unresolved`, with no draft.
- The artifact (and `--json`) says `metamorphic: true`; the case's `caseHash` covers its variants
  only then, so a run with the flag is `Changed` against a baseline without it — never `Regressed`.
  The check is no judge: calibration and the judge counts leave it out.

### A case from a kept execution: `generate eval-case`

```
npx agboss generate eval-case refund-from-prod --suite refunds-eval-suite --from-execution <executionId> [--tenant <id>] [--dry-run]
```

- Reads the execution from the application's history (`@Application({ retention: { executionRecords } })`,
  reference 09) — runs nothing, calls no model — and adds one `evalCase({ … })` to the suite's
  `cases`: its start's input as the case's one `turn(…)`, its tenant and execution values (none for
  the default tenant without fields), the thread's earlier **finished** turns as `history:
[pastTurn({ start, input, finish, output })]` (oldest first), and the tool calls it ran (succeeded,
  failed or timed out — not declined or blocked), each tool with the same arguments once, as
  `tools: { required: [toolCall(Tool, input)] }`. The classes it names are imported into the
  suite's file (merged into an import of the same module), with `pastTurn` / `toolCall` / `turn`.
- Values are the history's: **masked** as it keeps them (`<email>`, tokens), so read the case and
  replace what a turn needs real before you run it; then tighten `required` to the partials that
  matter and add `forbidden` / `invariants` / judges by hand.
- `--suite` is optional when the application has one suite; the suite's `start` must be the
  execution's (`[eval.case-start-mismatch]`). An id two tenants kept needs `--tenant`
  (`records.ambiguous-execution`, exit 2); an unknown one is `records.not-found` (3); an application
  that keeps nothing `records.not-kept` (3); a case name the suite already has exit 4. A tool the
  project has no class for is left out and named in the notes.
- `npx agboss check` afterwards: the new case is assembled with the suite (`eval.case-invalid` for
  a value that no longer fits).

## Evals on real traffic

```
npx agboss eval mine-traces --tenant <id> --promote-drafts   # kept executions → draft cases, at $0
npx agboss eval score-traces --suite <name> --tenant <id>   # kept executions scored by the suite's checks, no model re-run; a model judge only under --max-spend, through the Judge Gate
npx agboss eval run --suite <name> --profile cheaper --report cheaper.run.json   # a profile's run, against the suite
```

- `agboss golden`, `replay`, `compare` and `eval score` are gone (#863): real traffic becomes draft cases
  (`eval mine-traces`, `eval ui`'s "save as golden case") that a person signs, and profiles are compared by
  running the suite under each (`eval run --profile`; from code `compareEvalSuite`, `@agboss/core/eval`).
- A model judge of the judged agent's own vendor grades that family's answers too kindly:
  `[judge.same-model-family]` (the slug's vendor prefix, `openai` of `openai/gpt-6`), a warning —
  an error under `language: { warnings: error }`; for a suite's judge, against every agent of the
  workflow its start opens. Give the judge another vendor's model, or decide it by code (`DecidedBy.Code`).
- Real-model runs cost money and are never part of `npm test`.

## Pitfalls

- `new SkillsAgent()`, `new CandidateArchiveTool(fake)` in a test: use `testWith` or the runner and
  `overrides` / `mockService`.
- A script for a path the test does not take: it fails as unused — script only what runs.
- `thenReturnAlways` to silence a loop: script the exact turns; a loop is bounded by `maxVisits`.
- Asserting on `Date.now()` or real timers: advance the `clock` fixture.
- A test that reads a `secret(…)` it does not set: the start fails naming the variable — give the key `secret.optional(…)`, or set it in the test's `configureEnv`.
- Testing the graph by inspecting it: run it and assert the path (`toFollowPath`) and the finish.
- Expecting `testWith` to call a transport provider's `complete()`: `mockModel` answers above it (only a VCR recording calls it, #439).
