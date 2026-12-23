# 06 — FinOps, model providers and queues

Read this when you set or change what an application may spend (`@Budget`), which server answers a
model (`@ModelProvider`), how calls are retried, rate-limited, queued between tenants or cut off by a
circuit breaker, or what a non-model service costs (`SpendRecorder`). Counts (`maxSteps`,
`maxVisits`, `maxConcurrency`) are in reference 02; the stores that share the counters
between instances in reference 09.

## Three things that are not the same

| Protects              | Set with                                                                                  | Hitting it                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| money                 | `@Budget` components in `@Application({ budgets })`                                       | `LimitError.Budget` (`limit.budget`): rejected before the first step, or stopped |
| the graph             | `@Workflow({ executionLimits: { maxSteps } })`, `maxVisits`, `maxDepth`, `maxConcurrency` | `LimitError.Steps`, `LimitError.Visits`, `LimitError.Depth`; a queue             |
| a provider's capacity | `@ModelProvider({ rateLimitPolicy, retryPolicy, circuitBreakerPolicy })`                  | a call waits in a tenant-fair queue; never an error, never money                 |

## Budgets

Every budget is one class, one template: the decorator says **what** it limits, `maxSpend()` **how
much**. Every application has at least one execution budget covering each workflow, one tenant
budget and one application budget — no execution runs uncapped.

```ts file=src/billing/contexts/shop-tenant.context.ts
// contexts/shop-tenant.context.ts — the tenant's own fields, given per execution (identity, never secrets)
import { TenantContext } from "@agboss/core";
import { Float } from "@agboss/core/dto";

export class ShopTenantContext extends TenantContext {
  @Float({ min: 0 })
  dailyBudgetUsd!: number;
}
```

Every budget of the application, one file each in `budgets/`:

```ts file=src/billing/budgets/application-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({
  name: "application-daily-budget",
  scope: BudgetScope.Application, // the whole application, every tenant and instance
  period: BudgetPeriod.Day, // UTC: Day | Week | Month
})
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(50);
  }
}
```

```ts file=src/billing/budgets/tenant-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
import { ShopTenantContext } from "../contexts/shop-tenant.context.js";

@Budget({
  name: "tenant-daily-budget",
  scope: BudgetScope.Tenant, // one counter per tenantId
  period: BudgetPeriod.Day,
  deps: [ShopTenantContext], // the amount comes from the tenant's own data
})
export class TenantDailyBudget implements BudgetHandler {
  constructor(private readonly shopTenantContext: ShopTenantContext) {}

  maxSpend(): Usd {
    return usd(this.shopTenantContext.dailyBudgetUsd);
  }
}
```

```ts file=src/billing/budgets/tenant-monthly.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "tenant-monthly-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Month })
export class TenantMonthlyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(200); // several budgets of one scope with different periods hold at once
  }
}
```

```ts file=src/billing/budgets/execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "execution-budget", scope: BudgetScope.Execution }) // no workflow: the default
export class ExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.05); // one pass of app.execute, its child workflows included
  }
}
```

```ts file=src/billing/budgets/invoice-execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
import { InvoiceWorkflow } from "../workflows/invoice/invoice.workflow.js";

@Budget({ name: "invoice-execution-budget", scope: BudgetScope.Execution, workflow: InvoiceWorkflow })
export class InvoiceExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.2); // its own: replaces the default for executions of this workflow
  }
}
```

- The options are discriminated by `scope`: `period` is required for `Tenant` / `Application` and does
  not compile on `Execution`; `workflow: X` exists only on `Execution`.
- **Tokens, `limit()`, shared budgets (#1318):** A budget limits dollars, tokens or both: `maxSpend` and `maxTokens` in
  `@Budget({ … })` (constants, or `env.usd(…)` / `env.integer(…)` read when the application starts, no class body needed), or a
  `limit()` returning `{ maxSpend?, maxTokens? }` for an amount read from a service, in the start step's frame. Say it in one place:
  `[budget.missing-limit]` is a budget that limits nothing, `[budget.conflicting-limit]` one that declares and also has `limit()`.
  Both caps are enforced and each fails closed — an amount or a count that is no number refuses the execution before its first
  step. A call that cost `$0` but used tokens (an unpriced CLI or local model, `CostSource.Unpriced`) is spend: it is written to the
  ledger, waited for before a checkpoint and counted by `maxTokens`; `LimitError.Budget.unit` says which cap was hit
  (`BudgetUnit.Usd` or `Tokens`) beside `maxSpend?`, `spent`, `maxTokens?`, `usedTokens`. `@Workflow({ budget: ThatBudget })`
  attaches one, found without listing it in `@Application({ budgets })`; a budget's counter is keyed by its name, the scope key and
  the period — never by a workflow — so five workflows that attach one budget share one cap. Pruning ledger entries
  (`deleteByMadeAtBefore`) never lowers a counter, dollars or tokens. A trusted mesh caller's claim carries `remainingTokens`, and a
  signed run report `spend.totalTokens`, charged even when the remote run cost nothing.
- **`maxSpend()` is read once per execution**, at its start, in the start step's frame (an injected
  `ExecutionContext` or tenant context is readable), and kept for the whole execution: a resume, a
  restart and a recovery count against the same amounts.
- **Before the first step** every budget is checked: one exhausted **rejects** the execution —
  `LimitError.Budget`, `onExecutionRejected` with `code: "limit.budget"`, no thread, no record.
- **During the execution** every model call's and paid service's cost is counted the moment it is
  made, in every budget of the execution; before every agent and router step and every model call of
  an agent's loop the counters are read again (the tenant's other executions count). The first
  exhausted **stops** the execution with `LimitError.Budget` (`budget`, `scope`, `key`,
  `maxSpend`, `spent`) — into `.onError(LimitError.Budget, …)` if the step has one (actions and
  finishes only, `[graph.limit-handler-uses-model]`), else the execution fails. In a parallel launch the
  call that exhausts a budget aborts the calls in flight of every branch of the tree.
- **Nothing is reserved**: a budget is exceeded by at most the calls in flight when it was exhausted,
  plus the spend of the steps it never holds back (the undos, automatic or a side path's; the
  actions of the side path that took a limit, step by step — a paid notice there overruns by what it
  costs), plus, across instances, what the steps spend — other trees' and the tree's own on another
  instance — that read the counters before that spend was in the ledger (one write after it was
  made, #664, #727); parallel executions of one tenant
  may overrun it a little. An automatic undo is never refused
  by a budget (reference 02, section 8).
- Assembly: `[budget.execution-budget-required]`, `[budget.duplicate-execution-budget]`,
  `[budget.duplicate-default-execution-budget]`, `[budget.tenant-budget-required]`,
  `[budget.application-budget-required]`, `[budget.not-a-budget]`. The counters live in the
  application's `CostLedgerRepository` — the built-in in-memory one counts per instance and resets on
  restart (`[application.in-memory-cost-ledger]`); list `SqliteCostLedgerRepository` (reference 09).
- **The terms** (#817): **cost** is what one call cost (`UsageRecord.costUsd`, `CostLine`,
  `CostSource.Api | PriceTable | Tool | Unpriced | Unknown`, `CostCategory`); **spend** what was consumed against a
  budget (`result.spend`, `findSpentByCounter`, `spentUsd`); **usage** tokens only (`TokenUsage`).
  A record's place in the ledger is its one state `UsageRecord.ledger` (`ledgerMarkOf(record)`:
  `LedgerState.Written` with `ledgerId` + `madeAt: Date`, or `LedgerState.RecordedElsewhere`); the
  ledger saves `LedgerEntry` values only (`ledgerId`, `madeAt: Date`, `costUsd: Usd`) — every
  amount crossing a store boundary is `Usd`, a `CostReport`'s JSON keeps `…Usd: number`.

### What a service costs: `SpendRecorder`

A `@Tool` or `@Action` that calls a paid API records what one call cost; the record joins the tool
call's spend (`tool:<name>`) or the step's (`action:<name>`) and counts in every budget. Outside a
step it throws `SpendOutsideStepError` (`[spend.outside-step]`).

```ts file=src/billing/dto/tax-query.dto.ts
import { Text } from "@agboss/core/dto";

export class TaxQuery {
  @Text({ prompt: "the customer's country, ISO 3166 alpha-2" })
  country!: string;
}
```

```ts file=src/billing/dto/tax-rate.dto.ts
import { Float } from "@agboss/core/dto";

export class TaxRate {
  @Float({ prompt: "the VAT rate, 0 to 1", min: 0, max: 1 })
  rate!: number;
}
```

```ts file=src/billing/tools/tax-rate.tool.ts
import { ExecutionContext, SpendRecorder, Tool } from "@agboss/core";
import { seconds, usd } from "@agboss/core/units";
import { TaxQuery } from "../dto/tax-query.dto.js";
import { TaxRate } from "../dto/tax-rate.dto.js";

@Tool({
  name: "tax-rate-tool",
  description: "The VAT rate of a country (a paid API)",
  effect: "read-only",
  input: TaxQuery,
  output: TaxRate,
  timeout: seconds(5),
  deps: [ExecutionContext, SpendRecorder],
})
export class TaxRateTool {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  execute({ country }: TaxQuery): Promise<TaxRate> {
    this.executionContext.signal.throwIfAborted();
    this.spendRecorder.record({ service: "tax-api", cost: usd(0.001) }); // counted in every budget
    return Promise.resolve({ rate: country === "IL" ? 0.18 : 0.2 });
  }
}
```

## Model providers

A workflow and its components name **models** only; the application lists the **providers** that
serve them, in `@Application({ providers })` (never a workflow's: `[di.infrastructure-in-workflow]`),
and names its default chat provider in `@Application({ modelProvider })`. There are no built-in
providers and no `serves` patterns: a provider is a class you write, an empty one with a **driver**
or a transport with `complete(request)`.

- **The cascade**: a component's `modelProvider`, else its `@Workflow({ modelProvider })`, else the
  application's. A model nothing in the cascade serves, or a component that names no model and no
  provider, is `[model.missing-provider]`, at assembly, before any call.
- **A model's kind is its provider's**: a `ModelDriver` (what the driver functions return) speaks chat (`OpenRouterDriver`,
  `OpenAiCompatibleDriver`, `GeminiDriver`, `VertexGeminiDriver`, or a transport class) or decisions (`DecisionsDriver` — Jev and the
  other decision models in `DECISION_MODELS`, for routers, guardrails, decision judges and arbiters). A chat model
  on a decisions provider, or a decision model on a chat one, is `[model.incompatible-provider]`. So
  the application's `modelProvider` is the chat one, and a router, guardrail or arbiter on Jev names
  `modelProvider: DecisionsModelProvider` itself (or its workflow's `modelProvider` does).
- **`model` and `models`** on the provider: `model` is the default of a component that names none,
  `models` maps role names to vendor names (`{ default: "gpt-4.1", fast: "gpt-4.1-mini" }`: a component's
  `model: "fast"` is the vendor's `gpt-4.1-mini`; any other name goes to the server as written).
- A provider's `name` is optional: kebab-case, the class name in kebab-case by default (`[name.not-kebab-case]`).
  `npx agboss describe` prints `model: … → <provider>`.

```ts file=src/billing/model-providers/backup.model-provider.ts
// model-providers/backup.model-provider.ts — an OpenAI-compatible server, priced from a table
import { env, secret } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";

@ModelProvider({
  name: "backup-model-provider",
  description: "Our own inference server, used while OpenRouter's breaker is open",
  driver: OpenAiCompatibleDriver({
    baseUrl: env("BACKUP_BASE_URL", { default: "http://inference.internal:8000/v1" }),
    apiKey: secret("BACKUP_API_KEY"),
  }),
  models: { default: "backup/kimi" },
  timeout: minutes(1),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "backup/kimi": { inputPerMillion: usd(0.4), outputPerMillion: usd(1.6) },
  }),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
})
export class BackupModelProvider {}
```

```ts file=src/billing/model-providers/openrouter.model-provider.ts
// model-providers/openrouter.model-provider.ts — every policy of one provider, app-wide
import { env, secret } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  CachedPart,
  CacheRetention,
  ModelCost,
  ModelFailure,
  ModelProvider,
  OpenRouterDriver,
  PromptCaching,
  ProviderSort,
  QueueBalancingStrategy,
  RateLimitPolicy,
  Reasoning,
  RetryPolicy,
} from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";
import { BackupModelProvider } from "./backup.model-provider.js";

@ModelProvider({
  name: "openrouter-model-provider",
  description: "OpenRouter — the chat models",
  driver: OpenRouterDriver({
    apiKey: secret("OPENROUTER_API_KEY"), // read once, at start; a test needs none
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }), // a proxy or a stub
    routing: { sort: ProviderSort.Price }, // OpenRouter's routing between upstreams
  }),
  timeout: minutes(2), // per attempt, from the moment the call has room
  maxStreamDuration: minutes(5), // a streamed answer in total, whatever chunks keep coming
  cost: ModelCost.fromResponse(), // OpenRouter reports each call's cost: exact
  reasoning: Reasoning.off(), // components may override it (reasoning: Reasoning.on(…))
  promptCaching: PromptCaching.on({
    retention: CacheRetention.FiveMinutes,
    cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
  }),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3, // retries one call: one answer, one usage record, paid once
    initialDelay: seconds(1),
    maxDelay: seconds(20),
    jitter: true,
    retryOn: [ModelFailure.Timeout, ModelFailure.RateLimited, ModelFailure.ServerError],
  }),
  rateLimitPolicy: RateLimitPolicy.of({
    maxConcurrentCalls: 8, // for the whole application: every execution, tenant and instance
    perMinute: { calls: 120, tokens: 400_000 },
    balancing: QueueBalancingStrategy.TenantWeighted, // a tenant gets up to its weight per round…
    tenantWeight: (tenant) => (tenant.tenantId === "acme" ? 3 : 1), // …the policy's own, from 1
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5, // 5 failed calls within a minute open it for 30 s
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
  fallback: { provider: BackupModelProvider, models: { "moonshotai/kimi-k2.6": "backup/kimi" } },
})
export class AppOpenRouterModelProvider {}
```

```ts file=src/billing/model-providers/decisions.model-provider.ts
// model-providers/decisions.model-provider.ts — Jev and the other decision models
import { env, secret } from "@agboss/core";
import { DecisionsDriver, ModelCost, ModelProvider } from "@agboss/core/models";
import { seconds } from "@agboss/core/units";

@ModelProvider({
  name: "decisions-model-provider",
  description: "Decision models on OpenRouter's Decisions API",
  driver: DecisionsDriver({
    apiKey: secret("OPENROUTER_API_KEY"),
    baseUrl: env("OPENROUTER_BASE_URL", { default: "https://openrouter.ai/api/v1" }),
  }),
  timeout: seconds(30),
  cost: ModelCost.fromResponse(),
})
export class DecisionsModelProvider {}
```

The application's `defineEnv` declares only what the code reads with `deps: [appEnv]`; the keys
and URLs of the providers are `secret(…)` / `env(…)` in their drivers, read once at start (a test sets none:
it scripts every model).

**Pinning the host (#395):** `OpenRouterRouting` (the driver's `routing`) — `order`, `only`, `ignore` (hosts by OpenRouter's
slug, `fireworks`), `sort` (`ProviderSort`), `quantizations` (`Quantization.Bf16`, `Fp8`, …) and
`allowFallbacks` — is camelCase in TypeScript; only the request body is OpenRouter's snake_case
(`allow_fallbacks`). Pin the host and precision when results must not drift between upstreams
(evals, a benchmark): `routing: { only: ["fireworks"], quantizations: [Quantization.Bf16],
allowFallbacks: false }`. Every call's `UsageRecord.servedBy` names the host that served it
(OpenRouter's `provider`, a plain or a streamed answer). `npx agboss gate check --models` checks each
served model's endpoints: a pinned host that does not serve it, or no allowed host at a pinned
quantization, is `[model.no-matching-endpoint]`; the endpoints are never asked at start. Other drivers'
options: `OpenAiCompatibleDriver({ baseUrl, apiKey?, headers?, requestFields? })` (the request fields an
OpenAI-compatible server takes beyond the Chat Completions ones), `DecisionsDriver({ baseUrl, apiKey?, headers?, path?, knownModels? })`.
Gemini speaks its own API on no SDK (#1518): `GeminiDriver({ apiKey: secret("GEMINI_API_KEY"), baseUrl?, headers? })` (Google AI Studio)
and `VertexGeminiDriver({ project, location, credentials: secret("GCP_SERVICE_ACCOUNT_JSON"), tokenUrl?, headers? })` (Vertex AI, a region or
`"global"`; the service-account key's JSON is exchanged for an OAuth2 token, signed with `node:crypto`, never read from the machine's own
credentials); thinking is `Reasoning.on({ budget })` on Gemini 2.5 and `Reasoning.on({ effort })` on Gemini 3, the thinking is billed as output,
and an explicit `PromptCaching.on(…)` on a Gemini model is `[model.unsupported-setting]` (its caching is automatic).
AWS and Azure speak their own APIs on no SDK too (#1618): `BedrockDriver({ region, auth?, baseUrl?, headers?, guardrail?, knownModels? })`
(Bedrock's `Converse` and `ConverseStream`, SigV4-signed, `cachePoint`s, thinking with its signatures) and `AzureOpenAIDriver({ endpoint, auth, mode?, apiVersion?, deployments?, headers?, knownModels? })`
(Azure OpenAI and AI Foundry: `mode` `"deployments"` (default), `"v1"` or `"foundry"`; `deployments` maps a canonical model name — `"o4-mini"` — to the
resource's deployment name, so the capability checks stay by the canonical name). How they authenticate is a plain descriptor: `AwsAuth.iam()` (the
workload's role: environment keys, EKS Pod Identity, IRSA, ECS, EC2 — default; `agboss check` asks for no `AWS_ACCESS_KEY_ID`) or
`AwsAuth.credentials({ accessKeyId: secret(…), secretAccessKey: secret(…), sessionToken? })`; `AzureAuth.apiKey(secret(…))` or
`AzureAuth.entraId({ clientId?, tenantId?, clientSecret?, scope?, authorityHost? })` (a service principal, Workload Identity or a managed identity,
renewed before it expires); `GcpAuth.serviceAccount(secret(…))` / `GcpAuth.workloadIdentity()`. `BedrockEmbeddingsDriver` (Titan v2, Cohere Embed, Nova)
and `AzureOpenAIEmbeddingsDriver` are their embeddings; an input too long fails the call, nothing is cut.
Embeddings are a third kind (#1519, `ModelKind.Embeddings`): `OpenAiCompatibleEmbeddingsDriver({ baseUrl, apiKey?, headers?, requestFields?, maxBatchSize?, knownModels? })`,
`GeminiEmbeddingsDriver({ apiKey, baseUrl?, headers?, maxBatchSize?, knownModels? })` and `VertexGeminiEmbeddingsDriver({ project, location, credentials, tokenUrl?, headers?, maxBatchSize?, knownModels? })`;
their provider takes `timeout` and no `maxStreamDuration`, has no `fallback`, and is found by the model (the one embeddings provider that serves it,
`[model.unserved-embedding-model]`). `deps: [Embeddings]` → `embed(model, texts, { dimensions?, taskType?, modelProvider? })`: batches of
`maxBatchSize`, each request's worst case (one token per UTF-8 byte) checked against the budgets before it is sent, its input tokens priced
from the table and charged at once (inside a `@Rag`'s `retrieve` / `index` by its pipeline, once); an unpriced model in a priced table is never
sent (`ConfigError.ModelCost`). `@Rag({ embeddingModel, dimensions })` is checked at assembly (`[rag.invalid-dimensions]`); tests use
`mockEmbeddings(model, deterministicHashVector(n))`. It is the shorthand of `@Rag({ retrieval: { mode: "dense", dense } })` (#1551; `"hybrid"`
fuses words and vectors, `rrf` by default): the pipeline embeds the query once — `options.queryVector`, charged under `rag:<name>` — and hands
an index build `embedDocuments`; a source declares `static capabilities`, and `[rag.unsupported-capability]` refuses what it cannot serve.
A fallback hop must be of the same kind as its provider (`[model.incompatible-fallback-provider]`),
and a chain may not loop (`[model-provider.fallback-cycle]`).

### A custom transport: `complete(request)`

A provider that is not an OpenAI-compatible HTTP server — AWS Bedrock through its SDK, Vertex AI,
a corporate gateway with its own authorisation — `implements ModelProviderHandler` with
`complete(request)` (#385): no `driver` (both at once do not
compile and fail assembly with `[model-provider.both-modes]`), its services through `deps`. The
application's container creates it on its first call — one instance per application — and an
injected `TenantContext` reads the calling execution. Everything of the gateway runs around
`complete()` unchanged: the cascade, the budgets before the call and the ledger after it, the
`rateLimitPolicy` queue and its 429 pause, `retryPolicy`, `circuitBreakerPolicy` (readiness
`Degraded`, its `fallback` either way between HTTP and transport providers), PII masking, the answer
tools of a DTO agent, traces, and `mockModel` in `testWith` (which answers above it: `complete()` is
never called in a scripted test).

The SDK's client is a service of its own; the provider injects it:

```ts file=src/billing/services/bedrock-sdk-client.service.ts
import { Injectable } from "@agboss/core";
import {
  ModelFailure,
  ModelProviderFailureError,
  type ModelProviderMessage,
  type ModelProviderResponse,
  type ModelProviderToolDefinition,
} from "@agboss/core/models";
import { seconds } from "@agboss/core/units";

/** What the SDK takes: the framework's plain messages and tools, the tenant, the call's signal. */
export interface BedrockInvocation {
  readonly model: string;
  readonly messages: readonly ModelProviderMessage[];
  readonly tools: readonly ModelProviderToolDefinition[];
  readonly tenantId: string;
  readonly signal: AbortSignal;
}

@Injectable()
export class BedrockSdkClient {
  async invoke(invocation: BedrockInvocation): Promise<ModelProviderResponse> {
    const response = await fetch(`https://bedrock.internal/${invocation.model}`, {
      method: "POST",
      body: JSON.stringify(invocation),
      signal: invocation.signal,
    });
    if (response.status === 429) {
      const retryAfter = seconds(Number(response.headers.get("retry-after") ?? "1"));
      throw new ModelProviderFailureError({ failure: ModelFailure.RateLimited, retryAfter });
    }
    return (await response.json()) as ModelProviderResponse; // { text, toolCalls?, usage, cost? }
  }
}
```

```ts file=src/billing/model-providers/bedrock.model-provider.ts
// model-providers/bedrock.model-provider.ts — a transport: the class makes the call itself
import { TenantContext } from "@agboss/core";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  QueueBalancingStrategy,
  RateLimitPolicy,
  RetryPolicy,
  TRANSIENT_FAILURES,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "@agboss/core/models";
import { minutes, seconds, usd } from "@agboss/core/units";
import { BedrockSdkClient } from "../services/bedrock-sdk-client.service.js";

@ModelProvider({
  name: "bedrock-model-provider",
  description: "AWS Bedrock through its SDK",
  model: "bedrock/claude", // the default model of a component that names none
  timeout: minutes(2),                                  // per attempt: request.signal aborts at it
  maxStreamDuration: minutes(5),                      // the whole streamed answer, from the request, however many chunks come
  cost: ModelCost.fromPrices({
    "bedrock/claude": { inputPerMillion: usd(3), outputPerMillion: usd(15) },
  }),
  rateLimitPolicy: RateLimitPolicy.of({
    maxConcurrentCalls: 8,
    balancing: QueueBalancingStrategy.TenantRoundRobin,
  }),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3,
    initialDelay: seconds(1),
    maxDelay: seconds(20),
    jitter: true,
    retryOn: TRANSIENT_FAILURES,
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({ failureThreshold: 5, failureWindow: minutes(1), openDuration: seconds(30) }),
  deps: [BedrockSdkClient, TenantContext], // reasoning unset: off; promptCaching unset: automatic
})
export class BedrockModelProvider implements ModelProviderHandler {
  constructor(
    private readonly bedrockSdkClient: BedrockSdkClient,
    private readonly tenantContext: TenantContext,
  ) {}

  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    return this.bedrockSdkClient.invoke({
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      tenantId: this.tenantContext.tenantId, // the execution of this call
      signal: request.signal,
    });
  }
}
```

- **The request** (`ModelProviderRequest`): `model` (a fallback's mapped one), `messages`
  (`ModelProviderMessage { role: ModelProviderMessageRole, text, toolCalls?, toolCallId? }`, text
  only, masked), `tools` (`ModelProviderToolDefinition { name, description, parameters }` — the
  agent's own and its `answer-<dto>` tools), `temperature`, `maxTokens` (always
  set, #1462), `reasoning`, `promptCaching`, `signal` (pass it to the SDK; an SDK that
  ignores it is cut at `timeout` anyway, a `Timeout`).
- **The answer** (`ModelProviderResponse`): `text`, `toolCalls?` (`ModelProviderToolCall { id,
name, arguments }`), `usage` (`TokenUsage { inputTokens, outputTokens, cacheReadTokens,
cacheWriteTokens }`, as a streamed call's `result.usage` — the rate limit's tokens and the price table's), `cost?` (exact,
  `costSource: CostSource.Api`; else the table), `finishReason?` (`FinishReason.Length`).
- **Streaming** (optional, #1011): `stream(request): ModelProviderStream` — `{ textStream:
AsyncIterable<string>, result: Promise<ModelProviderStreamResult> }`, as the Vercel AI SDK's
  `streamText`; `result` is `{ usage: TokenUsage, cost?, finishReason? }` (#1311), what the plain
  answer holds beside its text — makes each chunk a `StreamEventKind.TextDelta` of `onStream`;
  without it the whole answer is one delta at the end.
  Used for a call with no tools bound (a text stream carries no tool call: those go through
  `complete()`). Same attempt runner: a failure before the first chunk is retried, one after text
  fails the call (never retried, counted once by the breaker); each wait is bound by `timeout`, and
  `result` must settle when the stream ends, fails or is aborted (`request.signal`) — after a
  failure with what the call used so far; one that never settles is a typed `Timeout`.
- **Failures**: throw `new ModelProviderFailureError({ failure: ModelFailure.…, retryAfter?, cause? })` — the
  retry policy retries the failures it lists, `RateLimited` pauses the whole queue for
  `retryAfter`, the breaker counts it. Any other error is not retried and counted by the breaker.
- **Its lifecycle** is a component's (#385 S4): created on its first call, its `onInit` → `onStart`
  (`implements OnInit, OnStart, …`) run, awaited, before that call's `complete()` — once, however
  many first calls arrive together. A failing hook fails that call with the start's error
  (`[di.hook-failed] BedrockModelProvider.onStart failed: …`), and the next call tries again. At
  `app.close()` a created transport gets `onStop` / `onDestroy` in the usual order; one never
  called gets no hook.
- `capabilities(model, connection)` is optional on a transport: given, it is checked at start like
  an HTTP provider's; absent, its models' settings are not checked (`npx agboss gate check --models`
  never creates a transport). `npx agboss describe` prints `bedrock-model-provider →
BedrockModelProvider (…) · transport: BedrockModelProvider.complete()`
  and each `model: bedrock/claude → bedrock-model-provider`; the class is in `configHash`.

### The three policies

| Policy                 | Its one duty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retryPolicy`          | retries **this** call — `RetryPolicy.exponential({ … })`, `.fixed({ maxAttempts, delay, retryOn })`; omitted: no retries; the only place backoff is set. Only the listed `ModelFailure`s are retried (`Timeout`, `RateLimited`, `ServerError`, `NetworkError`); a 4xx is the answer. `Retry-After` is honoured; a wait between attempts holds no slot                                                                                                                                                                           |
| `rateLimitPolicy`      | how many calls go out — `RateLimitPolicy.of({ maxConcurrentCalls?, perMinute?: { calls?, tokens? }, balancing? })`, at least one limit. Without it there is no limit. A call without room **waits** (never an error, never a cost): the tenant-fair queue → the 429 pause → the per-minute tokens → a slot → the per-minute calls. A 429 pauses the provider's whole queue for `Retry-After` on every instance and halves that instance's concurrency, which grows back by one a minute                                         |
| `circuitBreakerPolicy` | `CircuitBreakerPolicy.fixed({ failureThreshold, failureWindow, openDuration, halfOpenProbes? })` or `.exponential({ …, initialOpenDuration, maxOpenDuration, jitter })` (optional): that many failed calls within `failureWindow` open it; after an open it is half-open (`halfOpenProbes` calls try the provider; a success closes it, a failure opens it again). Open, calls go to the provider's `fallback` or fail fast with `ModelCallError` `model.circuit-open`. An open or half-open breaker makes readiness `Degraded` |

`fallback` is on `@ModelProvider`: a class, or `{ provider, models }`, chaining (`A → B → C`). It
answers an open or half-open breaker and a call that failed after its retries (timeout, 429, 5xx,
broken connection, refused key, unknown model, used-up quota) — never a caller's cancel, an input the
model cannot take, or a request refused as wrong (400, 422). Each hop is asked for the model its
`models` entry names, else the same role of its own `models`, else the same name; it serves its own
model strings and prices (`model.fallback-unmapped` when it does not serve it, `model.fallback-no-price`,
`model.unknown-model`) — checked at start and by `npx agboss gate check --models`. The call is recorded under
the provider that answered.

**Fairness between tenants** (`balancing`, `QueueBalancingStrategy`) — who gets a free slot:

| Strategy                         | A free slot goes to                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `TenantRoundRobin` (the default) | the waiting tenants in turn, first in first out inside one                                                        |
| `TenantLeastInFlight`            | the waiting tenant with the fewest calls in flight                                                                |
| `TenantWeighted`                 | round-robin, a tenant up to `tenantWeight(tenant)` slots per round (the policy's own function, an integer from 1) |
| `Fifo`                           | one queue in arrival order                                                                                        |

The queue is per instance; the slots, windows, pause and breaker are shared through the
application's `RateLimitRepository` (`SqliteRateLimitRepository` or your own, reference 09). Every
wait runs on the application's `Clock` — tests move it with `clock.advance(…)`.

**Starting points** — the limits from your plan's documented ones, keeping about 20 % headroom:

| Plan                                       | `maxConcurrentCalls`                  | `perMinute`                               |
| ------------------------------------------ | ------------------------------------- | ----------------------------------------- |
| a free or trial key                        | 2                                     | `{ calls: 20 }`                           |
| a small paid plan (requests per minute)    | 8                                     | `{ calls: 120 }`                          |
| a plan with requests and tokens per minute | the plan's concurrency, else RPM ÷ 30 | `{ calls: RPM × 0.8, tokens: TPM × 0.8 }` |
| a local server (one GPU)                   | its batch size                        | —                                         |

### Cost, reasoning, caching

- `ModelCost.fromResponse()` — the provider reports each call's cost (OpenRouter's `usage.cost`, the
  Decisions API): exact. `ModelCost.fromPrices({ "<model>": { inputPerMillion: usd(…),
outputPerMillion: usd(…), cacheReadPerMillion?: usd(…), cacheWritePerMillion?: usd(…) } })` — tokens × the table; a model it does
  not price is `model.no-price` at start. A call with neither fails: never silently free.
- `reasoning` (`Reasoning.on({ budget: { tokens }, effort?: ReasoningEffort.High })`, `.off()`) and `promptCaching` (`PromptCaching.on({ … })`,
  `.off()`) are the provider's defaults (unset: reasoning `off()`, caching automatic where supported; a transport's off) and overridden by a
  component (`reasoning`, `cache`).
- At start and with `npx agboss gate check --models` every model setting is checked against what its
  model supports — all problems at once (`model.unsupported-setting`, `model.unknown-model`; with
  `--models` also `model.no-matching-endpoint` for a pinned host or quantization no endpoint serves);
  nothing is substituted.

## The application

The DTO, the agent, and the workflow with its start and finish in `workflows/invoice/`:

```ts file=src/billing/dto/invoice-draft.dto.ts
import { Text } from "@agboss/core/dto";

export class InvoiceDraftDto {
  @Text({ prompt: "the invoice, with its VAT line" })
  text!: string;
}
```

```ts file=src/billing/workflows/invoice/invoice.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";

@WorkflowStart({ name: "invoice-workflow-start", description: "What to invoice", input: WorkflowStartTextDto })
export class InvoiceWorkflowStart {}
```

```ts file=src/billing/agents/invoice/invoice.agent.ts
import { Agent, inline } from "@agboss/core";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { InvoiceDraftDto } from "../../dto/invoice-draft.dto.js";
import { TaxRateTool } from "../../tools/tax-rate.tool.js";

@Agent({
  name: "invoice-agent",
  description: "Drafts an invoice with the right VAT",
  prompt: inline("Draft the invoice; look the VAT rate up with tax-rate-tool."),
  model: "moonshotai/kimi-k2.6", // served by openrouter-model-provider (backup/kimi while its breaker is open)
  input: { request: WorkflowStartTextDto },
  output: InvoiceDraftDto,
  tools: [TaxRateTool],
})
export class InvoiceAgent {}
```

```ts file=src/billing/workflows/invoice/invoice.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { InvoiceDraftDto } from "../../dto/invoice-draft.dto.js";

@WorkflowFinish({ name: "invoice-workflow-finish", description: "The draft", output: InvoiceDraftDto })
export class InvoiceWorkflowFinish {}
```

```ts file=src/billing/workflows/invoice/invoice.workflow.ts
import { Workflow, onStart, toAgent, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { InvoiceAgent } from "../../agents/invoice/invoice.agent.js";
import { InvoiceDraftDto } from "../../dto/invoice-draft.dto.js";
import { InvoiceWorkflowFinish } from "./invoice.workflow-finish.js";
import { InvoiceWorkflowStart } from "./invoice.workflow-start.js";

@Workflow({
  name: "invoice-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(InvoiceWorkflowStart)
      .toAgent(InvoiceAgent)
      .toFinish(InvoiceWorkflowFinish),
  ],
  executionLimits: { maxSteps: 2 },
})
export class InvoiceWorkflow {}
```

```ts file=src/billing.application.ts
import { Application } from "@agboss/core";
import { ApplicationDailyBudget } from "./billing/budgets/application-daily.budget.js";
import { ExecutionBudget } from "./billing/budgets/execution.budget.js";
import { InvoiceExecutionBudget } from "./billing/budgets/invoice-execution.budget.js";
import { TenantDailyBudget } from "./billing/budgets/tenant-daily.budget.js";
import { TenantMonthlyBudget } from "./billing/budgets/tenant-monthly.budget.js";
import { ShopTenantContext } from "./billing/contexts/shop-tenant.context.js";
import { BackupModelProvider } from "./billing/model-providers/backup.model-provider.js";
import { AppOpenRouterModelProvider } from "./billing/model-providers/openrouter.model-provider.js";
import { InvoiceWorkflow } from "./billing/workflows/invoice/invoice.workflow.js";

@Application({
  name: "billing-application",
  version: "1.0.0",
  tenantContext: ShopTenantContext,
  workflows: [InvoiceWorkflow],
  budgets: [
    ApplicationDailyBudget,
    TenantDailyBudget,
    TenantMonthlyBudget,
    ExecutionBudget,
    InvoiceExecutionBudget,
  ],
  modelProvider: AppOpenRouterModelProvider, // explicit: the chat provider of every agent here
  providers: [AppOpenRouterModelProvider, BackupModelProvider], // the fallback is listed too
})
export class BillingApplication {}
```

Each execution names its tenant; the tenant's fields come with it (from your own server-side tenant
data, never from the request body):

<!-- snippet-context
import { createApp } from "@agboss/core";
import { BillingApplication } from "./src/billing.application.js";
import { InvoiceWorkflowStart } from "./src/billing/workflows/invoice/invoice.workflow-start.js";
-->

```ts
const app = await createApp(BillingApplication, { profile: "prod" });

const result = await app.execute(
  InvoiceWorkflowStart,
  { text: "Invoice 3 hours of consulting to Acme Ltd, Israel" },
  { tenant: { tenantId: "acme", dailyBudgetUsd: 5 } },
);

// every result carries its spend: total, calls, by category, model and caller, and every call in order
console.log(result.spend.totalUsd, result.spend.calls, result.spend.byCategory.tools);
for (const call of result.spend.trace) console.log(call.caller, call.model, call.costUsd);
await app.close();
```

**A lost pass's cost is not known (#853):** a model call sent by a pass that dies before its answer (a `kill -9`, a frozen instance) leaves no amount — the recovery or the resume that takes the tree over and runs the step again records one ledger entry per lost pass first: `CostSource.Unknown`, `costUsd` 0, under `unknown:<rootExecutionId>:<step>:<task>:<lease token of the lost pass>` (`UsageRecord.ledgerKey`), so two takers, or a re-run lost in turn, write it once, and a second lost pass gets its own; a budget counts it as nothing. `result.spend.unknownCalls` (and the CLI's total, `… of unknown cost`) counts them next to `totalUsd` / `calls`, which hold only known costs; `agboss.instance.costs.unknown` (`{pass}`, `workflow`) adds them as the pass records them — whether the execution then finishes, fails or is cancelled (#875; a pass lost again before its checkpoint has its taker record them again, counted again) — and a takeover whose read of the lost passes fails (logged `cost.unknown-unrecorded`, none recorded) adds one to `agboss.instance.costs.unknown_unrecorded` (`{read}`, `workflow`). Found from the tree's audit log (a takeover at the head checkpoint from a lease that expired) and the checkpoint (no write there finished the step's task — a pause's, its resume's or an error's does not): nothing is written on a pass that takes no tree over. Limits: Unknown is "maybe nothing" — a taker that died before it ran the step is a lost pass too; only an agent's or a model router's step of the root workflow (a branch too, one cancelled before it runs included) records one — a call inside a child workflow and a lease released by a graceful stop past `shutdownTimeout` are not counted.

`spend.byCategory` has every key — `agents`, `routing`, `guardrails`, `review`, `tools`, `memory`,
`rag`, `files`, `pii`, `arbiters`, `pauses`; callers are named `tool:<name>`, `action:<name>`,
`router:<name>`, `guardrail:<name>`, `arbiter:<name>`, `memory:<name>`, `rag:<name>`,
`reranker:<name>`, `pii:<name>`, `files:<name>`, `channel-interpreter:<name>`, or the agent's name.
Every amount is `Usd`; `spend` also carries tokens — `inputTokens`, `outputTokens`,
`cacheReadTokens`, `cacheWriteTokens`, `totalTokens` — and is built with `CostReport.empty()`,
`CostReport.sum(reports)` or `CostReport.fromUsage(records)`.

## Testing the money

An exhausted budget is reached the real way — a budget mocked low and a scripted cost; there is no
`limits` option. Scripted models answer above the providers, so the rate limit and the breaker
never slow a test down.

```ts file=tests/billing/workflows/invoice/invoice.workflow.test.ts
import { expect } from "vitest";
import { LimitError, BudgetScope } from "@agboss/core";
import { callTool, replyWith, testWith } from "@agboss/core/testing";
import { usd } from "@agboss/core/units";
import { BillingApplication } from "../../../../src/billing.application.js";
import { InvoiceAgent } from "../../../../src/billing/agents/invoice/invoice.agent.js";
import { InvoiceExecutionBudget } from "../../../../src/billing/budgets/invoice-execution.budget.js";
import { InvoiceDraftDto } from "../../../../src/billing/dto/invoice-draft.dto.js";
import { TaxRateTool } from "../../../../src/billing/tools/tax-rate.tool.js";
import { InvoiceWorkflowStart } from "../../../../src/billing/workflows/invoice/invoice.workflow-start.js";

const test = testWith(BillingApplication);

const TENANT = { tenant: { tenantId: "acme", dailyBudgetUsd: 5 } } as const;

test("a tool's recorded cost is in the spend", async ({ app, mockModel }) => {
  mockModel(InvoiceAgent).thenReturn(
    callTool(TaxRateTool, { country: "IL" }),
    replyWith(InvoiceDraftDto, { text: "3 h × $100 + 18% VAT" }),
  );

  const result = await app.execute(InvoiceWorkflowStart, { text: "invoice Acme" }, TENANT);

  expect(result.spend.byCategory.tools).toBeCloseTo(0.001);
});

test("a cost that exhausts the execution budget stops the agent before its next call", async ({
  app,
  mockModel,
  mockService,
}) => {
  mockService(InvoiceExecutionBudget).maxSpend.mockReturnValue(usd(0.0005));
  mockModel(InvoiceAgent).thenReturn(callTool(TaxRateTool, { country: "IL" })); // the tool records $0.001

  const run = app.execute(InvoiceWorkflowStart, { text: "invoice Acme" }, TENANT);

  await expect(run).rejects.toFailWith(LimitError.Budget, { scope: BudgetScope.Execution });
});
```

A scripted answer can carry a cost too — `replyWith(InvoiceDraftDto, { … }, { cost: usd(0.02) })` —
which stops the execution before its next agent or router step.

## Pitfalls

- A budget amount read from the request: `maxSpend()` reads trusted data — a tenant context the
  server fills, a billing service.
- Retries in a service around a model call: the provider's `retryPolicy` is the only backoff.
- A rate limit per tenant through budgets: budgets are money; capacity is `rateLimitPolicy` and its
  `balancing`.
- Naming no `modelProvider` on the application, or a Jev router without its decisions provider: `[model.missing-provider]` or `[model.incompatible-provider]`.
- Expecting the in-memory ledger to share counters: each instance counts alone — list
  `SqliteCostLedgerRepository` (or your own) in production.
