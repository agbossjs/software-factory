# Playbook 1 — Entry, Stage 0 (Day-0 & 3-Layer Static Gate) and Stage 1 (`$0` Tests)

Run every command headlessly with `--json` (and `--quiet` when you only want the JSON envelope on
stdout). Never spend a live LLM token until Stages 0 and 1 are completely green.

## Entry — `$0` Cross-Session State Resume

```bash
npx agboss eval status --json
npx agboss skills status --json
npx agboss --version --json
```

Read the JSON result before taking any action:

- **Version skew** — `[skills.cli-version-mismatch]` means the globally cached or installed
  `@agboss/cli` differs from the project's `@agboss/core`. Reinstall matching versions and run
  `npx agboss skills sync --json`.
- **Assembly failure** (`result.check` not ok) — start at Stage 0.
- **No suites yet** — finish Stages 0–1, then seed in Stage 2.
- **Pending signatures or drafts** — jump to Stage 2's Human Review Stop (`eval review --list --json`).
- **Stale judge baselines only** (`judges[].baseline === "pending-rescore"` or `"changed"`) — jump
  to Stage 3 (`eval rescore-baseline`).
- **Tracked eval cache** — remove `.agboss/eval-cache/` from git (`[eval.cache-tracked-in-git]`).

## Stage 0 — Day-0 Headless Scaffolding & 3-Layer `$0` Verification

### 1. Headless project creation and component generation

Never run interactive `agboss create` without `--yes` in an agent subshell:

```bash
npx agboss create support-desk --yes \
  --agents "triage-agent:Classifies incoming requests,refund-agent:Processes eligible refunds" \
  --tools "refund-agent:lookup-order-tool,refund-agent:issue-refund-tool"
```

Add components and backfill missing draft tests headlessly:

```bash
npx agboss generate workflow billing-workflow
npx agboss generate agent refund-agent --workflow billing-workflow
npx agboss generate tool lookup-order-tool --workflow billing-workflow --agent refund-agent
npx agboss generate test --missing --dry-run
npx agboss generate test --missing
```

`generate test --missing` writes `it.todo` drafts (`[test.incomplete]`) so every component gets a
real test before `gate check` passes. Never leave `it.todo` tests unimplemented.

### 2. Optional headless smoke run & pause resumption (`#998`)

To smoke-test a start headlessly (never invoke interactive `agboss chat` in a subshell — non-TTY or
`--json` `agboss chat` fails fast with `[usage.tty-required]`, exit 2):

```bash
npx agboss run \
  --start support-desk-text-workflow-start \
  --input '{"text":"Where is order 7?"}' \
  --tenant acme \
  --owner user-42 \
  --json
```

- When the application uses default in-memory stores, `agboss run` persists threads and pending
  pauses automatically to `.agboss/cli.sqlite` (pass `--ephemeral` for a throwaway in-memory run, or
  `--tenant '<json>'` and `--execution '<json>'` when the application declares custom
  `TenantContext` / `ExecutionContext` DTOs). Use `--thread <id>` to continue a multi-turn thread,
  or `--profile <list>` to run under a named profile.
- When a workflow pauses in `--json`, non-TTY, or `--non-interactive` mode, `agboss run` never
  prompts on stdin: it exits `0` immediately with `result.status === "paused"` and
  `result.pending[].pauseId` (including local channel pauses). Resume directly across invocations
  without `--start`:

```bash
# Owner pause (typed --decision JSON or free-text --reply for a @ChannelInterpreter):
npx agboss run --pause <pauseId> --decision '{"approved":true}' --tenant acme --owner user-42 --json

# Delegate channel pause (pass --answered-by <actorId> or '{"id":"…","orgId":"…"}'):
npx agboss run --pause <pauseId> --decision '{"approved":true}' --tenant acme --answered-by ops-lead --json
```

### 3. Run the three verification layers in strict order (`#1464`)

Always run Layer 1 → Layer 2 → Layer 3. Fixing a lower layer first avoids cascading errors.

```bash
# Layer 1 — The language ($0, offline, reads no process.env, writes .agboss/types.d.ts)
npx agboss check --json
npx agboss describe --json

# Layer 2 — Compatibility against deployed production snapshots ($0, when snapshots exist)
npx agboss check --against snapshots/live.json --json

# Layer 3 — The project gate ($0, offline by default: env, approvals, tests, cassettes, coverage, cache)
npx agboss gate check pull-request --json
```

#### Layer 1 fixes (`exit 3`, language rules)

`npx agboss check --json` reports **all** violations at once. Inspect any unfamiliar code with
`npx agboss explain <code> --json`. Fix every error before moving on:

- **Graph & DI wiring** — `[graph.dead-end]`, `[graph.unreachable-node]`, `[input.missing-on-path]`,
  `[di.infrastructure-in-workflow]`, `[types.unexported-class]`.
- **Effects (`#1459`)** — every `@Tool` and `@Action` declares `effect`: `"read-only"`,
  `"idempotent"`, or `"at-least-once"` (with `reason`); every `@Injectable` / `@Port` declares
  `effect`: `"pure"`, `"reads"`, `"writes-db"`, `"writes-external"`, or `"writes-idempotent"` (with
  `reason`). Fix `[effect.undeclared]`, `[effect.reason-required]`, `[effect.unprotected-write]`,
  `[effect.idempotent-unprotected]`, `[effect.read-only-reaches-write]`, `[effect.undo-not-idempotent]`.
- **Time & token bounds (`#1462`)** — every code component needs `timeout` (or
  `defaults.actions.timeout` -> `[limits.timeout-required]`), every model call needs an integer
  `maxTokens` (or `defaults.models.maxTokens` -> `[limits.max-tokens-required]`), streaming
  `@ModelProvider` needs `maxStreamDuration` (`[limits.timeout-invalid]`), code `@Judge`/`@Arbiter`
  and decision `@Tool` need `maxModelCalls` (`[limits.max-model-calls-required]`), `Reasoning.on`
  needs an integer `budget` (`[limits.reasoning-unbounded]`), and `maxSteps` must cover worst-case
  paths (`[limits.max-steps-below-worst-case]`).
- **PII key (`#1401`)** — any durable `@DatabaseStorage` paired with `@PiiPolicy`, `@Rag`, or
  `{ sensitive: PiiAction.* }` DTO fields requires `piiSecret` (`[pii.secret-required]`).
- **Judge model family & retries** — avoid `[judge.same-model-family]` (use a different vendor or a
  code judge) and `[judge.zero-retries]` (set `executionLimits.maxRetries` on judged agents).

#### Layer 2 fixes (`exit 6`, compatibility)

When `snapshots/` holds deployed snapshots from `npx agboss snapshots export --json` (`#1465`),
`npx agboss check --against <path> --json` checks both federation schema compatibility and resume
compatibility for paused executions. If incompatible resting points are reported, consult
`agboss-evolve` Playbook 3 before deploying.

#### Layer 3 fixes (`exit 7`, project gate)

`npx agboss gate check pull-request --json` validates what the repository and process declare:

- **Environment variables** — missing `defineEnv` variables (`[environment.missing-variable]`,
  `[environment.invalid-value]`). Provider secrets are checked only with opt-in `--models`.
- **Test presence (`#997`)** — when `gates.yaml` sets `tests: { required: true }`, every component
  with code must have a real test with assertions (`[test.missing]`, `[test.incomplete]`).
- **VCR cassettes** — declared via `cassettes: {}` in `gates.yaml` or one-off `--cassettes`
  (`[vcr.stale-cassette]`).
- **Approvals & policy (`#1467`)** — once `signers.jsonl` or baselines exist, every protected surface
  must be signed (see Playbook 2). Newly scaffolded cold-start `@Judge`s with zero active eval cases
  emit non-blocking bootstrap notices until Stage 2.
- **Eval cache hygiene** — `.agboss/eval-cache/` must be gitignored (`[eval.cache-tracked-in-git]`).
- **Blind nodes (`#867`)** — when `eval: { noBlindNodes: true }` is set in `gates.yaml`, every node
  must be verified by an approved live eval case (`[eval.blind-nodes]`).

## Stage 1 — `$0` Atomic, Workflow & VCR Test Gate

Run the entire offline test suite:

```bash
npm test
```

Verify coverage across all `$0` testing tiers (using `@agboss/core/testing`, never calling live
models):

- **DTOs** — `testDto(MyDto)` (validation, JSON schema, PII masking).
- **Atomic components** — `testUnit(Tool | Action | Router | Arbiter | Judge | Guardrail | Rag | …)`
  (with inline `documents` and `evaluateRetrieval` / `toMatchRetrieval` for `@Rag`), `testService`,
  and `testAgent` (isolated agent loop with scripted models and mocked tools).
- **End-to-end workflows & recovery** — `testWith(App)` with scripted models (`replyWith`,
  `callTool`, `routeTo`, `decideWith`, `failWith`), `VirtualClock`, `recoverApp()` for crash/restart
  recovery, and VCR cassettes in `replay` mode.

### Handling stale VCR cassettes

If `npx agboss gate check pull-request --cassettes --json` or `npm test` reports
`[vcr.stale-cassette]` (prompt or schema changed since recording):

1. **Never edit a `.cassette.json` file by hand.**
2. Re-record only stale interactions:

```bash
AGBOSS_VCR_MODE=record-stale npm test
```

3. Re-run `npm test` (default `replay` mode) and `npx agboss gate check pull-request --cassettes --json`.

### Stop condition for Stages 0 & 1

**Do NOT proceed to Stage 2 or spend any live LLM eval tokens while `npx agboss check --json`,
`npx agboss gate check pull-request --json`, or `npm test` fails.**
