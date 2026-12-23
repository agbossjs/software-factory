# Playbook 3 — Stage 4 (`$0` Pre-Flight, Multi-Suite PR Gate, Stability & Rollout Safety)

Every live LLM evaluation starts with a `$0` `eval plan` preview and runs under explicit spend and
token caps (`--max-spend` and `--max-tokens`).

## 1. `$0` Spend & Selection Pre-Flight (`eval plan`)

Before spending a single token, preview which suites are affected, which steps will replay from
`.agboss/eval-cache/`, and the upper-bound call/spend estimate:

```bash
npx agboss eval plan --affected origin/main --replay-unchanged --json
```

Inspect `result.suites[]` and `result.totals`:

- Each selected suite lists its `reasons` (`no-baseline`, `surface-changed`, `runtime-changed`,
  `closure-incomplete`, `target-unpinned`).
- Any unpinned dependency (e.g. a `@Rag` without `version` or `fingerprint()`, or a dynamic import)
  runs live — nothing is replayed silently (`#863`).
- For a suite with no baseline yet, estimated spend is `null` (not `0`); set a conservative
  `--max-spend` and `--max-tokens`.

## 2. Budget-Capped Affected PR Gate (`eval run`)

Run only the affected suites with step/judge replay enabled and strict caps:

```bash
npx agboss eval run \
  --affected origin/main \
  --replay-unchanged \
  --max-spend 2.00 \
  --max-tokens 500000 \
  --report .agboss/eval/pr.run.json \
  --json
```

### Reading fast-gate and budget outcomes accurately

- **Fast gate (`--mode fast-gate`, default)** stops a case on its first failed attempt: `passHatK`
  is `false` and `passAtK` is `"unknown"` for skipped runs. Never report `"unknown"` as passed or
  failed.
- **Budget truncation (`[eval.budget-exceeded]`, exit `8`)** sets `passHatK: "unknown"` when
  `executed < planned` and refuses `--save-baseline`.
- **Inspecting a run report** without re-running models:

```bash
npx agboss eval show .agboss/eval/pr.run.json --html .agboss/eval/pr.html
```

## 3. Triaging a Red PR Gate (`exit 5`)

When `eval run` exits `5` (`[eval.regressed]`, `[eval.slice-regressed]`, `[eval.pareto-regressed]`):

1. **Read `attribution` on each failed case** in `--report`:
   - `judge-unreliable` -> stop and follow Playbook 2 (Stage 3, Judge-First).
   - `suspected-provider-drift` / `inconclusive` (unchanged dependency manifest, `#866`) -> check
     provider snapshot pinning (`#1461`) and re-run under stability mode before changing code.
   - `RegressionDetected` (edited node, unchanged approved expectation) -> **fix the node.**
   - `intentDriftSuspected` -> a draft intent change exists for that cohort, but it is a note only
     (never turns a failure green). Stop and ask a human whether to approve an intent change
     (`#1449`) or fix the node.
2. **Never rewrite approved expectations to turn a red PR gate green** (`#1449` + `#1467` mechanism:
   semantic edits without a human-signed intent change fail `gate check` with `[eval.intent-required]`
   or `[eval.intent-scope]`, exit `7`, and invariants fail with `[eval.intent-covers-invariant]`).
3. **Unstable cases (`pass@k` high, `pass^k` low)**: do not bloat prompts. Promote deterministic
   failure patterns into `$0` code/DTO rules — **only where the requirement can be expressed
   formally**:
   - input/output shape or range -> `@agboss/core/dto` decorators;
   - tool argument invariants or preconditions -> `@ToolInterceptor`;
   - deterministic routing or approval checks -> `DecidedBy.Code` `@Router` / `@Arbiter` or `@Action`;
   - hard content bans -> code `@InputGuardrail` / `@OutputGuardrail`.
4. **Tool spins (#1525)**: a failed case whose run repeated a tool call (>= 3 identical calls or a
   ping-pong) or kept failing one tool (>= 4 errors in a row) is printed with `agent.tool-spin` and
   the JSON result's `spinDetected` / `findings` (no argument text). Declare
   `executionLimits.loopPolicy` on that `@Agent` (reference 03) so the loop reminds the model and fails
   fast with `LimitError.ToolSpin` before `maxToolCalls` burns the budget; then fix the cause (the
   tool's refusal guide, a missing sibling tool, the prompt). `agboss check` holds the policy's
   bounds (`[limits.loop-policy-invalid]`) and `check --against` flags tightening it on a resting
   agent (`[resume.tightened-limit]`).
5. **Pareto regressions (`[eval.pareto-regressed]`)**: a case still passes but latency, spend,
   tokens, or retries regressed beyond the suite's Pareto budget or ratchet noise floor. Optimize
   prompt length, tool round-trips, or model tier rather than loosening the baseline (loosening is
   blocked by `[eval.baseline-loosened]` without a time-boxed human waiver via
   `eval approve --baseline <suite> --until <ISO date> --reason <text> --key <path>`).

## 4. Full Stability, Metamorphic & Baseline Update

Before merging to a protected branch (or when establishing a new baseline after all suites pass):

```bash
# Preview full stability + metamorphic cost at $0
npx agboss eval plan --all --mode stability --metamorphic --json

# Run full stability + metamorphic suite and save compact git-committed baselines
npx agboss eval run \
  --all \
  --mode stability \
  --metamorphic \
  --concurrency 4 \
  --max-spend 5.00 \
  --max-tokens 1500000 \
  --report .agboss/eval/stability.run.json \
  --save-baseline \
  --json
```

- Compact baselines (`eval-suites/baselines/<suite>.baseline.json`) are timestamp-free and committed
  to git; full run artifacts live in gitignored `.agboss/eval/`.
- `--save-baseline` fails closed (`[eval.baseline-broken]`, exit `5`) if any case failed, was skipped
  by budget, or skipped Judge Gate.
- Holdout evaluation is **never** run locally — it runs strictly on protected `release` and
  `schedule` CI triggers within its monthly query budget (`#1468`; Playbook 4).

## 5. Blind-Node Coverage (`eval coverage`)

Verify every node of the application is exercised live and asserted by at least one approved case
(replayed visits and drafts never count as verified, `#867`):

```bash
npx agboss eval coverage --all --no-blind-nodes --json
```

Exit `7` (`[eval.blind-nodes]`) lists every `undeclared`, `declared, not run`, `replay only`, or
`live, nothing asserted` node and unresolved router branch. Add isolated node suites
(`@EvalSuite({ target })`) or workflow cases, have a human sign them, and re-run live.

## 6. Rolling-Deploy Compatibility & Boundary Diff (`#1465`)

Before deploying a change that edits DTOs, workflow paths, pauses, limits, or PII policies:

```bash
# 1. Export live snapshots (and resting execution counts) from the deployed store
npx agboss snapshots export --json > .agboss/live-snapshots.json

# 2. Prove compatibility at $0 (Layer 2; exit 6 on [check.incompatible])
npx agboss check --against .agboss/live-snapshots.json --json

# 3. Compare base vs candidate eval baselines/runs at the workflow boundary (with snapshot compat)
npx agboss describe --output .agboss/candidate-snapshot.json
npx agboss eval diff eval-suites/baselines/desk-eval-suite.baseline.json .agboss/eval/pr.run.json \
  --base-snapshot .agboss/live-snapshots.json \
  --candidate-snapshot .agboss/candidate-snapshot.json \
  --json
```

- `agboss check --against` exits `6` if any live paused execution cannot resume cleanly under the
  candidate build.
- For graph refactors with incompatible resting points, follow `agboss-evolve` Playbook 3
  (`onIncompatibleResume`, pause draining, and post-deploy `agboss holds list|lift|cancel`).

## 7. Local Replay Cache Hygiene

`.agboss/eval-cache/` is derived and must never be committed (`[eval.cache-tracked-in-git]`). Prune
stale local entries periodically:

```bash
npx agboss eval prune-cache --max-age 7d --max-size 250 --json
```
