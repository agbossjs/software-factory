# Playbook 2 — Stage 2 (Cold-Start Seeding & Human Review Stop) and Stage 3 (Judge Gate & Baseline Sync)

Cold-start seeding generates **drafts**, never active gating cases or signed fixtures. An agent
prepares drafts and inspects them headlessly, then **stops** for a human to sign them with a real
key (`#1467`).

## Stage 2 — Cold-Start Seeding & Mandatory Human Review Stop

### 1. Initialize or reset the signers registry (human-only)

If `signers.jsonl` does not exist yet (or after copying a template project or upgrading from an SSH
key to a hardware security key), a human initializes or resets the registry in a terminal:

```bash
# First-time setup (creates signers.jsonl, pins locally, signs existing gates.yaml, prints CI pins)
npx agboss signers init --key ~/.ssh/id_ed25519_sk --id lead

# Starting fresh after copying a template or switching key type (human-only; --yes required if files exist)
npx agboss signers reset --key ~/.ssh/id_ed25519_sk --id lead --yes

# Inspect current signers and print CI pins (AGBOSS_SIGNERS_ROOT, AGBOSS_SIGNERS_CHECKPOINT)
npx agboss signers list --json
npx agboss signers pin --json
```

When moving to production hardware-key enforcement, a human runs
`npx agboss signers require-hardware --key ~/.ssh/id_ed25519_sk` and sets `signing: { mode: hardware }`
in `gates.yaml`.

### 2. Seed draft Judge Gate fixtures (`eval seed-judge`)

Every model `@Judge` used in an `@EvalSuite` needs held-out fixtures in
`eval-suites/judges/<judge>.fixtures.jsonl` (`mustPass`, `mustFail`, and `adversarial` — prompt
injection attempts that the judge must still fail):

```bash
# Bootstrap (3 + 3 + 3 fixtures — sufficient for local and pull-request Bootstrap profile)
npx agboss eval seed-judge AnswerGroundedJudge --bootstrap --max-spend 0.50 --json

# Strict (10 + 10 + 10 fixtures — required for protected, release, and schedule gates)
npx agboss eval seed-judge AnswerGroundedJudge --max-spend 1.50 --json
```

- Pass `--model <id>` and `--provider <name>` from a **different vendor family** than the judged
  agent to avoid `[judge.same-model-family]`.
- Output goes to `eval-suites/judges/<judge>.fixture-drafts.jsonl` — outside the judge's protected
  surface, so drafts never invalidate existing signatures.

### 3. Seed `$0` eval case drafts (`eval seed`) & draft metamorphic variants (`eval variants`)

Generate `$0` drafts from recorded VCR cassettes or structural DTO boundaries, and optionally
synthesize budget-capped paraphrase and counterfactual variant drafts:

```bash
# From a recorded cassette (records observed route/tool calls/answer; no expectation invented)
npx agboss eval seed --suite desk-eval-suite --from-cassette __cassettes__/desk-agent.cassette.json --json

# Structural DTO boundary drafts ($0, capped by --count)
npx agboss eval seed --suite desk-eval-suite --count 5 --json

# DTO-validated paraphrase and counterfactual variant drafts (budget-capped, writes <suite>.eval-drafts.json)
npx agboss eval variants --suite desk-eval-suite --count 3 --max-spend 0.50 --max-tokens 100000 --json
```

- Drafts are written to `<suite>.eval-drafts.json` beside the suite file — never mutating
  `*.eval-suite.ts` and never acting as active gates.
- `eval seed` drafts contain `observed` behavior and **no expectation** (`needs: ["input"]` for
  cassette drafts); `eval variants` drafts carry DTO-validated inputs, any serialized `given`
  fixtures, and only the `VariantRelation`s applicable to the suite kind. Review the drafts, copy
  valid cases and `variant(input, relation)` entries into the suite's `cases` (or a `casesFrom`
  JSONL/YAML dataset), write explicit expectations (`expected`, `expectedStatus` or
  `expectedError`, `tools`, `retrieval`, `judges`), and verify with `npx agboss check --json`
  (`[eval.case-invalid]`, `[eval.duplicate-case]`).

### 4. Inspect pending items headlessly & STOP for human approval

Never invoke `npx agboss eval review` without `--list` in a headless shell (`[usage.tty-required]`,
exit 2). Always inspect headlessly:

```bash
npx agboss eval review --list --json
npx agboss eval review --judge AnswerGroundedJudge --list --json
npx agboss eval surfaces --all --json
```

#### MANDATORY HUMAN REVIEW STOP (`#1467`)

**STOP HERE.** An agent cannot sign approvals (`[usage.human-touch-required]`, exit 2 under hardware
signing). Present the human with:

1. The list of `draft`, `stale`, `orphaned`, and `forked` items (cases, suite policies, judges,
   `project-policy`) and why each changed (`parts` from `eval review --list --json`).
2. The list of judge fixture drafts (`id`, `kind`, `task`, `output`) from
   `eval review --judge <Judge> --list --json`.
3. The exact copyable commands for the human to run in a terminal with their key:

```bash
# Sign approved judge fixtures (moves selected drafts into <judge>.fixtures.jsonl and signs the judge)
npx agboss eval approve --judge AnswerGroundedJudge --fixture mp-1,mf-1,adv-1 --key ~/.ssh/id_ed25519_sk

# Sign approved cases / policies (name explicit items or sign everything currently pending)
npx agboss eval approve --suite desk-eval-suite --case refund-within-policy,refund-denied --key ~/.ssh/id_ed25519_sk
npx agboss eval approve --key ~/.ssh/id_ed25519_sk
```

Do not resume until the human confirms the signatures are committed and `npx agboss eval review --list --json`
shows zero blocking unsigned/stale items.

## Stage 3 — Judge Gate Readiness & Baseline Sync

### 1. Check Judge Gate state at `$0`

```bash
npx agboss eval status --json
```

Inspect `result.judges[]`:

| Profile     | Triggers                           | Fixtures     | Thresholds                                                                                  |
| ----------- | ---------------------------------- | ------------ | ------------------------------------------------------------------------------------------- |
| `Bootstrap` | `local`, `pull-request`            | 3 + 3 + 3    | `TPR >= 2/3`, `TNR >= 2/3`, `adversarial === 1.00` (emits `[judge.low-fixture-confidence]`) |
| `Strict`    | `protected`, `release`, `schedule` | 10 + 10 + 10 | `TPR >= 0.90`, `TNR >= 0.90`, `adversarial === 1.00`, Cohen's `κ >= 0.70`                   |

### 2. Judge-First Stop on Judge Gate failure (`#871`)

If `eval run` or `gate run` stops with:

- `[judge.unapproved-fixtures]` (exit `7`) — fixtures are missing or unsigned; return to Stage 2's
  Human Review Stop.
- `[eval.judge-unreliable]` or `[eval.judge-inconclusive]` (exit `8`) — the judge itself failed its
  fixtures or hit budget/missing-verdict limits.

**STOP ALL `@Agent` EDITS IMMEDIATELY.** An unreliable judge cannot validate an agent:

1. Check agreement against human labels offline at `$0` (saved `--report` or `--traces` from
   `eval score-traces`), and after editing the judge verify TPR, TNR, and Cohen's κ live at `$0`
   agent cost (`--live` runs only the targeted `@Judge` on saved masked inputs):

```bash
npx agboss eval calibrate --report .agboss/eval/latest.run.json --labels eval/labels/desk-eval-suite.jsonl --json
npx agboss eval calibrate --judge <Judge> --live --report .agboss/eval/latest.run.json --labels eval/labels/desk-eval-suite.jsonl --max-spend 0.50 --max-tokens 100000 --json
```

2. Fix the `@Judge` prompt rubric, model family (`[judge.same-model-family]`), threshold, or
   ambiguous fixtures.
3. Have a human re-sign the updated judge and fixtures (`eval approve --kind calibration --reason "..."`).
4. Never use `--skip-judge-gate` to save a baseline (`--save-baseline` refuses unverified runs).

### 3. Re-score baselines at `$0` agent cost on `[eval.judge-changed]`

When a `@Judge` surface changed since the suite's baseline was recorded, `eval run` stops at `$0`
with `[eval.judge-changed]` (exit `8`) so agents are not blamed for a stricter rubric. Re-score
visible baselines using the saved run's `judged` outputs without re-running agents:

```bash
npx agboss eval rescore-baseline \
  --from-run .agboss/eval/main.run.json \
  --fill-missing \
  --max-spend 1.00 \
  --max-tokens 500000 \
  --save-baseline \
  --json
```

- Without `--fill-missing`, verdicts come strictly from `.agboss/eval-cache/` (or `--from-cache <dir>`)
  at `$0`; `--fill-missing` calls only the changed judge's model within `--max-spend` / `--max-tokens`.
- If the rescore fails with `[eval.rescore-stale]` (more than the judge changed) or
  `[eval.rescore-no-judged]`, run a fresh budgeted `eval run` in Stage 4 instead.
- Do not touch the holdout locally — protected CI re-scores the holdout in the external custody
  store (`#1468`).
