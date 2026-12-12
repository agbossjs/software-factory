# 13 — Migrating from LangGraph

Read this when you move an existing LangGraph graph — `@langchain/langgraph` in TypeScript or
`langgraph` in Python — to AGBoss: a `StateAnnotation` / `TypedDict` state, `addConditionalEdges`,
`Command({ goto })`, `Send` fan-outs, `interrupt()`. The algorithm has four steps. Do them in order
and do not translate node by node before step 1 is done: a line-by-line port keeps every design
problem of the old graph and adds the compiler's complaints on top.

Four mistakes a direct port makes, each prevented by one step:

1. **One "God DTO" for the whole state**, every field optional — the paths then say nothing and every
   node reads everything. Step 1 slices the state into one narrow DTO per thing a node produces.
2. **One `@Router` per `addConditionalEdges`**, even where the edge only reads what an agent just
   decided. An agent's own decision is its output: `output: oneOf(A, B)` + `.toOneOf([…])`.
   A `@Router` is for a decision of its own — by code (`DecidedBy.Code`) or a classifier model
   (`DecidedBy.Model`).
3. **A review loop without `historyOf`** — `[input.outdated-on-path]` on the reviewer. Step 2 says
   where each one goes.
4. **State interpolated into the prompt** (`` `Review: ${state.draft}` ``). A prompt is static
   instructions; what a node reads is its `input`, which comes in its own input message. A
   `{{input.…}}` in a prompt is `[prompt.input-in-instructions]`, and a prompt that changes per
   execution loses the provider's prompt cache.

Then: `01-composition-and-architecture.md` for the primitives, `02-flow-dsl-all-combinations.md` for
the paths, `05-channels-and-human-in-the-loop.md` for pauses, `10-testing-vcr-and-evals.md` for tests.

## Step 1 — The read / write matrix: from one state to narrow DTOs

List every node of the graph with the state keys it **reads** and the keys it **writes**, and where
the graph goes after it. Read the code, not the names: a key read in a prompt template is read; a key
returned in the node's update is written; a key read only by a conditional edge is a routing flag.
The graph below (Step 3's "before") gives:

| Node          | Reads                                                   | Writes                               | Then                                                               |
| ------------- | ------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `classify`    | `message`                                               | `category`                           | `category === "refund"` → `plan`, else `END`                       |
| `plan`        | `orderId`, `message`                                    | `questions`                          | one `Send("research")` per question                                |
| `research`    | `orderId`, `question` (only inside its `Send`)          | `findings` (a reducer: concatenated) | `write`                                                            |
| `write`       | `message`, `findings`, `draft`, `critique`, `revisions` | `draft`, `refundCents`, `revisions`  | `review`                                                           |
| `review`      | `draft`, `findings`                                     | `approved`, `critique`               | `approved` → `routeBySize`; `revisions >= 3` → `END`; else `write` |
| `routeBySize` | `refundCents`                                           | —                                    | `Command({ goto })`: `signOff` or `issueRefund`                    |
| `signOff`     | `draft`, `refundCents`                                  | `approved` (from `interrupt`)        | `approved` → `issueRefund`, else `END`                             |
| `issueRefund` | `orderId`, `refundCents`                                | `refundId`                           | `END`                                                              |

Then turn each column into AGBoss's shapes, rule by rule:

1. **What a node writes together is one DTO**, named for what it is, ending with `Dto`: `write`'s
   `draft` + `refundCents` → `ReplyDraftDto { text, refundCents }`; `issueRefund`'s `refundId` →
   `RefundIssuedDto`. The start's keys (`orderId`, `message`) → the start's input, `SupportRequestDto`.
2. **A flag written only to route is not a field.** `category` disappears — the classifier is a model
   `@Router` whose routes are the outcomes. `approved` + `critique` become two variants of the
   reviewer's output, `oneOf(ChangesRequestedDto, ReplyApprovedDto)`: the variant _is_ the flag, and
   each variant carries only its own fields (`notes` when changes are asked, nothing when approved —
   a marker DTO with an optional note).
3. **A list built by a reducer from parallel nodes is a join.** `questions` → the planner's output
   `listOf(ResearchQuestionDto)`; `question`, set only inside the `Send`, → the item each parallel run
   reads; `findings` (concatenated) → the join's `listOf(ResearchFindingDto)`. No reducer remains.
4. **A counter is a limit.** `revisions` → `maxVisits` on the agents of the loop; the
   `revisions >= 3 → END` edge → `.onError(LimitError.Visits, toFinish(…))`.
5. **A key read before any node wrote it is a bug the old graph hid.** `write` reads `draft` and
   `critique` on its first visit, when they are `undefined` — the prompt says `Draft: undefined`. In
   AGBoss the first writer and the editor are two agents: one reads the findings, the other the draft
   and the changes; a field read where no path brings it is `[input.missing-on-path]`.
6. **What a node interpolates into its prompt is its `input`.** `review`'s
   `` `Reply: ${state.draft}\nFindings: ${state.findings}` `` → `input: { draft: …, findings: … }`
   and a static `prompt`. Constant parameters (a company name, a tone) are `promptVariables`, the same
   for every execution.
7. **A key written and read by nobody is dropped** — kept, it is `[flow.unused-output]`.

The result — one row per DTO, its producer and its readers — is the plan for the files:

| DTO                   | Produced by                   | Read by                                                                    |
| --------------------- | ----------------------------- | -------------------------------------------------------------------------- |
| `SupportRequestDto`   | the start                     | triage router, planner, researcher, writer                                 |
| `ResearchQuestionDto` | planner (`listOf`)            | researcher (one run per item)                                              |
| `ResearchFindingDto`  | researcher (joined: `listOf`) | writer, reviewer                                                           |
| `ReplyDraftDto`       | writer, editor                | reviewer (`historyOf`), editor, size router, refund action, sign-off agent |
| `ChangesRequestedDto` | reviewer (variant)            | editor                                                                     |
| `ReplyApprovedDto`    | reviewer (variant)            | — (the case is the decision)                                               |
| `RefundIssuedDto`     | refund action, sign-off agent | the finish                                                                 |

## Step 2 — The translation table

| LangGraph (TypeScript / Python)                                | AGBoss                                                                                                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Annotation.Root({…})` / `TypedDict` state                     | narrow DTO classes (`@agboss/core/dto`: `@Text`, `@Integer`, `@List`, `@Nested`, …), one per producer — Step 1                                                                                          |
| `new StateGraph(State)…compile()` / `builder.compile()`        | `@Workflow({ name, version, flow: [paths] })`, listed in `@Application({ workflows })`; `createApp(App)` in production, `testWith(App)` in tests                                                        |
| `START`, entry input                                           | `@WorkflowStart({ input: XDto })`; `app.execute(Start, input)`                                                                                                                                          |
| `END`                                                          | a `@WorkflowFinish({ output: XDto })` — one per way the graph ends; every path ends in one                                                                                                              |
| an LLM node, `createReactAgent`, `model.bindTools`, `ToolNode` | `@Agent({ prompt, model, input, output, tools })` + `@Tool` classes; `output` replaces `withStructuredOutput` and its parsing                                                                           |
| a node of plain code (DB, HTTP, a transform)                   | `@Action({ input, output, deps })` + `ActionHandler`; a side effect to undo on failure: `compensateWith` / `committedBy`                                                                                |
| `addConditionalEdges` reading what an LLM node just decided    | that agent's `output: oneOf(A, B)` + `.toOneOf([…])`                                                                                                                                                    |
| `addConditionalEdges` / `Command({ goto })` decided by code    | `@Router({ decidedBy: DecidedBy.Code, routes })` + `RouterHandler`: `route(input)` returns a target; `.toRouter(R).onRoute(toAgent(X)…).onRoute(…)`                                                     |
| `addConditionalEdges` with an LLM classifier                   | `@Router({ decidedBy: DecidedBy.Model, prompt, model, routes: [{ prompt, target }] })` — a decision model or a chat model                                                                               |
| a cycle `critic → editor → critic`                             | the reviewer in its own path `onAgent(Reviewer)…`; a `.toOneOf([…])` branch reading `ChangesDto`; `historyOf(DraftDto, { maxPrevious })` to read earlier versions                                       |
| a loop counter, `recursionLimit`                               | `maxVisits` on a node, `@Workflow({ executionLimits: { maxSteps } })`; `.onError(LimitError.Visits, …)` for the way out                                                                                 |
| `new Send(node, item)` per list item                           | `.forEachItem(toAgent(Agent), { takeFirst, maxConcurrency })` after a step whose output is `listOf(ItemDto)` (or `.forEachItem(toWorkflow(Child), …)`) then `.join()` (the join gives `listOf(OutDto)`) |
| `Send` to several different nodes, "first N answers win"       | `.inParallel([toAgent(A), toAgent(B), toAgent(C)])` + `.join()`, or `.arbitratedBy(Arbiter).joinQuorum({ min, max, deadline })`                                                                         |
| a reducer (`(a, b) => a.concat(b)`, `operator.add`)            | the join's `listOf(…)` — values are never merged by hand                                                                                                                                                |
| a subgraph                                                     | a child `@Workflow`: `.toWorkflow(Child)`, its own scope (only its start's input), its finishes' outputs as the step's result                                                                           |
| `interrupt(payload)` + `Command({ resume })`                   | a `@Tool({ approval: Target })` whose call needs an answer: a `@ToolApproval` target and its `@Channel({ target })` returning `ChannelOutcome.awaitReply()`; `app.resume({ pauseId, decision })`        |
| `thread_id` in `configurable`                                  | `app.execute(Start, input, { threadId, ownerId })`                                                                                                                                                      |
| `MessagesAnnotation`, a messages reducer                       | across executions, the thread's turns: each agent sees its `@Memory`'s last `uncompactedTurns`, older ones through its compaction; within one, an agent's tool loop keeps its own messages              |
| `MemorySaver`, `PostgresSaver`                                 | the application's `@DatabaseStorage({ driver })` in `@Application({ storage })` (the checkpointer comes with the driver; in-memory by default)                                                          |
| `streamMode: "updates"`                                        | `app.execute(…, { onStream })`; observers in `@Application({ observers })` for events                                                                                                                   |

There is no pause step in an AGBoss flow: a pause is always a tool call through a channel. An
`interrupt()` inside plain code therefore becomes a tool an agent calls (as in Step 3's sign-off
agent), with the approval asked before the tool runs; the decision is validated and recorded.

**Where a node goes in `flow`.** A node reached from one place is continued inline, right where it
is reached; a node reached from two or more places (the reviewer: from the writer and from the
editor) is continued once, in its own path that starts with `onAgent(X)` / `onRouter(R)` / `onAction(A)`,
and every path into it ends with the step of its kind (`.toAgent(X)`, `.toRouter(R)`, …). The other way round is `[flow.shared-node-inline]`
or `[flow.single-entry-own-path]`.

## Step 3 — Before and after

### Before: one state, edges as functions

<!-- snippet-context
// the legacy application's own services, called from its nodes
const orderBook = {
  factsOf: (orderId: string): Promise<string> => Promise.resolve(`order ${orderId}: delivered late`),
};
const refundApi = {
  issue: (orderId: string, amountCents: number): Promise<string> =>
    Promise.resolve(`refund-${orderId}-${String(amountCents)}`),
};
// @snippet
-->

```ts file=legacy/support.graph.ts
import { Annotation, Command, END, MemorySaver, START, Send, StateGraph, interrupt } from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

const model = new ChatOpenAI({ model: "gpt-4.1-mini", temperature: 0 });

// one state for every node: each reads and writes what it likes
export const SupportState = Annotation.Root({
  orderId: Annotation<string>,
  message: Annotation<string>,
  category: Annotation<"refund" | "other">,
  questions: Annotation<string[]>,
  question: Annotation<string>, // only set inside a Send to "research"
  findings: Annotation<string[]>({ reducer: (left, right) => left.concat(right), default: () => [] }),
  draft: Annotation<string>,
  refundCents: Annotation<number>,
  critique: Annotation<string>,
  approved: Annotation<boolean>,
  revisions: Annotation<number>({ reducer: (_, right) => right, default: () => 0 }),
  refundId: Annotation<string>,
});

type SupportStateType = typeof SupportState.State;
type SupportUpdate = typeof SupportState.Update;

const REFUND_SIGN_OFF_CENTS = 10_000;

async function classify(state: SupportStateType): Promise<SupportUpdate> {
  const answer = await model
    .withStructuredOutput(z.object({ category: z.enum(["refund", "other"]) }))
    .invoke(`Is this about a refund? Message: ${state.message}`);
  return { category: answer.category };
}

async function plan(state: SupportStateType): Promise<SupportUpdate> {
  const answer = await model
    .withStructuredOutput(z.object({ questions: z.array(z.string()) }))
    .invoke(`List what to check before answering order ${state.orderId}: ${state.message}`);
  return { questions: answer.questions };
}

async function research(state: SupportStateType): Promise<SupportUpdate> {
  const facts = await orderBook.factsOf(state.orderId);
  const answer = await model.invoke(`Answer "${state.question}" from: ${facts}`);
  return { findings: [`${state.question}: ${answer.text}`] };
}

async function write(state: SupportStateType): Promise<SupportUpdate> {
  const answer = await model
    .withStructuredOutput(z.object({ text: z.string(), refundCents: z.number().int() }))
    .invoke(
      `Reply to the customer, fixing: ${state.critique}.\n` +
        `Message: ${state.message}\nFindings: ${state.findings.join("\n")}\nDraft: ${state.draft}`,
    );
  return { draft: answer.text, refundCents: answer.refundCents, revisions: state.revisions + 1 };
}

async function review(state: SupportStateType): Promise<SupportUpdate> {
  const answer = await model
    .withStructuredOutput(z.object({ approved: z.boolean(), critique: z.string() }))
    .invoke(`Review this reply against the findings.\nReply: ${state.draft}\nFindings: ${state.findings.join("\n")}`);
  return { approved: answer.approved, critique: answer.critique };
}

function routeBySize(state: SupportStateType): Command {
  return new Command({ goto: state.refundCents > REFUND_SIGN_OFF_CENTS ? "signOff" : "issueRefund" });
}

function signOff(state: SupportStateType): SupportUpdate {
  const decision = interrupt<{ draft: string; refundCents: number }, { approved: boolean }>({
    draft: state.draft,
    refundCents: state.refundCents,
  });
  return { approved: decision.approved };
}

async function issueRefund(state: SupportStateType): Promise<SupportUpdate> {
  return { refundId: await refundApi.issue(state.orderId, state.refundCents) };
}

export const supportGraph = new StateGraph(SupportState)
  .addNode("classify", classify)
  .addNode("plan", plan)
  .addNode("research", research)
  .addNode("write", write)
  .addNode("review", review)
  .addNode("routeBySize", routeBySize, { ends: ["signOff", "issueRefund"] })
  .addNode("signOff", signOff)
  .addNode("issueRefund", issueRefund)
  .addEdge(START, "classify")
  .addConditionalEdges("classify", (state) => (state.category === "refund" ? "plan" : END))
  .addConditionalEdges("plan", (state) =>
    state.questions.map((question) => new Send("research", { ...state, question })),
  )
  .addEdge("research", "write")
  .addEdge("write", "review")
  .addConditionalEdges("review", (state) => {
    if (state.approved) return "routeBySize";
    return state.revisions >= 3 ? END : "write";
  })
  .addConditionalEdges("signOff", (state) => (state.approved ? "issueRefund" : END))
  .addEdge("issueRefund", END)
  .compile({ checkpointer: new MemorySaver() });
```

Its test calls the real model, pays for every run and passes or fails with the model's mood:

```ts file=legacy/support.graph.test.ts
import { Command } from "@langchain/langgraph";
import { expect, test } from "vitest";
import { supportGraph } from "./support.graph.js";

test("a refund request ends with a refund id", async () => {
  const config = { configurable: { thread_id: "thread-1" } };
  await supportGraph.invoke({ orderId: "7", message: "My order came late, refund it please" }, config);
  const final = await supportGraph.invoke(new Command({ resume: { approved: true } }), config);
  expect(final.refundId).toMatch(/^refund-7-/u);
}, 60_000);
```

### After: narrow DTOs, components, paths

The files follow Step 1's table, one class per file of its kind folder — first the DTOs, in `dto/`:

```ts file=src/support/dto/support-request.dto.ts
import { Text } from "@agboss/core/dto";

export class SupportRequestDto {
  @Text({ prompt: "the order the customer writes about" })
  orderId!: string;

  @Text({ prompt: "the customer's message" })
  message!: string;
}
```

```ts file=src/support/dto/research-question.dto.ts
import { Text } from "@agboss/core/dto";

export class ResearchQuestionDto {
  @Text({ prompt: "one thing to check before answering" })
  question!: string;
}
```

```ts file=src/support/dto/research-finding.dto.ts
import { Text } from "@agboss/core/dto";

export class ResearchFindingDto {
  @Text({ prompt: "the question checked" })
  question!: string;

  @Text({ prompt: "what the order's facts say" })
  answer!: string;
}
```

```ts file=src/support/dto/reply-draft.dto.ts
import { Integer, Text } from "@agboss/core/dto";

export class ReplyDraftDto {
  @Text({ prompt: "the reply to the customer" })
  text!: string;

  @Integer({ prompt: "the refund the reply promises, in cents (0 for none)", min: 0 })
  refundCents!: number;
}
```

```ts file=src/support/dto/changes-requested.dto.ts
import { Text } from "@agboss/core/dto";

export class ChangesRequestedDto {
  @Text({ prompt: "what to change in the reply" })
  notes!: string;
}
```

```ts file=src/support/dto/reply-approved.dto.ts
import { Text } from "@agboss/core/dto";

/** The reviewer's approval: the variant is the decision, so it needs no flag. */
export class ReplyApprovedDto {
  @Text({ prompt: "a note for the record", optional: true })
  note?: string;
}
```

```ts file=src/support/dto/refund-order.dto.ts
import { Integer, Text } from "@agboss/core/dto";

export class RefundOrderDto {
  @Text({ prompt: "the order to refund" })
  orderId!: string;

  @Integer({ prompt: "the amount in cents", min: 1 })
  amountCents!: number;
}
```

```ts file=src/support/dto/refund-issued.dto.ts
import { Text } from "@agboss/core/dto";

export class RefundIssuedDto {
  @Text({ prompt: "the refund's id" })
  refundId!: string;
}
```

```ts file=src/support/dto/order-lookup.dto.ts
import { Text } from "@agboss/core/dto";

export class OrderLookupDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}
```

```ts file=src/support/dto/order-facts.dto.ts
import { Text } from "@agboss/core/dto";

export class OrderFactsDto {
  @Text({ prompt: "what is known about the order" })
  facts!: string;
}
```

The services the old nodes called are injected, the `interrupt()` becomes an approval target on the tool
that issues a large refund:

```ts file=src/support/services/order-book.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class OrderBookService {
  factsOf(orderId: string): Promise<string> {
    return Promise.resolve(`order ${orderId}: delivered late`);
  }
}
```

```ts file=src/support/services/refund-api.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class RefundApiService {
  issue(orderId: string, amountCents: number, idempotencyKey: string): Promise<string> {
    return Promise.resolve(`refund-${orderId}-${String(amountCents)}-${idempotencyKey}`);
  }
}
```

```ts file=src/support/services/supervisor-queue.service.ts
import { Injectable } from "@agboss/core";

@Injectable()
export class SupervisorQueueService {
  notify(pauseId: string, text: string): Promise<void> {
    void pauseId;
    void text;
    return Promise.resolve();
  }
}
```

```ts file=src/support/tool-approvals/refund-sign-off.tool-approval.ts
// interrupt({ draft, refundCents }) → the target: what is approved and who answers
import { PauseRespondent, ToolApproval } from "@agboss/core";
import { days } from "@agboss/core/units";
import { RefundOrderDto } from "../dto/refund-order.dto.js";

@ToolApproval({
  name: "refund-sign-off-tool-approval",
  description: "A supervisor signs off a large refund before it is issued",
  input: RefundOrderDto, // the input of the tool that names the target
  respondent: PauseRespondent.Owner,
  timeout: days(2),
})
export class RefundSignOffToolApproval {}
```

```ts file=src/support/channels/supervisor-queue-refund-sign-off.channel.ts
import { Channel, ChannelOutcome } from "@agboss/core";
import type { ChannelAsk } from "@agboss/core";
import { days } from "@agboss/core/units";
import { SupervisorQueueService } from "../services/supervisor-queue.service.js";
import { RefundSignOffToolApproval } from "../tool-approvals/refund-sign-off.tool-approval.js";

@Channel({
  name: "supervisor-queue-refund-sign-off-channel",
  description: "Puts the refund in the supervisors' queue",
  target: RefundSignOffToolApproval,
  ttl: days(7),
  deps: [SupervisorQueueService],
})
export class SupervisorQueueRefundSignOffChannel {
  constructor(private readonly supervisorQueueService: SupervisorQueueService) {}

  async send(ask: ChannelAsk<RefundSignOffToolApproval>): Promise<ChannelOutcome<RefundSignOffToolApproval>> {
    const { orderId, amountCents } = ask.input;
    await this.supervisorQueueService.notify(ask.pauseId, `Refund ${String(amountCents)} cents on order ${orderId}?`);
    return ChannelOutcome.awaitReply(); // Command({ resume }) becomes app.resume({ pauseId, decision })
  }
}
```

```ts file=src/support/tools/order-lookup.tool.ts
import { Tool } from "@agboss/core";
import { OrderFactsDto } from "../dto/order-facts.dto.js";
import { OrderLookupDto } from "../dto/order-lookup.dto.js";
import { OrderBookService } from "../services/order-book.service.js";

@Tool({ name: "order-lookup-tool", description: "What is known about an order", effect: "read-only", input: OrderLookupDto, output: OrderFactsDto, deps: [OrderBookService] })
export class OrderLookupTool {
  constructor(private readonly orderBookService: OrderBookService) {}

  async execute({ orderId }: OrderLookupDto): Promise<OrderFactsDto> {
    return { facts: await this.orderBookService.factsOf(orderId) };
  }
}
```

A tool is a class with `execute(input)` — the `ToolHandler<In, Out>` shape, returning its output DTO or a
promise of it; it needs no `implements`, the decorator checks the method against its DTOs.

```ts file=src/support/tools/issue-signed-off-refund.tool.ts
import { ExecutionContext, Tool } from "@agboss/core";
import { RefundSignOffToolApproval } from "../tool-approvals/refund-sign-off.tool-approval.js";
import { RefundIssuedDto } from "../dto/refund-issued.dto.js";
import { RefundOrderDto } from "../dto/refund-order.dto.js";
import { RefundApiService } from "../services/refund-api.service.js";

@Tool({
  name: "issue-signed-off-refund-tool",
  description: "Issues a large refund — a supervisor signs it off first",
  effect: "at-least-once", reason: "the refund API takes the call's idempotency key, so a repeat is one refund",
  input: RefundOrderDto,
  output: RefundIssuedDto,
  approval: RefundSignOffToolApproval, // the target, never its channel
  deps: [RefundApiService, ExecutionContext],
})
export class IssueSignedOffRefundTool {
  constructor(
    private readonly refundApiService: RefundApiService,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute({ orderId, amountCents }: RefundOrderDto): Promise<RefundIssuedDto> {
    const key: string = this.executionContext.step.idempotencyKey;
    return { refundId: await this.refundApiService.issue(orderId, amountCents, key) };
  }
}
```

Each LLM node is an agent with a static prompt and typed `input` / `output` — no `withStructuredOutput`,
no string building. The writer and the editor are two agents: the first never reads a draft.

```ts file=src/support/agents/research-planner/research-planner.agent.ts
import { Agent, listOf, inline } from "@agboss/core";
import { ResearchQuestionDto } from "../../dto/research-question.dto.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";

@Agent({
  name: "research-planner-agent",
  description: "Lists what to check before answering",
  prompt: inline("List the questions to check before answering the customer about their order."),
  model: "moonshotai/kimi-k2.6",
  input: { request: SupportRequestDto },
  output: listOf(ResearchQuestionDto),
})
export class ResearchPlannerAgent {}
```

```ts file=src/support/agents/order-researcher/order-researcher.agent.ts
import { Agent, inline } from "@agboss/core";
import { ResearchFindingDto } from "../../dto/research-finding.dto.js";
import { ResearchQuestionDto } from "../../dto/research-question.dto.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";
import { OrderLookupTool } from "../../tools/order-lookup.tool.js";

@Agent({
  name: "order-researcher-agent",
  description: "Answers one question from the order's facts",
  prompt: inline("Answer the question from the order's facts. Look the order up with order-lookup-tool."),
  model: "moonshotai/kimi-k2.6",
  input: { question: ResearchQuestionDto, request: SupportRequestDto },
  output: ResearchFindingDto,
  tools: [OrderLookupTool],
  executionLimits: { maxToolCalls: 2 },
})
export class OrderResearcherAgent {}
```

```ts file=src/support/agents/reply-writer/reply-writer.agent.ts
import { Agent, listOf, inline } from "@agboss/core";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";
import { ResearchFindingDto } from "../../dto/research-finding.dto.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";

@Agent({
  name: "reply-writer-agent",
  description: "Writes the first reply from the findings",
  prompt: inline("Write a short, honest reply. Promise a refund only when the findings support one."),
  model: "moonshotai/kimi-k2.6",
  input: { request: SupportRequestDto, findings: listOf(ResearchFindingDto) },
  output: ReplyDraftDto,
})
export class ReplyWriterAgent {}
```

```ts file=src/support/agents/reply-reviewer/reply-reviewer.agent.ts
import { Agent, historyOf, listOf, oneOf, inline } from "@agboss/core";
import { ChangesRequestedDto } from "../../dto/changes-requested.dto.js";
import { ReplyApprovedDto } from "../../dto/reply-approved.dto.js";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";
import { ResearchFindingDto } from "../../dto/research-finding.dto.js";

@Agent({
  name: "reply-reviewer-agent",
  description: "Approves the reply or asks for changes",
  prompt: inline("Approve the reply if the findings support every claim in it; otherwise say what to change. Do not ask again for what an earlier version fixed."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: historyOf(ReplyDraftDto, { maxPrevious: 2 }), findings: listOf(ResearchFindingDto) },
  output: oneOf(ChangesRequestedDto, ReplyApprovedDto), // the old `approved` flag and `critique`
  executionLimits: { maxVisits: 3 },
})
export class ReplyReviewerAgent {}
```

```ts file=src/support/agents/reply-editor/reply-editor.agent.ts
import { Agent, inline } from "@agboss/core";
import { ChangesRequestedDto } from "../../dto/changes-requested.dto.js";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";

@Agent({
  name: "reply-editor-agent",
  description: "Rewrites the reply as asked",
  prompt: inline("Rewrite the reply so it meets every requested change."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: ReplyDraftDto, changes: ChangesRequestedDto },
  output: ReplyDraftDto,
  executionLimits: { maxVisits: 2 }, // the old `revisions` counter
})
export class ReplyEditorAgent {}
```

```ts file=src/support/agents/refund-sign-off/refund-sign-off.agent.ts
import { Agent, inline } from "@agboss/core";
import { RefundIssuedDto } from "../../dto/refund-issued.dto.js";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";
import { IssueSignedOffRefundTool } from "../../tools/issue-signed-off-refund.tool.js";

@Agent({
  name: "refund-sign-off-agent",
  description: "Issues a large refund once it is signed off",
  prompt: inline("Issue the refund the reply promises with issue-signed-off-refund-tool, then report its id."),
  model: "moonshotai/kimi-k2.6",
  input: { request: SupportRequestDto, draft: ReplyDraftDto },
  output: RefundIssuedDto,
  tools: [IssueSignedOffRefundTool],
  executionLimits: { maxToolCalls: 1 },
})
export class RefundSignOffAgent {}
```

The start and the finishes sit in the workflow's folder; the classifier is a model router (its
outcome is where to go, not data); `routeBySize`'s `Command({ goto })` is a code router; the
plain-code `issueRefund` node is an action:

```ts file=src/support/workflows/support/support.workflow-start.ts
import { WorkflowStart } from "@agboss/core";
import { SupportRequestDto } from "../../dto/support-request.dto.js";

@WorkflowStart({ name: "support-workflow-start", description: "A customer's message about an order", input: SupportRequestDto })
export class SupportWorkflowStart {}
```

```ts file=src/support/workflows/support/refund-issued.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { RefundIssuedDto } from "../../dto/refund-issued.dto.js";

@WorkflowFinish({ name: "refund-issued-workflow-finish", description: "The refund was issued", output: RefundIssuedDto })
export class RefundIssuedWorkflowFinish {}
```

```ts file=src/support/workflows/support/hand-over.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { SupportRequestDto } from "../../dto/support-request.dto.js";

@WorkflowFinish({ name: "hand-over-workflow-finish", description: "Not a refund: for the team", output: SupportRequestDto })
export class HandOverWorkflowFinish {}
```

```ts file=src/support/workflows/support/reply-stuck.workflow-finish.ts
import { WorkflowFinish } from "@agboss/core";
import { SupportRequestDto } from "../../dto/support-request.dto.js";

@WorkflowFinish({ name: "reply-stuck-workflow-finish", description: "The review did not converge", output: SupportRequestDto })
export class ReplyStuckWorkflowFinish {}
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

```ts file=src/support/routers/support-triage/support-triage.router.ts
import { DecisionsModelProvider } from "../../../model-providers/decisions.model-provider.js";
import { DecidedBy, Router, inline } from "@agboss/core";
import { ResearchPlannerAgent } from "../../agents/research-planner/research-planner.agent.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";
import { HandOverWorkflowFinish } from "../../workflows/support/hand-over.workflow-finish.js";

@Router({
  name: "support-triage-router",
  description: "Sends a refund request on, hands anything else over",
  decidedBy: DecidedBy.Model,
  prompt: inline("Decide whether the customer asks for a refund."),
  model: "typesafe/jev-1.13",
  modelProvider: DecisionsModelProvider,
  input: { request: SupportRequestDto },
  routes: [
    { prompt: "The customer asks for a refund", target: ResearchPlannerAgent },
    { prompt: "Stop and hand the message over: it is not about a refund", target: HandOverWorkflowFinish },
  ],
})
export class SupportTriageRouter {}
```

```ts file=src/support/actions/issue-refund.action.ts
import { Action, ExecutionContext } from "@agboss/core";
import type { ActionHandler, InputOf, OutputOf } from "@agboss/core";
import { RefundIssuedDto } from "../dto/refund-issued.dto.js";
import { ReplyDraftDto } from "../dto/reply-draft.dto.js";
import { SupportRequestDto } from "../dto/support-request.dto.js";
import { RefundApiService } from "../services/refund-api.service.js";
import { seconds } from "@agboss/core/units";

@Action({
  timeout: seconds(30),
  name: "issue-refund-action",
  description: "Issues a refund below the sign-off limit",
  effect: "at-least-once", reason: "the refund API takes the step's idempotency key, so a repeat is one refund",
  input: { request: SupportRequestDto, draft: ReplyDraftDto },
  output: RefundIssuedDto,
  deps: [RefundApiService, ExecutionContext],
})
export class IssueRefundAction implements ActionHandler<IssueRefundAction> {
  constructor(
    private readonly refundApiService: RefundApiService,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<IssueRefundAction>): Promise<OutputOf<IssueRefundAction>> {
    const key: string = this.executionContext.step.idempotencyKey; // a retry after a crash is one refund
    return { refundId: await this.refundApiService.issue(input.request.orderId, input.draft.refundCents, key) };
  }
}
```

```ts file=src/support/routers/refund-size/refund-size.router.ts
import { DecidedBy, Router } from "@agboss/core";
import type { InputOf, Route, RouterHandler } from "@agboss/core";
import { IssueRefundAction } from "../../actions/issue-refund.action.js";
import { RefundSignOffAgent } from "../../agents/refund-sign-off/refund-sign-off.agent.js";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";

const REFUND_SIGN_OFF_CENTS = 10_000;

@Router({
  name: "refund-size-router",
  description: "Issues a small refund at once, sends a large one for sign-off",
  decidedBy: DecidedBy.Code,
  input: { draft: ReplyDraftDto },
  routes: [IssueRefundAction, RefundSignOffAgent],
})
export class RefundSizeRouter implements RouterHandler<RefundSizeRouter> {
  route(input: InputOf<RefundSizeRouter>): Route<RefundSizeRouter> {
    return input.draft.refundCents > REFUND_SIGN_OFF_CENTS ? RefundSignOffAgent : IssueRefundAction;
  }
}
```

The graph's edges become two paths: the main one, and the reviewer's own (it is reached from the
writer and from the editor). The `Send` fan-out is a per-item launch, the reducer its join; the
review edge is the reviewer's `oneOf` output; `revisions >= 3 → END` is the editor's `maxVisits`:

```ts file=src/support/workflows/support/support.workflow.ts
import {
  LimitError,
  Workflow,
  onAgent,
  listOf,
  oneOf,
  onStart,
  toFinish,
  toAgent,
  toRouter,
  toAction,
  Ttl,
} from "@agboss/core";
import { IssueRefundAction } from "../../actions/issue-refund.action.js";
import { OrderResearcherAgent } from "../../agents/order-researcher/order-researcher.agent.js";
import { RefundSignOffAgent } from "../../agents/refund-sign-off/refund-sign-off.agent.js";
import { ReplyEditorAgent } from "../../agents/reply-editor/reply-editor.agent.js";
import { ReplyReviewerAgent } from "../../agents/reply-reviewer/reply-reviewer.agent.js";
import { ReplyWriterAgent } from "../../agents/reply-writer/reply-writer.agent.js";
import { ResearchPlannerAgent } from "../../agents/research-planner/research-planner.agent.js";
import { ChangesRequestedDto } from "../../dto/changes-requested.dto.js";
import { RefundIssuedDto } from "../../dto/refund-issued.dto.js";
import { ReplyApprovedDto } from "../../dto/reply-approved.dto.js";
import { ReplyDraftDto } from "../../dto/reply-draft.dto.js";
import { ResearchFindingDto } from "../../dto/research-finding.dto.js";
import { ResearchQuestionDto } from "../../dto/research-question.dto.js";
import { SupportRequestDto } from "../../dto/support-request.dto.js";
import { RefundSizeRouter } from "../../routers/refund-size/refund-size.router.js";
import { SupportTriageRouter } from "../../routers/support-triage/support-triage.router.js";
import { OrderBookService } from "../../services/order-book.service.js";
import { RefundApiService } from "../../services/refund-api.service.js";
import { HandOverWorkflowFinish } from "./hand-over.workflow-finish.js";
import { RefundIssuedWorkflowFinish } from "./refund-issued.workflow-finish.js";
import { ReplyStuckWorkflowFinish } from "./reply-stuck.workflow-finish.js";
import { SupportWorkflowStart } from "./support.workflow-start.js";
import { seconds } from "@agboss/core/units";

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "support-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SupportWorkflowStart)
      .toRouter(SupportTriageRouter)
      .onRoute(
        toAgent(ResearchPlannerAgent)
          .forEachItem(toAgent(OrderResearcherAgent), { takeFirst: 5, maxConcurrency: 3 }) // new Send(…) per question
          .join() // the reducer's concatenated findings
          .toAgent(ReplyWriterAgent)
          .toAgent(ReplyReviewerAgent),
      )
      .onRoute(toFinish(HandOverWorkflowFinish)),

    onAgent(ReplyReviewerAgent)
      .toOneOf([
        // the editor reads the requested changes: that tells this branch apart
        toAgent(ReplyEditorAgent)
          .onError(LimitError.Visits, toFinish(ReplyStuckWorkflowFinish))
          .toAgent(ReplyReviewerAgent),
        toRouter(RefundSizeRouter)
          .onRoute(
            toAction(IssueRefundAction)
              .toFinish(RefundIssuedWorkflowFinish),
          )
          .onRoute(
            toAgent(RefundSignOffAgent)
              .toFinish(RefundIssuedWorkflowFinish),
          ),
      ]),
  ],
  executionLimits: { maxSteps: 16 },
  providers: [OrderBookService, RefundApiService],
})
export class SupportWorkflow {}
```

The `compile({ checkpointer })` call becomes the application: its workflows, budgets and
infrastructure — here the approval's channel; in production also a `@DatabaseStorage`
with a driver in `storage`, so a pause survives a restart (`09-persistence-k8s-and-deploy.md`).
Its budgets, one per file in `budgets/`:

```ts file=src/support/budgets/support-application.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "support-application-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class SupportApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(10);
  }
}
```

```ts file=src/support/budgets/support-tenant.budget.ts
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "support-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class SupportTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(2);
  }
}
```

```ts file=src/support/budgets/support-execution.budget.ts
import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

@Budget({ name: "support-execution-budget", scope: BudgetScope.Execution })
export class SupportExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.2);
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

```ts file=src/support.application.ts
import { OpenRouterModelProvider } from "./model-providers/openrouter.model-provider.js";
import { Application } from "@agboss/core";
import { SupportApplicationBudget } from "./support/budgets/support-application.budget.js";
import { SupportExecutionBudget } from "./support/budgets/support-execution.budget.js";
import { SupportTenantBudget } from "./support/budgets/support-tenant.budget.js";
import { SupervisorQueueRefundSignOffChannel } from "./support/channels/supervisor-queue-refund-sign-off.channel.js";
import { SupervisorQueueService } from "./support/services/supervisor-queue.service.js";
import { SupportWorkflow } from "./support/workflows/support/support.workflow.js";

@Application({
  modelProvider: OpenRouterModelProvider,
  name: "support-application",
  version: "1.0.0",
  workflows: [SupportWorkflow],
  budgets: [SupportApplicationBudget, SupportTenantBudget, SupportExecutionBudget],
  providers: [OpenRouterModelProvider, SupervisorQueueService],
  channels: [SupervisorQueueRefundSignOffChannel],
})
export class SupportApplication {}
```

## Step 4 — Let the compiler find what the graph hid, then move the tests

Run `npx agboss check` after the first files exist and after every change. A LangGraph graph
compiles whatever its nodes read; an AGBoss flow is checked path by path, so a port surfaces latent
bugs as rule codes — fix each in the design, never by widening a DTO:

| Code                                  | What it found in the old graph                                                                | The fix                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `[input.missing-on-path]`             | a node read a key no node before it wrote on every path (`write`'s first `draft`, `critique`) | split the node (writer / editor), or read the field only where a path brings it      |
| `[input.outdated-on-path]`            | a node read a value built from an older version of what was rewritten since (stale critique)  | renew it on that path, `historyOf(Dto, { maxPrevious })` for the earlier versions    |
| `[flow.unused-output]`                | a key written and read by nobody                                                              | drop it from the DTO, or read it below                                               |
| `[launch.max-items-handler-required]` | a `Send` per item with a `maxItems` bound and nobody catching `LimitError.Items`              | `.onError(LimitError.Items, …)`; or `takeFirst` (and `maxConcurrency`) on the launch |
| `[launch.item-not-read]`              | the parallel node does not read the item it is launched for                                   | an `input` field of the item's DTO                                                   |
| `[flow.shared-node-inline]`           | a node reached from two places was continued inline                                           | its own path `onAgent(X)…`, every path into it ending `.toAgent(X)`                  |
| `[router.routes-mismatch]`            | a conditional edge's targets and the router's `.onRoute(…)`s differ                           | one `.onRoute(…)` per `@Router` route                                                |
| `[prompt.input-in-instructions]`      | state interpolated into the prompt                                                            | an `input` field; the prompt stays static                                            |
| `[limits.max-steps-too-low]`          | `recursionLimit` was the only bound                                                           | a `maxSteps` the longest path fits, `maxVisits` on each node of a loop               |

Then `npx agboss describe`: the flow as assembled, each node's inputs with their producers — check it
reads like the old graph's intent, not like its edges.

The tests move from live calls to scripts: no key, no network, no cost, the same result every run.
`testWith(App)` scripts each model by class; the path, the finish and the pause are asserted by
class, and a code component is tested alone with its unit runner:

```ts file=tests/support/workflows/support/support.workflow.test.ts
import { expect, it } from "vitest";
import { ExecutionStatus } from "@agboss/core";
import { callTool, replyWith, routeTo, testUnit, testWith } from "@agboss/core/testing";
import { SupportApplication } from "../../../../src/support.application.js";
import { IssueRefundAction } from "../../../../src/support/actions/issue-refund.action.js";
import { OrderResearcherAgent } from "../../../../src/support/agents/order-researcher/order-researcher.agent.js";
import { RefundSignOffAgent } from "../../../../src/support/agents/refund-sign-off/refund-sign-off.agent.js";
import { ReplyEditorAgent } from "../../../../src/support/agents/reply-editor/reply-editor.agent.js";
import { ReplyReviewerAgent } from "../../../../src/support/agents/reply-reviewer/reply-reviewer.agent.js";
import { ReplyWriterAgent } from "../../../../src/support/agents/reply-writer/reply-writer.agent.js";
import { ResearchPlannerAgent } from "../../../../src/support/agents/research-planner/research-planner.agent.js";
import { ChangesRequestedDto } from "../../../../src/support/dto/changes-requested.dto.js";
import { RefundIssuedDto } from "../../../../src/support/dto/refund-issued.dto.js";
import { ReplyApprovedDto } from "../../../../src/support/dto/reply-approved.dto.js";
import { ReplyDraftDto } from "../../../../src/support/dto/reply-draft.dto.js";
import { ResearchFindingDto } from "../../../../src/support/dto/research-finding.dto.js";
import { ResearchQuestionDto } from "../../../../src/support/dto/research-question.dto.js";
import { RefundSizeRouter } from "../../../../src/support/routers/refund-size/refund-size.router.js";
import { SupportTriageRouter } from "../../../../src/support/routers/support-triage/support-triage.router.js";
import { IssueSignedOffRefundTool } from "../../../../src/support/tools/issue-signed-off-refund.tool.js";
import { OrderLookupTool } from "../../../../src/support/tools/order-lookup.tool.js";
import { RefundIssuedWorkflowFinish } from "../../../../src/support/workflows/support/refund-issued.workflow-finish.js";
import { SupportWorkflowStart } from "../../../../src/support/workflows/support/support.workflow-start.js";

const test = testWith(SupportApplication);

const REQUEST = { orderId: "7", message: "My order came late, refund it please" };

test("a small refund: one round of changes, then issued at once", async ({ app, mockModel }) => {
  mockModel(SupportTriageRouter).thenReturn(routeTo(ResearchPlannerAgent));
  mockModel(ResearchPlannerAgent).thenReturn(replyWith(ResearchQuestionDto, [{ question: "Was it late?" }]));
  mockModel(OrderResearcherAgent).thenReturn(
    callTool(OrderLookupTool, { orderId: "7" }),
    replyWith(ResearchFindingDto, { question: "Was it late?", answer: "yes, by four days" }),
  );
  mockModel(ReplyWriterAgent).thenReturn(replyWith(ReplyDraftDto, { text: "Sorry — refund on its way.", refundCents: 2_500 }));
  mockModel(ReplyReviewerAgent).thenReturn(
    replyWith(ChangesRequestedDto, { notes: "say how many days late" }),
    replyWith(ReplyApprovedDto, {}),
  );
  mockModel(ReplyEditorAgent).thenReturn(replyWith(ReplyDraftDto, { text: "Four days late — sorry, refund on its way.", refundCents: 2_500 }));

  const result = await app.execute(SupportWorkflowStart, REQUEST);

  expect(result).toFollowPath([
    SupportWorkflowStart,
    SupportTriageRouter,
    ResearchPlannerAgent,
    OrderResearcherAgent,
    ReplyWriterAgent,
    ReplyReviewerAgent,
    ReplyEditorAgent,
    ReplyReviewerAgent,
    RefundSizeRouter,
    IssueRefundAction,
    RefundIssuedWorkflowFinish,
  ]);
});

test("a large refund pauses for sign-off and is issued after app.resume", async ({ app, mockModel }) => {
  mockModel(SupportTriageRouter).thenReturn(routeTo(ResearchPlannerAgent));
  mockModel(ResearchPlannerAgent).thenReturn(replyWith(ResearchQuestionDto, [{ question: "Was it late?" }]));
  mockModel(OrderResearcherAgent).thenReturn(
    replyWith(ResearchFindingDto, { question: "Was it late?", answer: "yes, by four days" }),
  );
  mockModel(ReplyWriterAgent).thenReturn(replyWith(ReplyDraftDto, { text: "Full refund.", refundCents: 25_000 }));
  mockModel(ReplyReviewerAgent).thenReturn(replyWith(ReplyApprovedDto, {}));
  mockModel(RefundSignOffAgent).thenReturn(
    callTool(IssueSignedOffRefundTool, { orderId: "7", amountCents: 25_000 }), // interrupt() was here
    replyWith(RefundIssuedDto, { refundId: "refund-7" }),
  );

  const paused = await app.execute(SupportWorkflowStart, REQUEST, { ownerId: "supervisor-1" });

  expect(paused.status).toBe(ExecutionStatus.Paused);
  expect(paused).toHavePausedAt(RefundSignOffAgent);

  const pauseId: string = paused.pending[0]?.pauseId ?? "";
  const result = await app.resume({ pauseId, decision: { approved: true } }, { ownerId: "supervisor-1" });

  expect(result).toFinishWith(RefundIssuedWorkflowFinish, { refundId: "refund-7" });
});

it("the size router decides by code, at no cost", async () => {
  const runRouter = testUnit(RefundSizeRouter);

  const { output } = await runRouter({
    draft: { text: "Full refund.", refundCents: 25_000 },
  });

  expect(output).toBe(RefundSignOffAgent);
});
```

Real answers for the same tests come from a recorded cassette (`testWith(App, { vcr })`), and the
behaviour a live model must keep goes in an `@EvalSuite` — both in `10-testing-vcr-and-evals.md`.

## The checklist

1. The read / write matrix written; every key placed: a DTO field, a variant, a route, a join, a
   limit, or dropped.
2. One DTO per producer, ending with `Dto`; no field optional only because "some node may not have
   set it".
3. Each node a component of its kind: agent (a model), action (code), router (a decision of its own),
   child workflow (a subgraph); every `interrupt()` a tool with an approval target (`@ToolApproval`).
4. Prompts static; what changes per execution in `input`.
5. The flow: one path per node reached from two places; `historyOf` on every loop;
   `maxItems` on every launch; `maxVisits` on every node of a loop; each way out a finish.
6. `npx agboss check` prints `ok:`, `npx agboss describe` reads like the old graph's intent, and
   `npm test` passes on scripts only.
