# Playbook 4 — Stage 5 (4-Tier CI Blueprints, Build Attestation & Handoff)

CI always invokes `npx agboss gate run <trigger>` (never ad-hoc stitched scripts that accept
committed reports as evidence). Each trigger runs stages fail-fast in fixed order and preserves the
failing layer's exit code (`3` language · `6` compatibility · `7` project gate · `5` quality · `8`
eval blocked).

## 1. Required GitHub Repository Protection (Two-Tier Model, `#1453` Decision 117)

Because `on: pull_request` runs the workflow file from the PR head commit, a PR could otherwise
delete Step 1. Never switch to `on: pull_request_target` (pwn-request risk). Enforce protection at
one of two tiers:

1. **Recommended (Organizations / Enterprise)** — Configure a **GitHub Ruleset with a Required
   Workflow** (`Require workflows to pass before merging`) sourced from the base branch or a central
   repository so PR edits to `.github/workflows/` cannot remove Step 1.
2. **Baseline minimum (any repository)** — Enable **Branch Protection / Ruleset** on `main`
   (`Require status checks: agboss gate`, `Require a pull request before merging`, disallow direct
   pushes) **plus** `.github/CODEOWNERS` guarding `.github/**` with **Require review from Code
   Owners** (note `.github/**` is also inside the signed `project-policy` surface).
3. **Mandatory for both tiers** — Run `protected` and `release` workflows strictly on protected
   branches/tags using **GitHub Protected Environments** so `attester` and `holdout` secrets never
   reach a PR runner.

## 2. Production `gates.yaml` Blueprint

Every edit to `gates.yaml` changes `project-policy` and must be signed by an approver (`#1466`,
`#1467`). Unknown keys fail closed (`[gates.invalid]`, exit `7`).

```yaml
language:
  warnings: error
compatibility:
  warnings: error
  against:
    - snapshots/
tests:
  required: true
  command: "npm test"
build:
  command: "npx tsc -p tsconfig.build.json"
  outputDirectory: "dist"
cassettes:
  maxAge: 30d
signing:
  mode: hardware
eval:
  judgeGateTtl: 24h
  replayCacheTtl: 24h
  noBlindNodes: true
  maxTokens: 2000000
  holdoutBudget: 10
  holdoutMaxGap: 0.10
gates:
  pull-request:
    tests: required
    eval:
      mode: fast-gate
      suites: affected
      maxSpend: "2 USD"
      maxTokens: 500000
      replayCache: true
      replayCacheTtl: 24h
  protected:
    tests: required
    eval:
      mode: stability
      maxSpend: "10 USD"
      maxTokens: 2000000
      holdoutMaxAge: 7d
      replayCache: false
      judgeGateTtl: 0
    attest: [staging]
  release:
    tests: required
    eval:
      mode: stability
      holdout: true
      maxSpend: "20 USD"
      maxTokens: 4000000
      replayCache: false
      judgeGateTtl: 0
    attest: [prod]
  schedule:
    eval:
      mode: stability
      holdout: true
      every: 7d
      maxSpend: "15 USD"
      maxTokens: 3000000
      replayCache: false
      judgeGateTtl: 0
      driftMinSamples: 5
```

- `holdout: true` is permitted **only** on `release` and `schedule` (`pull-request` and `protected`
  fail closed with `[gates.invalid]`, so a monthly holdout budget never deadlocks merges).
- On `protected` and `release`, `supply-chain` (`@agboss/*` Sigstore provenance, `#1485`) and
  unpinned model alias checks (`#1461`; allow exceptions only via signed
  `models: { allowUnpinnedAliases: [{ model, reason }] }`) run **before** `tests` and `eval`, so a
  compromised package never touches CI secrets or burns a monthly holdout query.

## 3. Repository Variables & Protected Environment Secrets

Set these outside git:

- **Repository variables** (public values printed by `npx agboss signers pin`):
  - `AGBOSS_SIGNERS_ROOT` — genesis hash of `signers.jsonl`.
  - `AGBOSS_SIGNERS_CHECKPOINT` — `<seq>:<recordHash>` pin preventing registry rollback.
- **Protected Environment `protected-attest`** (only on `main` / release tags; NEVER on PRs):
  - `AGBOSS_ATTESTER_KEY_PEM` (written to a `0600` temp file and passed via `--attest-key` or
    `AGBOSS_ATTESTER_KEY_PATH`).
- **Protected Environment `release-holdout`** (only on release tags / scheduled runs on `main`):
  - `AGBOSS_HOLDOUT_STORE` — external custody store location (`#1468`).
  - `AGBOSS_HOLDOUT_CHECKPOINT` — `<seq>:<recordId>` printed by `npx agboss holdout verify --json`.

## 4. Tier 1 — `pull-request` Workflow (Two-Checkout Trust Split)

```yaml
name: agboss gate
on: pull_request
permissions:
  contents: read
jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    env:
      BASE_SHA: ${{ github.event.pull_request.base.sha }}
      AGBOSS_SIGNERS_ROOT: ${{ vars.AGBOSS_SIGNERS_ROOT }}
      AGBOSS_SIGNERS_CHECKPOINT: ${{ vars.AGBOSS_SIGNERS_CHECKPOINT }}
    steps:
      # Trusted base checkout — runs Step 1 with zero PR code execution
      - uses: actions/checkout@v5
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          persist-credentials: false
      # Untrusted PR checkout — read strictly as data during Step 1
      - uses: actions/checkout@v5
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          path: pr
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci --ignore-scripts
      # Step 1: data-only verification of signers.jsonl, eval/approvals.jsonl, project-policy,
      # test presence, and all case/suite-policy/judge sourceDigests
      - name: Gate, trust checks (PR read as data)
        run: |
          git -C pr fetch --no-tags "$GITHUB_WORKSPACE" "$BASE_SHA"
          ./node_modules/.bin/agboss gate run pull-request --pr ./pr --base "$BASE_SHA"
      # Restore main's attester-signed eval cache read-only (PRs never save to it)
      - name: Restore attested eval cache (read-only)
        uses: actions/cache/restore@v4
        with:
          path: pr/.agboss/eval-cache
          key: agboss-eval-cache-${{ github.base_ref }}-${{ hashFiles('package-lock.json') }}
          restore-keys: |
            agboss-eval-cache-${{ github.base_ref }}-
      # Step 2: untrusted PR execution with zero attester or holdout secrets
      - name: Gate, PR stages (no attester or holdout secrets)
        working-directory: pr
        env:
          OPENROUTER_API_KEY: ${{ secrets.PR_EVAL_OPENROUTER_API_KEY }}
        run: |
          npm ci --ignore-scripts
          npx agboss gate run pull-request --base "$BASE_SHA"
```

## 5. Tier 2 — `protected` Workflow (`main`: Provenance, Stability, Cache Attestation & Staging Build)

```yaml
name: agboss protected
on:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  protected:
    runs-on: ubuntu-latest
    environment: protected-attest
    timeout-minutes: 45
    env:
      AGBOSS_SIGNERS_ROOT: ${{ vars.AGBOSS_SIGNERS_ROOT }}
      AGBOSS_SIGNERS_CHECKPOINT: ${{ vars.AGBOSS_SIGNERS_CHECKPOINT }}
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci --ignore-scripts
      - name: Run protected gate (supply-chain → language → compat → gate → tests → stability → build & attest staging)
        env:
          AGBOSS_ATTESTER_KEY_PEM: ${{ secrets.AGBOSS_ATTESTER_KEY_PEM }}
        run: |
          key_file="$(mktemp)"
          trap 'rm -f "$key_file"' EXIT
          chmod 600 "$key_file"
          printf '%s\n' "$AGBOSS_ATTESTER_KEY_PEM" > "$key_file"
          ./node_modules/.bin/agboss gate run protected --attest-key "$key_file"
      # Prune derived cache and save main's agboss.eval-cache.v1-attested cache for PRs
      - name: Prune and save attested eval cache
        run: ./node_modules/.bin/agboss eval prune-cache --max-age 7d --max-size 250 --json
      - uses: actions/cache/save@v4
        with:
          path: .agboss/eval-cache
          key: agboss-eval-cache-main-${{ hashFiles('package-lock.json') }}-${{ github.sha }}
      # Package the attested outputDirectory (never rebuild in Docker)
      - name: Upload attested build artifact
        uses: actions/upload-artifact@v4
        with:
          name: attested-build-staging
          path: |
            dist/
            package.json
            package-lock.json
            signers.jsonl
```

## 6. Tier 3 — `release` Workflow (Protected Tags: Provenance, External Holdout & `[prod]` Attestation)

```yaml
name: agboss release
on:
  push:
    tags: ["v*"]
permissions:
  contents: read
jobs:
  release:
    runs-on: ubuntu-latest
    environment: release-holdout
    timeout-minutes: 60
    env:
      AGBOSS_SIGNERS_ROOT: ${{ vars.AGBOSS_SIGNERS_ROOT }}
      AGBOSS_SIGNERS_CHECKPOINT: ${{ vars.AGBOSS_SIGNERS_CHECKPOINT }}
      AGBOSS_HOLDOUT_STORE: ${{ secrets.AGBOSS_HOLDOUT_STORE }}
      AGBOSS_HOLDOUT_CHECKPOINT: ${{ vars.AGBOSS_HOLDOUT_CHECKPOINT }}
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci --ignore-scripts
      - name: Verify holdout store custody chain before spending tokens
        run: ./node_modules/.bin/agboss holdout verify --json
      # supply-chain runs first so compromised @agboss/* packages never burn a monthly holdout query
      - name: Run release gate (supply-chain → tests → stability + holdout → build & attest prod)
        env:
          AGBOSS_ATTESTER_KEY_PEM: ${{ secrets.AGBOSS_ATTESTER_KEY_PEM }}
        run: |
          key_file="$(mktemp)"
          trap 'rm -f "$key_file"' EXIT
          chmod 600 "$key_file"
          printf '%s\n' "$AGBOSS_ATTESTER_KEY_PEM" > "$key_file"
          ./node_modules/.bin/agboss gate run release --attest-key "$key_file"
      - uses: actions/upload-artifact@v4
        with:
          name: attested-build-prod
          path: |
            dist/
            package.json
            package-lock.json
            signers.jsonl
```

## 7. Tier 4 — `schedule` Workflow (Periodic Live & Holdout Drift Check)

```yaml
name: agboss schedule
on:
  schedule:
    - cron: "0 4 * * 1"
permissions:
  contents: read
jobs:
  drift:
    runs-on: ubuntu-latest
    environment: release-holdout
    timeout-minutes: 60
    env:
      AGBOSS_SIGNERS_ROOT: ${{ vars.AGBOSS_SIGNERS_ROOT }}
      AGBOSS_SIGNERS_CHECKPOINT: ${{ vars.AGBOSS_SIGNERS_CHECKPOINT }}
      AGBOSS_HOLDOUT_STORE: ${{ secrets.AGBOSS_HOLDOUT_STORE }}
      AGBOSS_HOLDOUT_CHECKPOINT: ${{ vars.AGBOSS_HOLDOUT_CHECKPOINT }}
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    steps:
      - uses: actions/checkout@v5
        with:
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci --ignore-scripts
      # judgeGateTtl: 0 and replayCache: false detect live model/provider drift and holdout gap
      - run: ./node_modules/.bin/agboss gate run schedule
```

## 8. Packaging & Deploying the Attested Build (`#1461`, `#1485`)

Never rebuild TypeScript inside Docker (a fresh build would invalidate `agboss.manifest.json`).
Package the attested `outputDirectory` directly with production-only dependencies (`developmentOnly`
`@agboss/*` packages like `@agboss/cli` are pruned safely and verified at start):

```dockerfile
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY dist ./dist
COPY signers.jsonl /etc/agboss/signers.jsonl
CMD ["node", "dist/http/server.js"]
```

At runtime, pin the registry from operator-controlled infrastructure (outside the build directory):

- `AGBOSS_SIGNERS_ROOT` — genesis hash of `signers.jsonl`.
- `AGBOSS_SIGNERS_CHECKPOINT` — `<seq>:<recordHash>` minimum sequence pin.
- `AGBOSS_SIGNERS_PATH` — path to the operator-mounted `signers.jsonl` (e.g.
  `/etc/agboss/signers.jsonl`; never read from a writable build directory).

Start verifies `dist/agboss.manifest.json`, file hashes, `@agboss/*` provenance, and the active
canonical profile offline before serving traffic — so an image attested only for `staging` cannot
start with profile `prod`. Emergency override (recorded in start logs and degraded health):
`AGBOSS_UNATTESTED_START_REASON="<ticket and reason>"`.

## 9. Handoff to `agboss-evolve`

Once the application is live in production, switch to `agboss-evolve`
(`.agents/skills/agboss-evolve/SKILL.md`) for:

- Production readiness, retention compaction, and GDPR erasure (`agboss erase`, `eval find-provenance`);
- Production trace mining (`eval mine-traces`, `eval score-traces`) and Judge-First live recalibration;
- Rolling-deploy graph refactoring, live-snapshot compatibility, and held-execution operations
  (`agboss holds list|lift|cancel`, `agboss snapshots activate`);
- Multi-suite schema migrations (`eval extract-cases`, `eval migrate-cases`, custodian
  `holdout rotate`) and policy retirement (`eval deprecate`);
- Model upgrades (`--profile`), baseline rescoring, and prompt diets.

## 10. Period limits, notifications and the model switch (#726)

- **`maxSpendPerPeriod`** (a gate's own, or `eval.maxSpendPerPeriod` for every gate) needs a **`spendStore`** — `{ kind:
local-disk }` on a persistent runner, `{ kind: s3, bucket: <name> }` where runners share nothing (`AWS_*` from the job's
  secrets). Without one `gate check` fails with `[gate.period-budget-needs-store]` (exit `7`). Each run reserves what its eval
  stage may spend before any model call; a re-run of a failed job (`GITHUB_RUN_ATTEMPT`) writes beside the first attempt.
- **`notify: { channel: github }`** on the `schedule` gate opens one `agboss:drift` issue per regressed suite and comments on it
  while it is open; give the job `issues: write` and `GITHUB_TOKEN`. An inconclusive run (exit `8`) is never reported.
- **`model-switch`**: a workflow on pull requests that change `src/config/**` runs `agboss eval shadow-replay … --report
shadow.json`, then `agboss gate run model-switch --base-profile prod --candidate-profile <new> --shadow-report shadow.json`
  (Wiki → Eval-Discipline).
