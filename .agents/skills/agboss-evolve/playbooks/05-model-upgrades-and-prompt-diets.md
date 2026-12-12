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

### Step B — Budget-capped stability run & boundary comparison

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
