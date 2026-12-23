# Playbook 5 — Model Upgrades, Baseline Rescoring & Prompt Diets

Use this playbook to evaluate new model generations cleanly via profiles, upgrade judges without
re-running agents, and run periodic Prompt Diets that shrink tokens and latency without regressing
cohorts or the external holdout (`#997`, `#1031`, `#1461`, `#1468`).

## 1. Model Upgrades via Cross-Family Profiles

Never edit base decorators speculatively during a model trial. Create a candidate profile under
`src/config/<profile>.config.ts` (or `profiles/`) that overrides agent models **and** sets
cross-family judge overrides (`judges.<judge-name>`) so the trial never deadlocks on
`[judge.same-model-family]`:

- Always pin concrete model snapshot ids (not unpinned floating aliases) — `protected` and `release`
  gates forbid unpinned aliases unless explicitly exempted in signed `gates.yaml`
  `models.allowUnpinnedAliases`, and attested runtime builds hold trees on
  `[model.snapshot-mismatch]` if a provider silently swaps snapshots (`#1461`).

### Step A — `$0` verification and cost preview under the candidate profile

```bash
# Layer 1 language check (catches [judge.same-model-family], [model.incompatible-provider], bounds)
npx agboss check --profile candidate-model --json
npx agboss describe --profile candidate-model --json

# Layer 3 check (optional --models verifies the provider actually serves the pinned model ids)
npx agboss gate check pull-request --profile candidate-model --models --json

# $0 spend and token upper-bound preview
npx agboss eval plan --all --mode stability --profile candidate-model --json
```

### Step B — One matrix run: the base and the candidates side by side (`eval matrix`)

Name the base profile first and every candidate after it. `eval matrix` runs the same suites under each profile in one
invocation, on **one** spend cap shared by every profile, suite, judge and variant (`--max-spend`, `--max-tokens`;
`eval.budget-exceeded`, exit `8`), and prints pass@k, pass^k, USD, tokens, latency p50/p95, the Pareto standing of each
candidate against the base (`dominates`, `dominated`, `tradeoff`, `equal`) and each cohort's pass rate:

```bash
# $0 first: what a stability run costs at most, per profile
npx agboss eval plan --all --mode stability --profile candidate-model --json

# every suite under the base and two candidates, one $8.00 cap for all three
npx agboss eval matrix \
  --profiles prod,claude-haiku,gemini-flash \
  --all \
  --mode stability \
  --concurrency 4 \
  --max-spend 8.00 \
  --max-tokens 2000000 \
  --report .agboss/eval/matrix.json \
  --json
```

- It is a **diagnostic**: exit `0` with the regressions in `result.comparisons` (each candidate's suites against the
  base, case by case) and `result.slices` (each cohort). Exit `8` means the cap stopped it: a profile it cut short or
  never started (`status: "cut-short"` / `"skipped"`) is **never compared** — raise the cap or narrow the suites
  (`--suite`, `--workflow`, `--affected`), never read a partial row.
- Read `result.profiles[].pareto`: `dominates` is no worse on pass^k, cost, tokens and latency and better on one;
  `tradeoff` needs a person's choice. An invariant cohort that fell (`isRegressed: true`) disqualifies a candidate.
- A candidate's run is never served from the base's cache: the replay cache is keyed by each profile's resolved models
  and prompts, and the Judge Gate verifies each profile's judges on that profile's own models (its verdict cache off).
  `[judge.same-model-family]` is reported per profile in `warnings`, from the models and judges each profile ran on.
- It never writes a profile file or a baseline. To block on a regression use `agboss eval diff` (exit `5`) or
  `agboss gate run`; to adopt the winner, change `src/config/` or the base decorators in a reviewed change.

### Step B2 — Last week's production traffic through the candidate (`eval shadow-replay`)

Before a cutover, replay real kept executions through the candidate — an `agboss executions export` file, or read-only
from the live history — without firing a single live tool, MCP call, knowledge-base fetch, action, A2A request,
channel message or database write. Every boundary answers from a cassette of what that execution did, only the
candidate's `@ModelProvider` reaches the network, the stores are in memory, the business clock is pinned at each
execution's start, and masked PII is replaced by deterministic surrogates under the project's salt (never the
production key). A cap is required (`--max-spend` or `--max-tokens`; exit `2` without one):

```bash
# a week of one tenant's traffic, exported (the export needs the store's credentials; the replay does not)
npx agboss executions export --tenant acme --since 7d --out .agboss/traces.jsonl

# the candidate replays it; one cap for every model call
npx agboss eval shadow-replay \
  --records .agboss/traces.jsonl \
  --profile candidate-model \
  --concurrency 4 \
  --max-spend 2.00 \
  --report .agboss/eval/shadow.json \
  --json

# or a deterministic fifth of the live history, read-only
npx agboss eval shadow-replay --tenant acme --since 7d --sample 0.2 --profile candidate-model --max-tokens 400000 --json
```

- Read `result.divergence`: `matched`, `route-changed` (its route or finish changed within the frozen world),
  `diverged-boundary` (it called a tool, MCP tool, knowledge base or action with arguments production never used — or
  reached the network, `network fetch` / `net.connect` — and was halted there), `new-pause` / `missing-pause` (a pause
  production did not open / one it was answered at that the candidate never opened), `new-error` / `resolved-error`.
- `result.replays[]` names, for each divergence, the boundary (`{ boundary, name }`), the pause target or the error code
  — never an argument, an input, an output or a text. `result.byRoute` groups the shifts by the kept route signature,
  `result.byStart` by start; `result.kept` and `result.candidate` hold USD, tokens and latency p50/p95.
- A `diverged-boundary` replay is not a verdict on the candidate: production never answered that call, so the replay
  cannot tell what would have happened. Look at it as a case to promote (`eval mine-traces`, Playbook 2), never as a
  pass. A failed kept execution keeps no calls of the step that failed: a candidate that gets past it and calls out
  diverges there.
- Exit `8` (`eval.budget-exceeded`) means the cap stopped it before every selected execution ran (`result.notReplayed`):
  raise the cap or narrow the window (`--workflow`, `--since`, `--limit`, `--sample`), never read a partial breakdown as
  the whole. Compacted, running and operator-stopped executions are skipped and counted in `result.skipped`.
- What guarantees no declared boundary runs live is the cassette (a frozen tool, action, knowledge base or MCP call never
  runs its own code; a miss halts the replay). The network block is defence in depth for stray calls of code the replay does
  not freeze — an in-process guard over Node's modules, not a sandbox: native code or a module that kept a function from
  before the block is outside it.
- It is a diagnostic: it never writes to the production history or ledger, never writes a profile or a baseline.

### Step C — Budget-capped stability run & boundary comparison of the chosen candidate

```bash
npx agboss eval run \
  --all \
  --mode stability \
  --profile candidate-model \
  --concurrency 4 \
  --max-spend 8.00 \
  --max-tokens 2000000 \
  --report .agboss/eval/candidate-model.run.json \
  --json

npx agboss eval diff \
  eval-suites/baselines/desk-eval-suite.baseline.json \
  .agboss/eval/candidate-model.run.json \
  --json
```

Inspect every dimension before promoting the model into base config:

- Global pass rate and every cohort `slices` pass rate (zero invariant drops).
- Pareto budgets (cost per case, output tokens, p50/p95 latency, retry rate; `[eval.pareto-regressed]`).
- Unstable cases (`pass@k` vs `pass^k`) and metamorphic variant consistency (`--metamorphic`).

## 2. Re-Scoring Visible Baselines on Judge Upgrades (`$0` Agent Cost)

When upgrading a `@Judge` model or rubric, `eval run` stops at `$0` with `[eval.judge-changed]`
(exit `8`) rather than blaming agents for a changed judge. Re-score visible baselines from the saved
run's `judged` outputs without re-running agents:

```bash
npx agboss eval rescore-baseline \
  --from-run .agboss/eval/main.run.json \
  --fill-missing \
  --max-spend 1.50 \
  --max-tokens 500000 \
  --save-baseline \
  --json
```

- Have a human verify and sign the upgraded judge surface and fixtures (`Playbook 2` / `agboss-pipeline`
  Playbook 2) before running `rescore-baseline`.
- Protected `release` CI handles holdout verification in the external custody store (`#1468`).

## 3. Periodic Prompt Diets (Preventing Prompt Bloat)

Over months of bug fixes, agent prompts accumulate redundant rules, stale examples, and brittle
workarounds that inflate tokens and overfit visible eval cases. Run a disciplined Prompt Diet
regularly:

1. **Move formal requirements out of prose into `$0` code/DTOs** — only where formally expressible:
   - field formats, enums, and bounds -> `@agboss/core/dto` decorators;
   - tool call preconditions and argument validation -> `@ToolInterceptor`;
   - deterministic branching -> `DecidedBy.Code` `@Router` / `@Arbiter` or `@Action`;
   - hard policy bans -> code `@InputGuardrail` / `@OutputGuardrail`.
2. **Prune duplicate or obsolete instructions** in `<agent>.prompt.md`.
3. **Verify through the full gate** (never skip `$0` tests or `slices` checks):

```bash
# Layer 1 & Layer 3 static checks + $0 unit/workflow tests
npx agboss check --json
npx agboss gate check pull-request --json
npm test

# Preview affected eval cost, then run the PR gate
npx agboss eval plan --affected origin/main --replay-unchanged --json
npx agboss gate run pull-request --base origin/main --json
```

4. **Confirm no overfitting on release** — After merge, the protected `release` gate runs
   `holdout: true` (`replayCache: false`, `judgeGateTtl: 0`) against the external custody store to
   verify the simplified prompt keeps `visiblePassRate - hiddenPassRate <= holdoutMaxGap`
   (`[eval.holdout-gap]`, exit `5`).
5. **Re-record stale VCR cassettes cleanly** if prompt edits invalidated test cassettes
   (`[vcr.stale-cassette]`):

```bash
AGBOSS_VCR_MODE=record-stale npm test
npm test
```

## Gate the switch: `agboss gate run model-switch` (#726)

A model or provider change is a change of a profile: gate it with the `model-switch` gate of `gates.yaml` (Wiki →
Eval-Discipline). Replay production through the candidate first (credentials the gate never holds), then hand the report to
the gate:

```bash
npx agboss eval shadow-replay --profile candidate --tenant acme --judges --max-spend 3 --report shadow.json --json
npx agboss gate run model-switch --base-profile prod --candidate-profile candidate --shadow-report shadow.json --json
```

- Exit `5` (`eval.model-switch-regressed`): the shadow verdict (`new-error`, `diverged-boundary`, route changes, a judge's pass
  rate) or the matrix (a regressed case or cohort, a Pareto budget, `maxCostIncreasePct`) says the candidate is worse: keep the
  base profile.
- Exit `7` (`gate.shadow-report-missing` / `gate.shadow-report-invalid`): the report is no evidence of this candidate — of
  another profile, cut short by its cap, too small, without `--judges` where `maxJudgePassRateDrop` is set, or committed. Replay
  again; never edit or commit a report.
- Exit `8`: a cap stopped a profile (`eval.budget-exceeded`) or the period limit is spent (`eval.period-budget-exceeded`, at
  `$0`). Never raise a limit of `gates.yaml` yourself: it is a signed change a person makes.
