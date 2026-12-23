---
name: agboss
description: How to write and change AGBoss applications (decorators, the flow DSL, DI, budgets, tests, CLI). Use on any task in this project that touches src/, tests/ or an agboss command.
license: Apache-2.0
metadata:
  agboss-version: "0.1.3"
---

<!-- agboss-skills-version: 0.1.3 — managed by `agboss check`; edits here are replaced -->

# AGBoss 0.1.3

AGBoss is a TypeScript framework over LangGraph: an **application** (`@Application`) lists its
**workflows** (`@Workflow`), each a list of **paths** through decorated components — starts,
agents, routers, actions, finishes — wired by a dependency-injection container, with budgets, tests
and a CLI. This file is always read first; it routes every task to one reference below. Read that
reference before writing code: the names here are the installed version's, and older names you may
remember (`thinking`, `timeoutMs`, `createApp(Workflow)`, `ctx`, zod schemas, `ToolFailedError`,
`@Guardrail`, `@ChannelRole`, `@PauseListener`, `@A2AExpose`, built-in model providers) do not exist.

## The 10 invariants

1. **The application is the unit.** `createApp(App)`, `testWith(App)` and every `npx agboss …`
   command take an `@Application`; a `@Workflow` runs only as one of its `workflows` (or as a child
   of one). `createApp(Workflow)` and `testWith(Workflow)` do not compile.
2. **One entity per file, strictly inside its kind folder.** Every directory's name declares the
   exact kind of files inside it (`<kind>/<name>.<kind>.<ext>`), and mixing kinds in a folder is
   forbidden. `src/` holds kind folders, optionally under one domain level — `src/[<domain>/]<kind>/…`
   (`src/billing/agents/refund/refund.agent.ts`): a domain is any folder that is not a kind folder
   and holds only kind folders, never a loose file or a second domain; `<app>.application.ts` and
   `config/` stay at the `src/` root (`services/` holds **only** `*.service.ts` — never errors, schemas, repositories, or
   SQL). Every `@Workflow` lives in its own subfolder `workflows/<workflow-name>/` alongside its
   `@WorkflowStart` and `@WorkflowFinish` files
   (`workflows/<workflow-name>/<workflow-name>.workflow.ts`,
   `workflows/<workflow-name>/<start-name>.workflow-start.ts`,
   `workflows/<workflow-name>/<finish-name>.workflow-finish.ts`). Prompt-bearing components always
   live in their own subfolder `<name>/` inside their kind folder — even when `DecidedBy.Code` —
   (`agents/<name>/<name>.agent.ts` + `<name>.prompt.md`, `routers/<name>/<name>.router.ts`,
   `judges/<name>/<name>.judge.ts`, `arbiters/<name>/<name>.arbiter.ts`,
   `memories/<name>/<name>.memory.ts`, `guardrails/<name>/<name>.guardrail.ts`,
   `channel-interpreters/<name>/<name>.channel-interpreter.ts`); every other entity is a single file in
   its kind folder (`dto/<name>.dto.ts`, `tools/<name>.tool.ts`, `actions/<name>.action.ts`,
   `services/<name>.service.ts`, `repositories/<name>.repository.ts`, `schemas/<name>.schema.ts`,
   `sql/<name>.sql`, `errors/<name>.error.ts`, `observers/<name>.observer.ts`,
   `budgets/<name>.budget.ts`, `tool-interceptors/<name>.tool-interceptor.ts`,
   `tool-approvals/<name>.tool-approval.ts`, `external-tasks/<name>.external-task.ts`, `channels/<name>.channel.ts`,
   `pii-policies/<name>.pii-policy.ts`, `rag/<name>.rag.ts`, `rerankers/<name>.reranker.ts`, `retrievers/<name>.retriever.ts`,
   `mcp/<name>.mcp-server.ts`, `mcp/<name>.mcp-expose.ts`,
   `a2a/<name>.a2a-agent.ts`, `a2a/<name>.a2a-endpoint.ts`, `model-providers/<name>.model-provider.ts`,
   `storages/<name>.database-storage.ts`, `file-policies/<name>.file-policy.ts`,
   `health-checks/<name>.health-check.ts`, `eval-suites/<name>.eval-suite.ts`,
   `contexts/<name>.context.ts`, `infrastructure/<name>.<contract>.ts` (your own `Logger`, `IdGenerator`,
   `Clock`: `infrastructure/json.logger.ts`), `config/<name>.config.ts` and `config/<app>.env.ts` (the `defineEnv`), `scripts/<name>.ts` (run by `npm run`),
   `http/server.ts`,
   `<app>.application.ts`), and `tests/` mirrors `src/` symmetrically (`tests/tools/<name>.tool.test.ts`,
   `tests/workflows/<workflow-name>/<workflow-name>.workflow.test.ts`, …). A persisted component's `name` is in
   kebab-case ending with its kind (`billing-agent`, `desk-router`, `chat-workflow-start`,
   `desk-workflow`) — `[name.kind-suffix]`; the `name` of every other component (`@HealthCheck`, `@Judge`,
   `@InputGuardrail`, `@ToolInterceptor`, `@PiiPolicy`, `@ModelProvider`, …) is optional — kebab-case, the
   class name by default — and a tool's name needs no `-tool` suffix; the class is that name in PascalCase (`BillingAgent`,
   `DeskWorkflow`), and for an `@Application` and a `@Budget` the same rule checks the class name too
   (a `@Budget` class `DailyLimit` fails: `name it DailyLimitBudget`). Every `*Dto` class is its own
   file in `dto/<name>.dto.ts` and ends with `Dto` (`[dto.name]`). Every custom error is an
   `AGBossError` subclass in `errors/<name>.error.ts` ending with `Error`.
3. **The flow is paths, written one call per line.** `@Workflow({ flow: [onStart(S) … .toFinish(F)] })`;
   what the step before gives (its declared `output`, a start's `input`) is on the path (its scope), and a later node reads its
   `input` fields from that scope — as the DTOs themselves (`input.order.orderId`; `Metadata.createdBy(input.order)` tells who made it), never by
   position. Every path ends in a finish.
4. **Data are DTO classes, values are plain objects.** One field decorator per field (`@Text`,
   `@Integer`, `@Bool`, `@Enum`, `@List`, `@Nested`, …) from `@agboss/core/dto`; a value is
   `{ orderId: "7" }`, never `new OrderDto()`. No zod, no JSON Schema by hand.
5. **Decorator = metadata, constructor = dependencies, methods = a contract.** `deps: [A, B]` lists
   the constructor's parameters in order (the compiler checks it); a tool is an `execute` method (the `ToolHandler<In, Out>` shape), no `implements`; `ActionHandler<Self>`,
   `RouterHandler<Self>`, `JudgeHandler<TReply>`, … The container creates
   every component — project code never calls `new` on one.
6. **Components keep no state.** Another instance may continue an execution after a pause: read the
   execution from an injected `ExecutionContext`, time from `Clock`, ids from `IdGenerator`; data
   that outlive a step go through the path (a step's `output`) or your own service over external storage.
   `agboss check` reports state a component keeps (`[state.instance-field]`, `[state.static-field]`,
   `[state.module-binding]`); a deliberate in-process memo is marked `@AllowInProcessState({ reason })`
   (never an empty reason; `agboss describe` prints it, it exempts nothing else).
7. **Values carry units.** `seconds(30)`, `minutes(5)`, `hours(24)`, `usd(0.05)`, `kilobytes(256)`
   from `@agboss/core/units` — `timeout: seconds(5)`, never `timeoutMs: 5000`.
8. **Infrastructure lives in the application only.** Where the rows go is `@Application({ storage })`
   (`@DatabaseStorage` with a driver, `storages/<name>.database-storage.ts`); the model providers
   (`@ModelProvider({ driver })`, the default one named by `@Application({ modelProvider })` — there are
   no built-ins), `Clock`, `IdGenerator`, `Logger` are in `providers`; channels, selectors and listeners in
   `channels` / `channelSelectors` / `channelListeners`; observers in `observers`. A workflow's `providers`
   are its services (`[di.infrastructure-in-workflow]`). A contract gets the one listed class that `extends` it.
9. **Failures are typed and handled in the flow.** Every error is an `AGBossError` subclass with a
   stable `code` (`static override readonly code`) — never a `StepError`, the framework's
   wrapper of a step's failure; `.onError(ErrorClass, side path)` right after a step catches that class, its
   subclasses and errors caused by it. A side path that can catch a `LimitError` leads only
   to actions and finishes (`[graph.limit-handler-uses-model]`).
10. **The generated types are the contract — regenerate, never edit.** `npx agboss check` writes
    `.agboss/types.d.ts` (input of every node, `app.execute`, scripts in tests); after changing a
    decorator, a DTO or a path, run it before trusting a type error. Tests never call a real model.

## The loop after every change

```
npx agboss generate agent billing-agent --workflow desk-workflow   # scaffold + wire (also tool, router, …)
npx agboss check                                                   # assembly rules, types, prompts, process variables
npx agboss describe                                                # the flow, models, limits as assembled
npm test                                                           # scripted models, no network
```

- `npx agboss generate <kind> <full name> --workflow <workflow's full name>` (alias `npx agboss g …`)
  writes the files and the wiring (an agent's route, a tool in an agent's `tools`) and regenerates the
  types (`--workflow` is optional when the application has one workflow). Kinds (and short aliases):
  `workflow` (`w`), `workflow-start` (`ws`), `workflow-finish` (`wf`), `agent` (`a`), `router` (`r`),
  `arbiter` (`ar`), `tool` (`t`), `mcp` (`m`), `rag`, `openapi` (`oa`), `eval-case` (`ec`). A name
  without its kind suffix is rejected, never completed.
- `npx agboss check` must print `ok:`; it reports **all** problems at once as `[rule.code]` lines —
  fix every one, then run it again. A warning never fails it: `language: { warnings: error }` in
  `gates.yaml` makes `npx agboss gate run <trigger>` fail on one. `npx agboss gate check <trigger>`
  reads the process (variables, cassettes; `--models` also checks the models against their providers).
- `npx agboss describe` is how you see the flow, each node's inputs and producers, each model and
  where its setting came from — read it instead of guessing what the decorators resolved to.
- The CLI finds the application through `"agboss": { "application": "src/<app>.application.ts" }`
  in `package.json`.

## Testing and evals: cheapest check first

- **Loop 0** (static, $0): `npx agboss check` and `npx agboss describe`. **Loop 1** (every commit,
  $0): the unit runners (`testUnit`, …) first, then `testWith(App)` with scripted models
  or a recorded cassette — reference 10. Assert the path, the finish and trajectory invariants
  through `result.toolCalls` (`ToolCallRecord`, `ToolCallStatus`, `toolCallsOf`): which tools ran,
  with what, how each ended — never the position of a step. `result.record.steps`
  (`{ includeRecord: true }`) has each visit's judge verdicts, guardrail decisions, spend and `inputHash`;
  a judge reads the visit's calls as `input.toolCalls`, the passages its knowledge bases gave as
  `input.retrievals` (`ragCallsOf(Rag, …)`) and the thread's earlier turns as `input.history`.
- **A stale cassette** (`StaleCassetteError`, `[vcr.stale-cassette]` — a component's prompt or
  schema changed since it was recorded; `npx agboss gate check` finds it without a test):
  never edit the cassette by hand — re-record its stale interactions with
  `AGBOSS_VCR_MODE=record-stale npm test`, then run the evals.
- **Evals on a live model** are declared as an `@EvalSuite` (`@agboss/core/eval`,
  `eval-suites/<name>.eval-suite.ts`): cases built with `evalCase`, `turn`, `pastTurn`, `toolCall`,
  `toolInvariant`, checks in a declared order with `EvalCascade` — free trajectory invariants
  (a case's `tools`), then code judges (`@Judge({ })`), then model
  judges. `npx agboss check` assembles them too (Loop 0).
- **Loops 2 and 3** (a live model, paid): `npx agboss eval run --suite <name> --runs <k> [--mode stability] --report
<run.json> [--save-baseline <baseline.json>]` — each case up to k times on the real application (the default fast gate stops a case at its first failed run and reports pass@k `unknown` for the runs it skipped; `--mode stability` runs all k and the variants), the cascade per run, pass@k and
  pass^k per case, the compact baseline snapshot (`--save-baseline eval/baseline/main-baseline.json`) kept in git from `main` as the reference while full run artifacts go into gitignored `.agboss/eval/` (`--html <file>` writes it as
  one self-contained page — each run's timeline, the baseline diff, and for an unstable case the
  node where its attempts part ways; `npx agboss eval show <run.json> --html <file>` renders a saved one,
  running nothing); on a branch the suite's baseline (`eval-suites/baselines/<suite>.baseline.json`, or `--baseline <baseline.json>`) exits 5 when a case
  stable on `main` regressed (one that flapped there is quarantined,
  `CaseComparison.FlakyOnBaseline`); a model judge is trusted only once calibrated against people's
  labels — `npx agboss eval calibrate --report <run.json>` (Cohen's κ per labeler, the disagreements
  by the judge's metrics); `--chaos <rate> --chaos-seed <n>` injects 429s, timeouts and truncated
  answers into the run's model calls to show its retry policy, `.onError` paths and undos hold;
  `--metamorphic` runs each case's `variants` (its last turn reworded) and checks they call the same
  tools with the same required calls (check `metamorphic`); the bare `npx agboss eval` lists the
  subcommands (`agboss eval score`, `replay`, `golden` and `compare` are gone).
- A case that passes at least once in k runs but not every time (pass@k high, pass^k low — printed
  `unstable`): do not grow the prompt — propose deterministic code (a `@ToolInterceptor`, a code guardrail,
  `DecidedBy.Code` on a `@Router` / `@Arbiter`, an `@Action`).

## The gate's rules

AGBoss code follows these everywhere — the framework's own gate enforces them with lint
(`agboss/no-component-state`, `agboss/no-direct-time`, `agboss/no-process-env`, `agboss/no-internal-import`,
`@stylistic/newline-per-chained-call`) and a
suppression budget, and a project made by `npx agboss create` lints with the same rules (its
`eslint.config.js`). Never work around them:

- No `as any`, `as unknown as`, `@ts-ignore`, `@ts-expect-error` outside compile-time tests,
  `eslint-disable` or `prettier-ignore`. A type error is fixed in the code or the decorator, or by
  regenerating the types (`npx agboss check`).
- No mutable state on a component: `this.x = …` outside the constructor (`agboss/no-component-state`).
- No `Date.now()`, `new Date()`, `setTimeout` in components: inject `Clock` (`clock.now()`,
  `clock.sleep(delay, signal)`) — tests run on a virtual clock.
- `*.workflow.ts` is formatted one call per line (`@stylistic/newline-per-chained-call`) — every
  method chain in it, the flow and any other (`WorkflowSettings.builder()` / `.onIncompatibleResume(…)`
  / `.build()`).
- Explicit return types on exported functions and methods; no `value!` non-null assertions (a DTO
  field's `orderId!: string` is a definite assignment and is required).
- Keep every TypeScript file focused and under 200 lines (functions ≤ 50 lines), with one class per
  file inside its dedicated kind directory.
- Direct database connections and queries belong exclusively in `repositories/<name>.repository.ts`
  over a typed ORM / query builder (such as Drizzle ORM) with table definitions in
  `schemas/<name>.schema.ts` and DDL migrations in `sql/<name>.sql` — never inline `CREATE TABLE`
  strings in TypeScript, never string-interpolated SQL (`SELECT … ${clause}`), and never database
  connections, schemas, or errors inside `services/`. A repository injects `SqliteConnection` (of `@agboss/core/stores`; the application's
  SQLite storage provides it, and the repository is a service listed in a workflow's `providers`) and uses `sqliteConnection.database` (never an internal helper of `@agboss/core`), and a write
  transaction is `sqliteConnection.transaction(() => …)` — synchronous, no `await` inside: two
  instances on one event loop (`testWith(App, { instances: 2 })`) would wait on each other's lock
  (reference 09).
- Every snippet of these references is one file at its path in this layout (`file=` above its code):
  copy its folders and names as they are.
- Imports only from the public entries: `agboss`, `@agboss/core/dto`, `@agboss/core/units`, `@agboss/core/models`,
  `@agboss/core/testing` (+ `@agboss/core/testing/setup`, `@agboss/core/testing/vitest`), `@agboss/core/mcp`, `@agboss/core/rag`, `@agboss/core/a2a`,
  `@agboss/core/stores`, `@agboss/core/describe`, `@agboss/core/eval`, and `@agboss/core/eslint` in `eslint.config.js` — never `@agboss/core/internal`
  (`agboss/no-internal-import`; `studioOf`, the graphs `agboss studio` draws, is in `@agboss/core/testing`),
  `agboss/dist/…` or LangGraph directly.

<!-- snippet-context
import { Injectable } from "@agboss/core";
import { Text } from "@agboss/core/dto";
export class OrderQueryDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
export class OrderStatusDto {
  @Text({ prompt: "where the order is" })
  status!: string;
}
@Injectable()
export class OrderBookService {
  statusOf(orderId: string, idempotencyKey: string): Promise<string> {
    return Promise.resolve(`order ${orderId} shipped (${idempotencyKey})`);
  }
}
-->

```ts file=src/tools/order-status.tool.ts
// the shape of every component: decorator, deps, a typed contract
import { ExecutionContext, Tool } from "@agboss/core";
import { seconds } from "@agboss/core/units";

@Tool({
  name: "order-status-tool",
  description: "The status of an order",
  effect: "read-only",
  input: OrderQueryDto,
  output: OrderStatusDto,
  timeout: seconds(10),
  deps: [ExecutionContext, OrderBookService],
})
export class OrderStatusTool {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly orderBookService: OrderBookService,
  ) {}

  async execute({ orderId }: OrderQueryDto): Promise<OrderStatusDto> {
    const key: string = this.executionContext.step.idempotencyKey; // one key per call, stable on retry
    return { status: await this.orderBookService.statusOf(orderId, key) };
  }
}
```

## Held executions: the hold policy (#1552)

A tree the framework cannot continue safely is **held** (`HoldReason`: `restored-value-invalid`,
`no-compatible-build`, `checkpoint-unreadable`, `required-input-missing`, `model-snapshot-mismatch`), never failed.
`@Application({ holdPolicy })` / `@Workflow({ holdPolicy })` say what the framework does on its own, per reason:

- leave the defaults unless asked — they lift only onto a build proven to continue the tree, escalate every reason
  (`initial`, then `escalated` after 4 h, once across the cluster) and **never cancel**;
- to page somebody, list a `@Channel({ target: HoldEscalationNotice })` in `@Application({ channels })` and name it in
  `holdPolicy.escalation.channel` (`[hold-policy.invalid-channel]` otherwise);
- a `ttl` (a timed cancel with the full undo) is opt-in and refused under `checkpoint-unreadable`
  (`[hold-policy.ttl-on-unreadable]`) and on a workflow whose tools are not read-only or whose actions lack
  `compensateWith` (`[hold-policy.ttl-without-undo]`) — never add a `ttl` to get past a rule;
- operators read `npx agboss holds list --json` (`groups` by reason and build, each with its recommended command) and
  lift or cancel with `--dry-run` first.

## Code graph (optional)

When the project has `graphify-out/graph.json` ([graphify](https://github.com/safishamsi/graphify)),
ask the graph before reading many files — `graphify affected "BillingAgent"` lists what imports a
class (its workflows, routers, tests), `graphify query "<question>"` and `graphify path "<A>" "<B>"`
answer the rest — then read only the files it names; after changing code, `graphify update .`
(offline, no key). Without `graphify-out/`, skip this: read and search as usual.

## Where to read next

| Task                                                                                                                                                    | Read                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Designing a workflow: which primitive, how to split it, its DTOs, files and images                                                                      | `references/01-composition-and-architecture.md`   |
| Writing `*.workflow.ts` paths: branches, loops, parallel launches, quorums, `.onError`                                                                  | `references/02-flow-dsl-all-combinations.md`      |
| A component class: decorators, DI, lifecycle hooks, contexts, the `defineEnv` settings, `app.*`, a `@ToolInterceptor` around tool calls                 | `references/03-components-di-and-lifecycle.md`    |
| Connecting MCP servers, exposing a workflow over MCP, calling or serving A2A agents                                                                     | `references/04-mcp-and-a2a.md`                    |
| Human approvals, pauses, channels, `app.resume`                                                                                                         | `references/05-channels-and-human-in-the-loop.md` |
| Budgets, model providers, retries, rate limits, circuit breakers                                                                                        | `references/06-finops-providers-and-queues.md`    |
| Input / output guardrails, PII masking                                                                                                                  | `references/07-guardrails-pii-and-security.md`    |
| Execution records, observers, OpenTelemetry traces (`tracerProvider`, `@agboss/langfuse`)                                                               | `references/08-observability-and-tracing.md`      |
| Storage (`@DatabaseStorage`), recovery, graceful shutdown, health probes, rolling deploys                                                               | `references/09-persistence-k8s-and-deploy.md`     |
| Tests: `testWith`, unit runners (`testUnit`), races, VCR cassettes, `@EvalSuite`, code judges                                                           | `references/10-testing-vcr-and-evals.md`          |
| A CLI command, LangGraph Studio, a `[rule.code]` error                                                                                                  | `references/11-cli-studio-and-error-catalog.md`   |
| A whole feature or application from scratch                                                                                                             | `references/12-end-to-end-recipes.md`             |
| Migrating a LangGraph graph (`StateAnnotation`, `addConditionalEdges`, `Command`, `Send`, `interrupt`) to AGBoss                                        | `references/13-migrating-from-langgraph.md`       |
| Running the end-to-end verification pipeline: `$0` gates, seeding evals/judges, human approval handoff, Judge Gate, PR gating, 4-tier CI                | `../agboss-pipeline/SKILL.md`                     |
| Post-deploy operations: retention & GDPR erasure, trace mining, Judge-First recalibration, graph refactoring & holds, schema migrations, model upgrades | `../agboss-evolve/SKILL.md`                       |

Put this project's own rules in the root `AGENTS.md`, never in this folder: `npx agboss check`
replaces it on every `@agboss/core` upgrade.
