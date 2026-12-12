# Playbook 4 — Schema Migrations, Holdout Rotation & Policy Retirement

Use this playbook when suites outgrow inline TypeScript, DTO or context schemas evolve across many
suites and external holdouts, or superseded business rules must be retired (`#870`, `#888`, `#1031`,
`#1449`, `#1467`, `#1468`).

## 1. Graduate Inline Suites to `casesFrom` Datasets (`#888`)

As a suite grows (dozens to hundreds of cases), extract pure-data cases out of `*.eval-suite.ts`
into a JSONL dataset without breaking existing approvals (moving a case between inline TypeScript
and `casesFrom` preserves its signature, `#1453` Decision 37):

```bash
npx agboss eval extract-cases --suite desk-eval-suite --json
```

- Writes `cases/desk-eval-suite.jsonl` beside the suite (never overwrites an existing file).
- Does not edit `*.eval-suite.ts`: point the suite's `casesFrom` to `"./cases/desk-eval-suite.jsonl"`
  and remove the extracted inline entries from `cases`. Any case holding code (class references,
  custom hooks, functions) is reported under `left` and stays inline.
- Verify with `npx agboss check --json` and `npx agboss eval review --list --json`.

## 2. Migrate Visible Datasets Across All Suites (`eval migrate-cases`, `#1031`)

When a DTO, context, pause shape, or node name changes across suites:

1. Write a deterministic transform module exporting a default function:
   `export default (record, { suite, dataset, index }) => record | null` (`null` drops a record).
2. **Dry-run first at `$0`** (never mutates files):

```bash
npx agboss eval migrate-cases --all --transform eval-suites/migrations/dto-v2.ts --dry-run --json

# If a graph node or suite was renamed (updates baselines and cassettes; --transform optional):
npx agboss eval migrate-cases --all --rename old-agent=new-agent --dry-run --json
```

3. Run the migration on visible `casesFrom` datasets:

```bash
npx agboss eval migrate-cases --all --transform eval-suites/migrations/dto-v2.ts --json
```

- `eval migrate-cases` **never edits `eval/approvals.jsonl`, `signers.jsonl`, or `gates.yaml`**
  (they are sealed during execution; a script that touches them is rolled back and refused with
  `[eval.migration-touched-approvals]`).
- If the transform throws or emits invalid/duplicate records, nothing is written
  (`[eval.migration-invalid]`).
- Inline suites that still need extraction are listed in `inlineSuites` with their `eval extract-cases`
  command.
- Run `npx agboss check --json` to verify every migrated record validates against the updated DTOs.

### Mandatory Human Approval Stop (`#1467`, `#1449`)

Inspect every stale or orphaned item headlessly:

```bash
npx agboss eval review --list --json
```

**STOP HERE.** Present the report to a human, clearly separating the two classes of changes:

- **`structural` / `calibration` changes** (schema-preserving migrations of inputs/contexts/given,
  node renames, judge recalibration, suite/judge renames):

```bash
# Structural migration sign-off (no intent change required)
npx agboss eval approve --suite desk-eval-suite --case c1,c2 --kind structural --reason "DTO v2 migration" --key ~/.ssh/id_ed25519_sk

# Renamed suite or judge (atomically records rename + structural approval in one touch)
npx agboss eval approve --rename old-suite=new-suite --reason "Renamed suite" --key ~/.ssh/id_ed25519_sk
```

- **`semantic` changes** (`expected`, `expectedStatus`, `expectedError`, `tools`, `pauses`,
  `retrieval`, `judges`, `variants`, cohorts): **require a human-signed intent change (`#1449`)**:

```bash
npx agboss eval approve --item intent-change:desk/policy-v2 --key ~/.ssh/id_ed25519_sk
npx agboss eval approve --suite desk-eval-suite --case c3 --intent desk/policy-v2 --key ~/.ssh/id_ed25519_sk
```

## 3. Holdout DTO Migration & Custody Rotation (`#1468`, Decisions 29 & 40)

Holdout cases live outside git in the custodian's store (`AGBOSS_HOLDOUT_STORE`). Never attempt to
read holdout cases or execute PR code on the holdout:

1. Check holdout status and chain health read-only (prints no case contents):

```bash
npx agboss holdout status --json
npx agboss holdout verify --json
```

2. **Hand off to the custodian (human-only)**:
   - Give the custodian the PR-reviewed deterministic transform script (`eval-suites/migrations/dto-v2.ts`).
   - On the custodian's trusted workstation (where `AGBOSS_HOLDOUT_STORE` / `--holdout-store` is accessible), the custodian runs `eval migrate-cases --holdout-only` (which verifies the pinned `holdoutReference` against `signers.jsonl` and `agboss.holdout.v1`, reports moved or dropped cases strictly by opaque `h-…` id, reports any throw by error class name alone, and writes the unsigned migrated dataset at mode `0600` to `--out`), then publishes and signs a **new immutable `holdoutReference`** beside the previous one — leaving `main`'s pinned reference unbroken while the PR is reviewed:

```bash
# 1. Custodian dry-runs the holdout migration (0 case names/values printed; class-only on throw)
npx agboss eval migrate-cases \
  --suite desk-eval-suite \
  --holdout-only \
  --transform eval-suites/migrations/dto-v2.ts \
  --dry-run \
  --json

# 2. Custodian writes the unsigned migrated holdout set (mode 0600) outside git
npx agboss eval migrate-cases \
  --suite desk-eval-suite \
  --holdout-only \
  --transform eval-suites/migrations/dto-v2.ts \
  --out /secure/desk-holdout-v2.jsonl \
  --json

# 3. Human custodian publishes & signs the new immutable holdoutReference (exit 2 in non-TTY shells)
npx agboss holdout rotate \
  --suite desk-eval-suite \
  --cases /secure/desk-holdout-v2.jsonl \
  --replace \
  --key ~/.ssh/custodian_sk
```

- Pin the newly published `holdoutReference` in `@EvalSuite({ holdoutReference: "holdout:sha256:…" })`
  on the PR branch, and have an approver sign the updated `suite-policy` (`eval approve --kind structural`)
  before merge.
- Protected `release` CI verifies the new `holdoutReference` and custodian signature chain
  (`AGBOSS_HOLDOUT_CHECKPOINT`) without executing PR code on the holdout.
- If a single hidden case must be inspected to debug a `[eval.holdout-gap]` failure, the custodian
  explicitly burns it into the visible dataset and tracks the owed replacement:

```bash
npx agboss holdout burn \
  --suite desk-eval-suite \
  --case <opaque-case-id> \
  --visible-out eval-suites/cases/desk-eval-suite.jsonl \
  --key ~/.ssh/custodian_sk
```

## 4. Retiring Superseded Business Rules (`eval deprecate`, `#870`, `#1449`)

Never delete an approved case or suite without a retirement record (deleting leaves an `orphaned`
item that fails `gate check`, exit `7`). Every retirement of a case or suite policy changes what is
right and must cite an approved intent change:

1. Author `eval-suites/intent-changes/<workflow>/<id>.intent.yaml` documenting the superseded
   business rule (never naming an `isInvariant: true` case — `[eval.intent-covers-invariant]`).
2. **STOP for human approval & retirement sign-off**:

```bash
# 1. Human signs the intent change
npx agboss eval approve --item intent-change:desk/retire-legacy-fee --key ~/.ssh/id_ed25519_sk

# 2. Human signs the retirement record (by --case, --tag cohort, --judge, or item id)
npx agboss eval deprecate \
  --case legacy-fee-waiver \
  --suite desk-eval-suite \
  --reason "Legacy fee schedule retired in Q3" \
  --intent desk/retire-legacy-fee \
  --superseded-by standard-fee-waiver \
  --key ~/.ssh/id_ed25519_sk
```

3. Remove the retired case from the suite/dataset if desired, then verify with
   `npx agboss check --json` and `npx agboss gate check pull-request --json`.
