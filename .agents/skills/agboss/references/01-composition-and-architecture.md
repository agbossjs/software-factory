# 01 — Composition and architecture

Read this before you design a workflow, split one, or write its DTOs. The flow grammar itself is in
`02-flow-dsl-all-combinations.md`; component classes in `03-components-di-and-lifecycle.md`.

## Pick the primitive

| The step must…                                                         | Use                                                                                  | Not                                            |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------- |
| understand or write language, decide on meaning, use tools in a loop   | `@Agent` — a model, a prompt, `tools`, an `output` DTO                               | an action that calls a model by hand           |
| run deterministic code on the path: save, charge, compute, call an API | `@Action` — `execute(input)`, no model, cost 0 unless it records spend               | a tool nobody but the flow calls               |
| be callable by an agent zero, one or many times inside its turn        | `@Tool` in the agent's `tools`                                                       | an action (the flow calls it exactly once)     |
| choose the next step **by data** (a number, a flag, a lookup)          | `@Router({ decidedBy: DecidedBy.Code })` + `route(input)`                            | a model router asked "is total > 1000?"        |
| choose the next step **by meaning** of text it has not produced        | `@Router({ decidedBy: DecidedBy.Model, model: "typesafe/jev-1.13" })`                | a chat agent whose only job is to pick         |
| let the agent that did the work say which outcome it is                | `output: oneOf(ADto, BDto)` + `.toOneOf([…])`                                        | a second model call through a router after it  |
| repeat a sub-process per item, give it its own branches and failures   | a child `@Workflow` (`.toWorkflow(W)`, `.forEachItem(toWorkflow(W), { takeFirst })`) | one giant flow with copied paths               |
| ask several agents and combine their answers                           | `.inParallel([…])` + `.join()` / `.joinQuorum(…)` (reference 02)                     | one agent prompted to "think as three experts" |
| wait for a person or a system before a side effect                     | a `@Tool({ channel })` (reference 05)                                                | an action that polls                           |
| stop unsafe input or output                                            | `@InputGuardrail` / `@OutputGuardrail` (reference 07)                                | an agent prompt that says "refuse if …"        |
| check an answer's quality and retry it                                 | `@Judge` in the agent's `judges` (reference 03)                                      | a reviewer agent for a yes / no check          |

Rules of thumb:

- **One model call per decision.** If an agent already knows the outcome, return `oneOf(…)` from it
  and `switch` on it; add a model router only where nothing has read the input yet (the first step
  of a desk) or where the choice is between many agents.
- **A code router or a `switch` costs nothing**; a model router costs a call and can fail
  (`StepError.Router`, `StepError.RouterDecision`). Decide by data whenever the data exist.
- **Extract a child workflow** when the same sub-process is reached from two workflows, runs once
  per item of a list, needs its own failure finish (a per-item child that fails soft), or calls
  itself (`() => Self`, `maxDepth`). A child gets only its start's input as its scope — pass it
  what it needs through that DTO.
- **Every loop is bounded**: a node on a cycle has `maxVisits`, the workflow has `maxSteps`, money
  is the application's `@Budget`s.

## A worked example: a job shortlist

One agent screens the request and answers either a shortlist or a "no match" marker; a code router
decides by size whether the shortlist is saved; an action saves it. One class per file, each in the
folder of its kind — `dto/`, `agents/`, `services/`, `actions/`, `routers/`, `budgets/`, and
`workflows/shortlist/` for the workflow with its start and finishes.

```ts file=src/shortlist/dto/job.dto.ts
// dto/job.dto.ts — narrow DTOs, one per file and per step's result; each field's prompt is its schema text
import { Text, Url } from "@agboss/core/dto";

export class JobDto {
  @Text({ prompt: "the job title as posted", maxLength: 200 })
  title!: string;

  @Url({ prompt: "the posting's link" })
  url!: string;

  @Text({ prompt: "the hiring company" })
  company!: string;
}
```

```ts file=src/shortlist/dto/shortlist.dto.ts
import { List, Text } from "@agboss/core/dto";
import { JobDto } from "./job.dto.js";

export class ShortlistDto {
  @List(JobDto, { prompt: "the jobs that match the request, best first", minItems: 1 })
  jobs!: JobDto[];

  @Text({ prompt: "one sentence: why these jobs", optional: true })
  reason?: string;
}
```

```ts file=src/shortlist/dto/no-match.dto.ts
// a marker: the outcome is the class itself — no fields, no "found: false" flag
export class NoMatchDto {}
```

```ts file=src/shortlist/dto/shortlist-saved.dto.ts
import { Integer, Nested, Text } from "@agboss/core/dto";
import { JobDto } from "./job.dto.js";

export class ShortlistSavedDto {
  @Text({ prompt: "the saved shortlist's id" })
  shortlistId!: string;

  @Integer({ prompt: "how many jobs were saved", min: 1 })
  count!: number;

  @Nested(JobDto, { prompt: "the best job", optional: true })
  top?: JobDto;
}
```

```ts file=src/shortlist/agents/screening/screening.agent.ts
// agents/screening/screening.agent.ts — the agent that does the work also says which outcome it is
import { Agent, oneOf, inline } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { NoMatchDto } from "../../dto/no-match.dto.js";
import { ShortlistDto } from "../../dto/shortlist.dto.js";

@Agent({
  name: "screening-agent",
  description: "Turns a job request into a shortlist, or says nothing matches",
  prompt: inline("Pick the jobs that match the request. If none does, answer that nothing matches."),
  model: "moonshotai/kimi-k2.6",
  input: { request: WorkflowStartTextDto },
  output: oneOf(ShortlistDto, NoMatchDto), // two answer tools: answer-shortlist-dto, answer-no-match-dto
})
export class ScreeningAgent {}
```

```ts file=src/shortlist/services/shortlist-store.service.ts
// services/shortlist-store.service.ts — the I/O lives in a service, created by the container
import { Injectable } from "@agboss/core";
import type { JobDto } from "../dto/job.dto.js";

@Injectable()
export class ShortlistStoreService {
  save(jobs: readonly JobDto[], idempotencyKey: string): Promise<string> {
    return Promise.resolve(`shortlist-${idempotencyKey}-${String(jobs.length)}`);
  }
}
```

```ts file=src/shortlist/actions/save-shortlist.action.ts
// actions/save-shortlist.action.ts — code on the path: reads its input from the scope
import { Action, ExecutionContext, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { ShortlistSavedDto } from "../dto/shortlist-saved.dto.js";
import { ShortlistDto } from "../dto/shortlist.dto.js";
import { ShortlistStoreService } from "../services/shortlist-store.service.js";
import { seconds } from "@agboss/core/units";

@Action({
  timeout: seconds(30),
  name: "save-shortlist-action",
  description: "Saves the shortlist",
  effect: "at-least-once", reason: "the shortlist is saved under the step's idempotency key, so a repeat overwrites the same row",
  input: { shortlist: ShortlistDto },
  output: ShortlistSavedDto,
  deps: [ExecutionContext, ShortlistStoreService],
})
export class SaveShortlistAction implements ActionHandler<SaveShortlistAction> {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly shortlistStoreService: ShortlistStoreService,
  ) {}

  async execute(input: InputOf<SaveShortlistAction>): Promise<OutputOf<SaveShortlistAction>> {
    const { jobs } = input.shortlist; // a field of the scope: the DTO itself, tracked
    const key: string = this.executionContext.step.idempotencyKey; // the same on a retried step
    const shortlistId: string = await this.shortlistStoreService.save(jobs, key);
    return { shortlistId, count: jobs.length, top: jobs[0] }; // a plain object, never `new`
  }
}
```

```ts file=src/shortlist/workflows/shortlist/shortlist-saved.workflow-finish.ts
// workflows/shortlist/<name>.workflow-finish.ts — each finish names the class it hands back
import { WorkflowFinish } from "@agboss/core";
import { ShortlistSavedDto } from "../../dto/shortlist-saved.dto.js";

@WorkflowFinish({
  name: "shortlist-saved-workflow-finish",
  description: "The saved shortlist",
  output: ShortlistSavedDto,
})
export class ShortlistSavedWorkflowFinish {}
```

```ts file=src/shortlist/workflows/shortlist/too-many-jobs.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { ShortlistDto } from "../../dto/shortlist.dto.js";

@WorkflowFinish({
  name: "too-many-jobs-workflow-finish",
  description: "A shortlist too long to save, for a person to trim",
  output: ShortlistDto,
})
export class TooManyJobsWorkflowFinish {}
```

```ts file=src/shortlist/workflows/shortlist/no-match.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { NoMatchDto } from "../../dto/no-match.dto.js";

@WorkflowFinish({
  name: "no-match-workflow-finish",
  description: "Nothing matched the request",
  output: NoMatchDto,
})
export class NoMatchWorkflowFinish {}
```

```ts file=src/shortlist/routers/shortlist-size/shortlist-size.router.ts
// routers/shortlist-size/shortlist-size.router.ts — decided by data: no model, cost 0, targets typed by `routes`
import { DecidedBy, Router, type InputOf, type Route, type RouterHandler } from "@agboss/core";
import { SaveShortlistAction } from "../../actions/save-shortlist.action.js";
import { ShortlistDto } from "../../dto/shortlist.dto.js";
import { TooManyJobsWorkflowFinish } from "../../workflows/shortlist/too-many-jobs.workflow-finish.js";

const MAX_SAVED_JOBS = 10;

@Router({
  name: "shortlist-size-router",
  description: "Saves a short list, hands a long one to a person",
  decidedBy: DecidedBy.Code,
  input: { shortlist: ShortlistDto },
  routes: [SaveShortlistAction, TooManyJobsWorkflowFinish],
})
export class ShortlistSizeRouter implements RouterHandler<ShortlistSizeRouter> {
  route(input: InputOf<ShortlistSizeRouter>): Route<ShortlistSizeRouter> {
    return input.shortlist.jobs.length > MAX_SAVED_JOBS
      ? TooManyJobsWorkflowFinish
      : SaveShortlistAction;
  }
}
```

```ts file=src/shortlist/workflows/shortlist/job-search.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";

@WorkflowStart({
  name: "job-search-workflow-start",
  description: "A person's job request",
  input: WorkflowStartTextDto,
})
export class JobSearchWorkflowStart {}
```

```ts file=src/shortlist/workflows/shortlist/shortlist.workflow.ts
// workflows/shortlist/shortlist.workflow.ts — the paths: one call per line
import { Workflow, oneOf, onStart, toAgent, toRouter, toFinish, toAction, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { SaveShortlistAction } from "../../actions/save-shortlist.action.js";
import { ScreeningAgent } from "../../agents/screening/screening.agent.js";
import { NoMatchDto } from "../../dto/no-match.dto.js";
import { ShortlistSavedDto } from "../../dto/shortlist-saved.dto.js";
import { ShortlistDto } from "../../dto/shortlist.dto.js";
import { ShortlistSizeRouter } from "../../routers/shortlist-size/shortlist-size.router.js";
import { ShortlistStoreService } from "../../services/shortlist-store.service.js";
import { JobSearchWorkflowStart } from "./job-search.workflow-start.js";
import { NoMatchWorkflowFinish } from "./no-match.workflow-finish.js";
import { ShortlistSavedWorkflowFinish } from "./shortlist-saved.workflow-finish.js";
import { TooManyJobsWorkflowFinish } from "./too-many-jobs.workflow-finish.js";
import { seconds } from "@agboss/core/units";

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "shortlist-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(JobSearchWorkflowStart)
      .toAgent(ScreeningAgent)
      .toOneOf([
        toRouter(ShortlistSizeRouter)
          .onRoute(
            toAction(SaveShortlistAction)
              .toFinish(ShortlistSavedWorkflowFinish),
          )
          .onRoute(toFinish(TooManyJobsWorkflowFinish)),
        toFinish(NoMatchWorkflowFinish),
      ]),
  ],
  executionLimits: { maxSteps: 3 },
  providers: [ShortlistStoreService],
})
export class ShortlistWorkflow {}
```

```ts file=src/shortlist/budgets/application-daily.budget.ts
// budgets/<name>.budget.ts — every budget of the application: one per scope at least
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}
```

```ts file=src/shortlist/budgets/tenant-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
```

```ts file=src/shortlist/budgets/execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "execution-budget", scope: BudgetScope.Execution })
export class ExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.05);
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

```ts file=src/shortlist.application.ts
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";
// shortlist.application.ts — what createApp, testWith and the CLI take
import { Application } from "@agboss/core";
import { ApplicationDailyBudget } from "./shortlist/budgets/application-daily.budget.js";
import { ExecutionBudget } from "./shortlist/budgets/execution.budget.js";
import { TenantDailyBudget } from "./shortlist/budgets/tenant-daily.budget.js";
import { ShortlistWorkflow } from "./shortlist/workflows/shortlist/shortlist.workflow.js";

@Application({
  modelProvider: OpenRouterModelProvider,
  providers: [OpenRouterModelProvider],
  name: "shortlist-application",
  version: "1.0.0",
  workflows: [ShortlistWorkflow],
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
})
export class ShortlistApplication {}
```

What this shows:

- **The scope, not arguments.** `SaveShortlistAction` and `ShortlistSizeRouter` read `shortlist`
  because the step's `oneOf(ShortlistDto, NoMatchDto)` output and the `.toOneOf([…])` branch that reads it put a `ShortlistDto`
  on that path; a field no path brings is `[input.missing-on-path]`. Each input field arrives as
  the DTO itself — `input.shortlist.jobs` — a `Tracked` value, an instance of its DTO class that remembers its producer: `Metadata.createdBy(input.shortlist)` is the class that gave it.
- **A marker class for an outcome.** `NoMatchDto` has no fields: the class is the answer, and the
  `switch` routes on it. `oneOf` outputs become one answer tool per class for the model.
- **Finishes are pure boundary ports.** A `@WorkflowFinish({ name, description, output })` is an empty class: it hands back
  the value of its `output` (one DTO, or a `listOf(…)` after a join) from the path (`TooManyJobsWorkflowFinish` returns the
  `ShortlistDto`). It has no `input`, no `deps` and no `finish()`; work before it is an `@Action`.
- **Persisted names end with their kind — the class too.** A workflow, agent, router, action or budget `name` is kebab-case with its kind last
  (`shortlist-size-router`, `tenant-daily-budget`), the class the same name in PascalCase
  (`ShortlistSizeRouter`, `TenantDailyBudget`); every other component's `name` is optional (kebab-case,
  the class name by default). `[name.kind-suffix]` checks the `name` of every
  component and, for the `@Application` and each `@Budget`, the class name as well: an application
  class `ShortlistApp` or a budget class `DailyLimit` fails assembly
  (`class DailyLimit — name it DailyLimitBudget`).

## DTOs: what the model sees and what the code gets

- One field decorator per field (`[dto.undecorated-field]` otherwise): `@Text`, `@Integer`,
  `@Float`, `@Bool`, `@Enum(["a", "b"])`, `@List(ItemDto | Text, { minItems })`,
  `@Nested(OtherDto)`, formats `@Email`, `@Url`, `@Uuid`, `@IsoDate`, `@IsoDateTime`, `@PhoneNumber`, `@KeyText` (an id that is usable as a key: 1 to 200
  characters of `[a-zA-Z0-9._:-]`, nothing else), ….
  Options: `prompt` (the field's description in the JSON Schema the model reads), `optional: true`,
  `default`, limits (`minLength`, `maxLength`, `pattern`, `min`, `max`), `example`, `sensitive`
  (a PII action, reference 07).
- A rule across fields is a class decorator: `@Validate<Dto>((dto) => dto.to >= dto.from || "to is before from")`
  (a string, `{ field, reason }` or a list of them is a failure; `false` fails; a check that throws fails
  closed; a subclass inherits the checks). `validate(Dto, raw)`, `jsonSchemaOf(Dto)` and `maskDto(Dto, value)`
  (every `sensitive` field masked, for logs and `$0` tests) are exported from `@agboss/core/dto`.
- **Plain data**: no methods, no getters, no constructor logic (`[dto.not-plain-data]`). Values are
  object literals; the framework validates every value that crosses a boundary — a start's input,
  a tool's arguments and result, an agent's answer, an action's output, a resume's decision — and
  throws `ValidationError.DtoInvalid` (`dto`, `issues: [{ path, reason }]`) naming the field, never the value.
- **No cycles** (`[dto.cyclic]`): a DTO may not hold itself through `@Nested` or `@List`, directly
  or via other DTOs — its JSON Schema would never end. Start fails naming the component and the cycle
  (`PingDto → PongDto → PingDto`); use an id field or a flat list. A DTO used twice is fine.
- **A validated DTO is an instance of its class** (#1288): `item instanceof ScoreDto` and
  `item.constructor` hold on a validated answer, a scope read after a resume and a `testUnit` input
  (the prototype is set; nothing is frozen, no constructor runs). `listOf(ScoreDto, RejectedDto, …)`
  is a list of one or several classes; an action returns plain literals for a `oneOf` / `listOf(A, B)`
  output, and the runtime tells the class by its strict schema (no undeclared field). Two classes one
  plain value could both be fail at start (`[dto.ambiguous-one-of]`): give them a field the other lacks.
  `listOf`, `oneOf`, `optional` and `historyOf` come from `@agboss/core` only, not from `@agboss/core/dto`.
- **An agent's invalid answer is retried for you.** Its answer tool's arguments are validated against
  the DTO; the model reads what was wrong and answers again, up to 3 attempts, then
  `StepError.AgentAnswerInvalid` (a `StepError`, so an `.onError` can take it).
- **Narrow DTOs per step.** One class per result (`ShortlistDto`, `ShortlistSavedDto`), named by what
  it is, ending with `Dto`; DTO names are unique in the application (`[dto.duplicate-name]`).
- **Standard DTOs** (`@agboss/core/dto`): `WorkflowStartTextDto` (`text`, `author?`),
  `WorkflowFinishTextDto` (`text`), `PlainTextDto` (`text` — a text agent's reply to a judge),
  `FileDto`, `MoneyDto`, `AddressDto`, `DateRangeDto`, `ToolCallApprovalDecisionDto`, ….

Anti-pattern — the "God DTO":

```ts file=src/shortlist/dto/screening-result.dto.ts
import { Bool, Integer, Text } from "@agboss/core/dto";

// ✗ one class for every outcome: optional fields nobody can rely on, a flag the code must re-check
export class ScreeningResultDto {
  @Bool({ prompt: "whether anything matched" })
  found!: boolean;

  @Text({ prompt: "the shortlist id, when saved", optional: true })
  shortlistId?: string;

  @Integer({ prompt: "the job count, when found", optional: true })
  count?: number;

  @Text({ prompt: "why nothing matched, when nothing did", optional: true })
  noMatchReason?: string;
}
// ✓ instead: ShortlistDto | NoMatchDto as `oneOf(…)`, ShortlistSavedDto after the save
```

A God DTO hides the branches from the flow (no `switch`, no `[flow.one-of-not-exhaustive]`),
forces `if (x.found)` checks in every reader, and makes outdating (reference 02) useless.

## Files, images and large blobs

- **What a chat agent reads is text**: its input message renders each input field as JSON. Pass a
  file as a reference — a `FileDto` with `url` (`FileDto.fromUrl`, or a storage key in your own DTO) — and let a
  tool or an action fetch, extract or summarise it. Never put base64 content of a large file into a
  DTO on the path: every value in the scope is kept in the checkpoint (`BaseCheckpointSaver`), on
  every step, for the whole thread.
- A tool result a model reads is bounded by `maxResultSize` (default `kilobytes(128)`; longer is cut
  with a `[result truncated: …]` marker) — extract the part the model needs inside the tool.
- **Images for a decision**: a judge, guardrail or reply interpreter on a decision model can read an
  image as `Decision.image("data:image/png;base64,…", ImageDetail.Low)` in its `state` — png, jpeg or
  webp data URLs only.

<!-- snippet-context
import { Injectable, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
@Injectable()
class DocumentStoreService {
  textOf(url: string, signal: AbortSignal): Promise<string> {
    return Promise.resolve(`${url}:${String(signal.aborted)}`);
  }
}
class DocumentTextDto {
  @Text({ prompt: "the document's text, extracted" })
  text!: string;
}
// @snippet
-->

```ts file=src/shortlist/tools/read-document.tool.ts
import { ExecutionContext } from "@agboss/core";
import { FileDto } from "@agboss/core/dto";
import { kilobytes, seconds } from "@agboss/core/units";

@Tool({
  name: "read-document-tool",
  description: "Reads the text of an attached document by its link",
  effect: "read-only",
  input: FileDto, // { mediaType, filename?, url } — the model passes the link, not the bytes
  output: DocumentTextDto,
  timeout: seconds(20),
  maxResultSize: kilobytes(64),
  deps: [ExecutionContext, DocumentStoreService],
})
export class ReadDocumentTool {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly documentStoreService: DocumentStoreService,
  ) {}

  async execute({ url }: FileDto): Promise<DocumentTextDto> {
    const text: string = await this.documentStoreService.textOf(
      url ?? "",
      this.executionContext.signal, // the call's: aborted at the timeout or on cancel
    );
    return { text };
  }
}
```

## Pitfalls

- `new ShortlistDto()` or `Object.assign(new X(), …)` in project code — values are object literals.
- Reading an input by position: it is `input.<field>`, the DTO itself (`Metadata.createdBy(input.<field>)` is who made it).
- A model router directly after an agent that already knows the outcome: an extra call, an extra
  failure mode — return `oneOf(…)` and `switch`.
- One workflow per "screen" of a UI: a workflow is a process; a conversation continues it with the
  same `threadId` (reference 03).
- Putting I/O in an agent's prompt ("call the API with …"): I/O is a tool, an action or a service.
- `zod` schemas or JSON Schema objects in project code: the DTO class is the schema.
- Mixing non-service files into `services/`: `services/` holds **only** `*.service.ts`. Put custom
  `AGBossError` subclasses in `errors/<name>.error.ts`, direct database access in
  `repositories/<name>.repository.ts` using a typed ORM (such as Drizzle ORM), ORM table schemas in
  `schemas/<name>.schema.ts`, and SQL DDL migrations in `sql/<name>.sql` (never inline SQL strings or
  string-interpolated queries in `.ts`).
- Prompts and SQL missing from `dist/`: `tsc` copies only what it compiles, so a `*.prompt.md` named
  in a `prompt` path or a `sql/*.sql` file is not there when a compiled `node dist/…` runs — the start
  fails with `[prompt.missing-file]`. Make the project's build copy every non-`.ts` file of `src/`
  next to its compiled module (reference 09).
