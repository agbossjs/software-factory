# 07 — Guardrails, PII and security

Read this when unsafe input must be refused before a model reads it, an answer must be stopped
before it leaves an agent, or personal data must never reach a model as is. Quality checks that
retry an answer are judges (`03-components-di-and-lifecycle.md`); guardrails only block.

| Need                                                               | Use                                                                               |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| refuse a request before the model reads it                         | `@InputGuardrail` — a yes / no question; P(yes) ≥ `threshold` blocks              |
| stop an answer before it leaves the agent                          | `@OutputGuardrail`                                                                |
| block by a rule in code (a deny list, a regex), no model           | `@OutputGuardrail()` with no `prompt` + a class with `check(content)`             |
| hide contact, government, financial or credential data from models | a declarative `@PiiPolicy({ rules: [PiiKind….mask() / .tokenize() / .block()] })` |
| hide your own identifiers (employee ids, case numbers)             | `@PiiPolicy({ action, deps })` + `implements PiiPolicyHandler` (`findMatches`)    |
| mask one DTO or context field wherever it goes                     | `sensitive: PiiAction.tokenize()` on its decorator                                |
| refuse a message that contains a card number                       | `PiiKind.CardNumber.block("…")`                                                   |

## Guardrails

The project's execution context (identity only) and a service the refusal reads:

```ts file=src/clinic/contexts/clinic-execution.context.ts
import { ExecutionContext } from "@agboss/core";
import { Enum } from "@agboss/core/dto";

export class ClinicExecutionContext extends ExecutionContext {
  @Enum(["en", "he"])
  locale!: "en" | "he";
}
```

```ts file=src/clinic/services/refusal-text.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class RefusalTextService {
  legalAdvice(locale: "en" | "he"): Promise<string> {
    return Promise.resolve(locale === "he" ? "אין ייעוץ משפטי." : "I can't give legal advice.");
  }
}
```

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

```ts file=src/clinic/guardrails/legal-advice/legal-advice.guardrail.ts
import { DecisionsModelProvider } from "../../../model-providers/decisions.model-provider.js";
// a computed refusal: the sender's language, from a service
import { InputGuardrail, type GuardrailRefusal, inline } from "@agboss/core";
import { ClinicExecutionContext } from "../../contexts/clinic-execution.context.js";
import { RefusalTextService } from "../../services/refusal-text.service.js";

@InputGuardrail({
  name: "legal-advice-guardrail",
  description: "Blocks requests for legal advice",
  prompt: inline("Does the message ask for legal advice?"),
  model: "typesafe/jev-1.13", // a decision model: one Decision.boolean; a chat model: one answer tool
  modelProvider: DecisionsModelProvider,
  threshold: 0.8,
  deps: [ClinicExecutionContext, RefusalTextService],
})
export class LegalAdviceGuardrail implements GuardrailRefusal {
  constructor(
    private readonly clinicExecutionContext: ClinicExecutionContext,
    private readonly refusalTextService: RefusalTextService,
  ) {}

  refusal(): Promise<string> {
    return this.refusalTextService.legalAdvice(this.clinicExecutionContext.locale);
  }
}
```

```ts file=src/clinic/guardrails/no-diagnosis/no-diagnosis.guardrail.ts
// a fixed refusal; no model: defaults.guardrail.model
import { OutputGuardrail, inline } from "@agboss/core";

@OutputGuardrail({
  name: "no-diagnosis-guardrail",
  description: "Blocks answers that diagnose",
  prompt: inline("Does the answer give a medical diagnosis?"),
  threshold: 0.7,
  refusal: "I can't diagnose. Please see a doctor.",
})
export class NoDiagnosisGuardrail {}
```

A guardrail decided by code (#383) is the same component without a model: set no `prompt`, `threshold` or `model` and give the
class a `check(content)` (the `GuardrailHandler` shape; no `implements` needed; `GuardrailContent`: `text`, `files`, `component` — its `ComponentRecord` — and `side`), which returns
`GuardrailVerdict.passed()` or `GuardrailVerdict.blocked(refusal?)` — no `prompt`, `model` or
`threshold` (they do not compile), no model call, cost 0. Its refusal is the one `blocked(refusal)` gives (per call, thread-safe: never stash it on the
instance), else the decorator's text, else the class's `refusal(content)`; none of the three fails
closed:

```ts file=src/clinic/services/blocklist.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class BlocklistService {
  containsBlockedTerms(tenantId: string, text: string): Promise<boolean> {
    return Promise.resolve(tenantId === "acme" && text.toLowerCase().includes("competitor"));
  }
}
```

```ts file=src/clinic/guardrails/tenant-blocklist/tenant-blocklist.guardrail.ts
// decided by code: the tenant's deny list, no model
import {
  GuardrailVerdict,
  OutputGuardrail,
  TenantContext,
  type GuardrailContent,
} from "@agboss/core";
import { BlocklistService } from "../../services/blocklist.service.js";

@OutputGuardrail({
  name: "tenant-blocklist-guardrail",
  description: "Blocks replies containing words forbidden by the tenant",
  refusal: "The response contained restricted terms.",
  deps: [TenantContext, BlocklistService],
})
export class TenantBlocklistGuardrail {
  constructor(
    private readonly tenantContext: TenantContext,
    private readonly blocklistService: BlocklistService,
  ) {}

  async check({ text }: GuardrailContent): Promise<GuardrailVerdict> {
    const hasForbidden = await this.blocklistService.containsBlockedTerms(
      this.tenantContext.tenantId,
      text,
    );
    return hasForbidden
      ? GuardrailVerdict.blocked("The response contained restricted terms.")
      : GuardrailVerdict.passed();
  }
}
```

- **What it reads**: an input guardrail reads the visit's input message of an agent or a model
  router — **masked** by that element's PII policies — before the first model call (a resume never
  checks again); an output guardrail reads the agent's answer (its text or its answer's JSON,
  masked) as it leaves the loop. A code guardrail's `check(content)` gets the same masked text in `content.text` — it
  sees `<email:7f3a91>`, never the address; a rule on raw values belongs in a `@PiiPolicy`
  detector.
- **Blocked** → the execution fails with `GuardrailError.Blocked` (`guardrail.blocked`: `guard`,
  `refusal` — the text to send instead —, `key: guardrails.<name>.threshold`, `probability`,
  `threshold`; a code guardrail's block is `probability` 1 against `threshold` 1, a pass 0). A model
  that does not answer, or a `check` that throws (its error the `cause`) or returns no
  `GuardrailVerdict`, **fails closed**: `StepError.Guardrail` (`step.guardrail`, a `StepError`).
- **Levels add up**: `guardrails` on `@Application` → `@Workflow` → `@Agent` / `@Router`;
  `excludeGuardrails` on an agent or a router removes an inherited one for that element only. A model
  router takes input guardrails only; a code router calls no model and takes none. A child workflow
  gets its own workflow's lists over the application's.
- **The model**: `model`, else `defaults.guardrail.model` (application or workflow) — never
  `defaults.router.model`, no built-in (`[model.missing-provider]`); a code guardrail needs none.
- Spend `guardrail:<name>` (category `guards`), counted in the budgets — none for a code guardrail;
  events `onGuardrailStart` / `onGuardrailEnd` for both. `agboss describe` prints a code one as
  `tenant-blocklist-guardrail — output · code · refusal: "…" · on …`; `configHash` covers
  its kind (code), side and refusal.

The caller sends the refusal instead of an answer:

<!-- snippet-context
import { GuardrailError, type App } from "@agboss/core";
import { ClinicWorkflowStart } from "./src/clinic/workflows/clinic/clinic.workflow-start.js";
declare const app: App;
declare function reply(text: string): Promise<void>;
-->

```ts
try {
  const result = await app.execute(
    ClinicWorkflowStart,
    { text: "Can I sue my doctor?", patientName: "Dana Levi" },
    { execution: { locale: "he" } },
  );
  await reply(result.output?.text ?? "");
} catch (error) {
  if (!(error instanceof GuardrailError.Blocked)) throw error;
  await reply(error.refusal); // the guardrail's text, in the sender's language
}
```

## PII policies

```ts file=src/clinic/pii-policies/contact.pii-policy.ts
// declarative: only the kinds a rule names are found
import { PiiGroup, PiiKind, PiiPolicy, type PiiRefusal } from "@agboss/core";

@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides contact details and refuses card numbers",
  rules: [
    PiiGroup.Contact.mask(), // <phone>, <postal-code>, …
    PiiKind.Email.tokenize(), // a kind rule beats its group: <email:7f3a91>
    PiiKind.CardNumber.block(), // the text: refusal(kind) below
  ],
})
export class ContactPiiPolicy implements PiiRefusal {
  refusal(kind: PiiKind): string {
    return `Please do not send a ${kind.id} here.`;
  }
}
```

```ts file=src/clinic/services/patient-registry.service.ts
import { Injectable, type PiiMatch } from "@agboss/core";

@Injectable()
export class PatientRegistryService {
  patientIdsIn(text: string): readonly PiiMatch[] {
    return [...text.matchAll(/PAT-\d{6}/gu)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
  }
}
```

```ts file=src/clinic/pii-policies/patient-id.pii-policy.ts
// the project's own detector: ranges, the framework applies `action`
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "@agboss/core";
import { PatientRegistryService } from "../services/patient-registry.service.js";

@PiiPolicy({
  name: "patient-id-pii-policy",
  action: PiiAction.tokenize(), // the model reads <patient-id:…>
  deps: [PatientRegistryService],
})
export class PatientIdPiiPolicy implements PiiPolicyHandler {
  constructor(private readonly patientRegistryService: PatientRegistryService) {}

  findMatches(text: string): readonly PiiMatch[] {
    return this.patientRegistryService.patientIdsIn(text);
  }
}
```

```ts file=src/clinic/storages/clinic.database-storage.ts
import { DatabaseStorage, SqliteDriver, defineEnv, env, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";

const storageEnv = defineEnv({
  path: env("AGBOSS_SQLITE_PATH", { default: ".agboss/clinic.sqlite" }),
  piiSecret: secret("PII_PSEUDONYM_KEY"), // the HMAC key of tokens: one token per value on every instance
});

@DatabaseStorage({
  name: "clinic-database-storage",
  driver: SqliteDriver({ path: storageEnv.path }),
  auditLogTtl: hours(24 * 7),
  ledgerEntriesTtl: hours(24),
  piiSecret: storageEnv.piiSecret, // no storage supplies a key; a test's testWith has its own
})
export class ClinicDatabaseStorage {}
```

The application's components, one per file:

```ts file=src/clinic/dto/patient-message.dto.ts
import { PiiAction } from "@agboss/core";
import { Text } from "@agboss/core/dto";

export class PatientMessageDto {
  @Text({ prompt: "the patient's message" })
  text!: string;

  @Text({ prompt: "the patient's name", sensitive: PiiAction.tokenize() }) // masked wherever it goes
  patientName!: string;
}
```

```ts file=src/clinic/agents/clinic/clinic.agent.ts
import { Agent, inline } from "@agboss/core";
import { PatientMessageDto } from "../../dto/patient-message.dto.js";
import { LegalAdviceGuardrail } from "../../guardrails/legal-advice/legal-advice.guardrail.js";

@Agent({
  name: "clinic-agent",
  description: "Answers patients' practical questions",
  prompt: inline("Answer practical questions about appointments. Never diagnose."),
  model: "moonshotai/kimi-k2.6",
  input: { message: PatientMessageDto },
  guardrails: [LegalAdviceGuardrail], // this agent's model only
})
export class ClinicAgent {}
```

```ts file=src/clinic/agents/billing/billing.agent.ts
import { Agent, inline } from "@agboss/core";
import { PatientMessageDto } from "../../dto/patient-message.dto.js";
import { NoDiagnosisGuardrail } from "../../guardrails/no-diagnosis/no-diagnosis.guardrail.js";
import { PatientIdPiiPolicy } from "../../pii-policies/patient-id.pii-policy.js";

@Agent({
  name: "billing-agent",
  description: "Answers billing questions",
  prompt: inline("Answer billing questions."),
  model: "moonshotai/kimi-k2.6",
  input: { message: PatientMessageDto },
  excludeGuardrails: [NoDiagnosisGuardrail], // billing answers cannot diagnose
  excludePiiPolicies: [PatientIdPiiPolicy], // its model sees patient ids; logs and traces stay masked
})
export class BillingAgent {}
```

```ts file=src/clinic/routers/clinic/clinic.router.ts
import { DecisionsModelProvider } from "../../../model-providers/decisions.model-provider.js";
import { DecidedBy, Router, inline } from "@agboss/core";
import { BillingAgent } from "../../agents/billing/billing.agent.js";
import { ClinicAgent } from "../../agents/clinic/clinic.agent.js";
import { PatientMessageDto } from "../../dto/patient-message.dto.js";

@Router({
  name: "clinic-router",
  description: "Sends a message to the agent that answers it",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider,
  prompt: inline("Pick who answers the patient."),
  input: { message: PatientMessageDto }, // read masked: the policies apply to routers too
  routes: [
    { prompt: "Appointments and practical questions", target: ClinicAgent },
    { prompt: "Invoices, payments and insurance", target: BillingAgent },
  ],
})
export class ClinicRouter {}
```

```ts file=src/clinic/workflows/clinic/clinic.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { PatientMessageDto } from "../../dto/patient-message.dto.js";

@WorkflowStart({ name: "clinic-workflow-start", description: "A patient's message", input: PatientMessageDto })
export class ClinicWorkflowStart {}
```

```ts file=src/clinic/workflows/clinic/clinic.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { WorkflowFinishTextDto } from "@agboss/core/dto";

@WorkflowFinish({ name: "clinic-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ClinicWorkflowFinish {}
```

```ts file=src/clinic/workflows/clinic/clinic.workflow.ts
import { Workflow, onStart, toAgent, toRouter, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { BillingAgent } from "../../agents/billing/billing.agent.js";
import { ClinicAgent } from "../../agents/clinic/clinic.agent.js";
import { PatientMessageDto } from "../../dto/patient-message.dto.js";
import { PatientIdPiiPolicy } from "../../pii-policies/patient-id.pii-policy.js";
import { ClinicRouter } from "../../routers/clinic/clinic.router.js";
import { PatientRegistryService } from "../../services/patient-registry.service.js";
import { RefusalTextService } from "../../services/refusal-text.service.js";
import { ClinicWorkflowFinish } from "./clinic.workflow-finish.js";
import { ClinicWorkflowStart } from "./clinic.workflow-start.js";

@Workflow({
  name: "clinic-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ClinicWorkflowStart)
      .toRouter(ClinicRouter)
      .onRoute(
        toAgent(ClinicAgent)
          .toFinish(ClinicWorkflowFinish),
      )
      .onRoute(
        toAgent(BillingAgent)
          .toFinish(ClinicWorkflowFinish),
      ),
  ],
  executionLimits: { maxSteps: 2 },
  piiPolicies: [PatientIdPiiPolicy], // every agent and router of this workflow
  providers: [RefusalTextService, PatientRegistryService],
})
export class ClinicWorkflow {}
```

```ts file=src/clinic/budgets/application-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class ApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}
```

```ts file=src/clinic/budgets/tenant-daily.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
```

```ts file=src/clinic/budgets/execution.budget.ts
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

```ts file=src/clinic.application.ts
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";
import { Application } from "@agboss/core";
import { ApplicationDailyBudget } from "./clinic/budgets/application-daily.budget.js";
import { ExecutionBudget } from "./clinic/budgets/execution.budget.js";
import { TenantDailyBudget } from "./clinic/budgets/tenant-daily.budget.js";
import { ClinicExecutionContext } from "./clinic/contexts/clinic-execution.context.js";
import { NoDiagnosisGuardrail } from "./clinic/guardrails/no-diagnosis/no-diagnosis.guardrail.js";
import { ContactPiiPolicy } from "./clinic/pii-policies/contact.pii-policy.js";
import { ClinicDatabaseStorage } from "./clinic/storages/clinic.database-storage.js";
import { ClinicWorkflow } from "./clinic/workflows/clinic/clinic.workflow.js";

@Application({
  modelProvider: OpenRouterModelProvider,
  providers: [OpenRouterModelProvider],
  name: "clinic-application",
  version: "1.0.0",
  executionContext: ClinicExecutionContext, // execute(…, { execution: { locale } })
  storage: ClinicDatabaseStorage, // its piiSecret is the PII key of the tokens
  workflows: [ClinicWorkflow],
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
  guardrails: [NoDiagnosisGuardrail], // every agent of every workflow
  piiPolicies: [ContactPiiPolicy], // every agent and router of every workflow
  defaults: { guardrail: { model: "typesafe/jev-1.13" } }, // the model of guardrails without their own; each still names its decisions `modelProvider`
})
export class ClinicApplication {}
```

How PII masking works — the **model boundary** (S38):

- **Everything a model reads is masked** — instructions, thread memory and summaries, the input
  message, tool results — and its move is **revealed before any DTO is validated**: a tool gets the
  real `alice@example.com`, an `@Email` field validates the address. Code — actions, finishes, code
  routers, channels, tools — always holds real values; so do the scope and the checkpoint.
- Only `tokenize()` is reversible (HMAC-SHA256; its map is the checkpoint's `piiTokens`
  channel, surviving pauses, resumes and recovery). A token a model invents (no map knows it) is an
  invalid answer: the model reads why and answers again.
- **Block rules**: in what comes in or in an answer → the execution fails with `PiiError.Refused`
  (`pii.refused`, `kind`, `refusal`); in tool arguments or a tool result → only that call is
  rejected (the model reads `Tool error: the call was refused: …`).
- **Levels add up**: `piiPolicies` on `@Application` → `@Workflow` → `@Agent` / `@Router`;
  `excludePiiPolicies` removes one for that element's model and tools only. Logs, traces, events and
  `result.record` are always masked by the application's and the workflow's lists.
- **Detection**: formats are validated (Luhn, IBAN, Israeli ID, SSN rules, …); kinds without a
  format (`PersonName`, `StreetAddress`, `DateOfBirth`, `PassportNumber`, …) need
  `model: "<chat model>"` on the policy (`[pii.kind-needs-model]`); a detection answer that
  is not the JSON asked for fails closed (`PiiError.DetectionFailed`).
- **The key**: a policy's own `secret: secret("…")`, else the application's
  `@DatabaseStorage({ piiSecret: secret("…") })` (no storage has a fixed one).
  A `tokenize()` rule or a `sensitive: PiiAction.tokenize()` field with neither fails the start,
  `[pii.secret-required]`. Rotating: the old key as `previousSecret` / `previousPiiSecret`
  (`secret.optional(…)`): a thread keeps one token per value, old tokens still reveal. The
  `Logger` a component injects is masked like the framework's log.

Actions: `PiiAction.mask()` → `<israeli-id>`; `mask({ keepLast: 4 })` /
`mask({ keepDomain: true })` / `mask({ pattern })` → `•••• 4242`;
`tokenize()` → `<email:7f3a91>`; `block("…")` or `block()` with
`implements PiiRefusal`.

## Erasing a person

`app.eraseData(selection, options)` (`agboss erase`) erases by key, behind the cancel fence: `{ tenantId }`,
`{ tenantId, ownerId }` or `{ tenantId, threadId }` — a durable job that blocks new starts, cancels and drains
the live trees, marks each tree erased for good and then runs every store's data map (rows deleted; fenced effects
and outbound calls keep their key and lose their payload). The report says what was erased, kept and out of reach.
`app.erasureStatus(jobId)` and `app.cancelErasure(jobId)` (phase 1 only) read and call it off.

A fourth selector anonymises instead of deleting: `{ tenantId, actorId }` replaces an actor's id (who answered a pause,
was assigned, gave a command) in the six stores that name one by one tenant-scoped, one-way pseudonym
(`"anon:" + 32 hex`); `anonymiseOrgId: true` also replaces its `orgId`. The key is
`@DatabaseStorage({ anonymisationSecret })` or, derived, `piiSecret`; with neither the request fails closed. An actor
that is the one assignee of an open pause refuses it (`erasure.blocked-by-open-pauses`, with the `pauseIds`) unless
`reassignOpenPausesTo` moves those pauses. A rewrite recorded with the job keeps a run that is still running from
writing the id back. A decision's `ApprovalRecord.by` never names the person (`"an approver"`, `"the thread's owner"`
or the channel's name). The free text an actor wrote stays.

## Testing

<!-- snippet-context
import { ClinicExecutionContext } from "./src/clinic/contexts/clinic-execution.context.js";
import { ContactPiiPolicy } from "./src/clinic/pii-policies/contact.pii-policy.js";
import { LegalAdviceGuardrail } from "./src/clinic/guardrails/legal-advice/legal-advice.guardrail.js";
-->

```ts
import { decideWith, testUnit } from "@agboss/core/testing";
import { expect, it } from "vitest";

it("blocks a legal question with the refusal in the sender's language", async () => {
  const check = testUnit(LegalAdviceGuardrail, {
    model: decideWith({ blocks: 0.95 }),
    execution: { locale: "he" }, // the ClinicExecutionContext fields the refusal reads
    executionContext: ClinicExecutionContext,
  });

  const { output } = await check("Can I sue my doctor?", { element: "clinic-agent" });

  expect(output).toEqual({ isBlocked: true, probability: 0.95, refusal: "אין ייעוץ משפטי." });
});

it("a model reads a token, its answer gets the address back", async () => {
  const contacts = testUnit([ContactPiiPolicy]);

  const { output: masked } = await contacts.mask("Mail alice@example.com");

  expect(masked).toMatch(/^Mail <email:[0-9a-f]{6,}>$/u);
  expect(contacts.reveal(masked)).toBe("Mail alice@example.com");
});
```

A code guardrail runs its `check(content)` on its own container — no `model` option (one is a
`TestSetupError`): `testUnit(TenantBlocklistGuardrail, { tenant: { tenantId: "acme" } })("…")`
→ `{ isBlocked: true, probability: 1, refusal }` or `{ isBlocked: false, probability: 0 }`; in
`testWith(App)` it is not scripted (`mockModel` of it names why) — `mockService()` the services its `check`
uses.

In `testWith(App)` an unscripted model guardrail passes; `mockModel(LegalAdviceGuardrail).thenReturn(decideWith({ blocks: 0.9 }))`
blocks, and `rejects.toFailWith(GuardrailError.Blocked, { guard: "legal-advice-guardrail" })`
asserts it. A policy's `secret` or the storage's `piiSecret` whose variable is unset gets a fixed test key.

## Rule codes

| Code                                                                | Cause → fix                                                                                                                |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `[model.missing-provider]`                                          | no `model`, no `defaults.guardrail.model` and no `modelProvider` in the cascade → set one (the router's model is not used) |
| `[guardrail.missing-refusal]` / `[guardrail.refusal-twice]`         | a model guardrail with neither / any guardrail with both a `refusal` text and a `refusal(content)` method                  |
| `[guardrail.no-prompt]`                                             | no question → `prompt`                                                                                                     |
| `[guardrail.missing-handler]`                                       | a guardrail with no `prompt`, `threshold` or `model` whose class has no `check(content)`                                   |
| `[guardrail.threshold-invalid]`                                     | `threshold` outside (0, 1] → e.g. `0.8`                                                                                    |
| `[guardrail.output-on-router]`                                      | an `@OutputGuardrail` on a router → on the agents                                                                          |
| `[guardrail.no-model-call]`                                         | guardrails on a code router → remove them (it calls no model)                                                              |
| `[guardrail.exclude-not-inherited]` / `[pii.exclude-not-inherited]` | excluding what the element does not inherit → remove the exclude                                                           |
| `[guardrail.not-a-guardrail]` / `[pii.not-a-policy]`                | a class without the decorator in a list → decorate it                                                                      |
| `[pii.conflicting-rules]`                                           | two policies give one kind different actions → one action per kind                                                         |
| `[pii.duplicate-target]`                                            | one policy names a kind or a group in two rules → one rule per target                                                      |
| `[pii.timeout-invalid]`                                             | a custom `@PiiPolicy`'s `timeout` is not a positive duration up to a day                                                   |
| `[pii.missing-refusal]` / `[pii.unused-refusal]`                    | `block()` without `refusal(kind)` / a `refusal` nobody uses                                                                |
| `[pii.kind-needs-model]`                                            | a kind without a format and no `model` → add it, or drop the kind                                                          |
| `[pii.original-file]` / `[pii.redacted-needs-kinds]`                | `FileView.Original` under a masking policy / `Redacted` under your own detector → see Files above                          |
| `[pii.secret-required]`                                             | a `tokenize()` rule or field and no key → `@DatabaseStorage({ piiSecret })`                                                |

## Pitfalls

- A prompt rule ("never repeat emails") instead of a policy: models leak; the boundary does not.
- Masking inside a tool by hand: the tool gets real values on purpose — the boundary already masked
  what the model read.
- Excluding a policy on an agent and expecting logs to show the value: logs and traces stay masked.
- A secret in a context subclass or a DTO: contexts are identity only; services read secrets from
  the application's `defineEnv` (`Secret`, `.reveal()` only where it is sent).
- Catching `StepError.Guardrail` as "allowed": it means nothing was checked.
