# Playbook 1 — Production Readiness, Retention & GDPR Erasure

Use this playbook before initial production launch and whenever auditing retention, privacy,
post-deploy attestation health, or handling a GDPR erasure request (`#865`, `#1030`, `#1461`,
`#1469`, `#1471`).

## 1. Identifiers, PII Surrogates & Encryption Checklist

Verify these invariants in source and via `npx agboss check --json`:

- **Opaque non-PII keys** — `tenantId`, `executionId`, `threadId`, and `actorId` must be opaque,
  high-entropy identifiers (never emails, phone numbers, or names). Keep personal attributes inside
  `TenantContext` / `ExecutionContext` DTO fields annotated with `{ sensitive: PiiAction.* }` so
  traces, logs, and history mask them automatically.
- **Deterministic PII & anonymisation keys (`#1401`, `#1471`)**:
  - Any durable `@DatabaseStorage` combined with `@PiiPolicy`, `@Rag`, or `{ sensitive: PiiAction.* }`
    DTO fields must configure `piiSecret` (`[pii.secret-required]`), which seals persisted
    checkpoints and derives deterministic PII surrogates.
  - Keep a retired `piiSecret` in `previousPiiSecret` during key rotation until all active
    checkpoints and actor rewrites have moved to the new key.
  - Configure a dedicated `@DatabaseStorage({ anonymisationSecret })` for actor pseudonymisation
    (otherwise derived from `piiSecret`; missing both fails closed with
    `[erase.no-anonymisation-key]`, exit `3`).
- **Feedback hook (`app.recordFeedback`)** — Integrate `app.recordFeedback({ tenantId, executionId, score, kind, tags, comment, outcome })`
  from user thumbs-up/down and support escalations. `tags` and `comment` are automatically masked
  through the workflow's PII policies, appended atomically without overwriting execution saves, and
  protect the record from payload compaction.

## 2. Retention & Rolling Payload Compaction

Configure `@Application({ retention })` explicitly (`retention.checkpoints` is obsolete since 0.1.1;
finished trees already leave no checkpoints):

- `executionRecords` — unset by default (nothing kept); set e.g. `hours(24 * 30)` to enable
  `app.recordFeedback`, `agboss executions export`, `eval mine-traces`, and `eval score-traces`.
  Durable storage is required (in-memory warns `[application.in-memory-execution-history]`).
- `idleThreadTtl` — defaults to `Ttl.Forever`; set a finite duration to let the coordinated
  recovery sweep remove idle memory threads (never touching live or paused trees).
- `pauseRecords`, `auditLog`, `costLedgerEntries` — defaults `hours(24)` (`costLedgerEntries` must
  exceed the 30 s lease).
- `fullPayloadGraceWindow` (`#865`) — opt-in, defaults to `Ttl.Forever` (unset / disabled;
  recommended `hours(72)`). When set to a duration, the background retention sweep on the business
  clock compacts ended execution records older than `fullPayloadGraceWindow` in bounded batches per
  look (`ExecutionHistoryRepository.compactPayloadsBefore(cutoff, limit)`), stripping heavy payloads
  (`payloadCompacted: true`) while keeping headers, paths, spend, errors, feedback, anomaly marks
  (`eval score-traces --mark-anomalies`), and compacted memory summaries. Compacted records are never
  re-mined and are counted in `skippedCompacted`. Keep `fullPayloadGraceWindow` at least as long as
  `gates.schedule.eval.every` in `gates.yaml` — otherwise `npx agboss gate check <trigger>` warns
  `[retention.compaction-shorter-than-schedule]`.

## 3. Post-Deploy Attestation & Hold Audit (`#1461`, `#1458`)

After every production deployment, verify two runtime invariants:

1. **Attested starts** — Check readiness health (`/health` / `HealthReport`):
   - `build` component must be healthy (`Degraded` flags either an unattested start via
     `AGBOSS_UNATTESTED_START_REASON` or a `[supply-chain.provenance-overridden]` package).
   - Ensure `AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`, and `AGBOSS_SIGNERS_PATH` are set on
     every production replica so unattested or `staging`-only images cannot start in `prod`.
2. **Zero held executions** — Check the `held-executions` health component (`agboss.cluster.executions.held`
   gauge) and list holds headlessly:

```bash
npx agboss holds list --all-tenants --json
```

If any execution is held (`[execution.held]`), follow Playbook 3 before rolling further.

## 4. GDPR Erasure Workflow (`#1469`, `#1471`)

Erasure operates on four scopes (`tenant`, `owner`, `thread`, and `actor` pseudonymisation), using
a two-phase cancel fence (`agboss_erasure_jobs` + `erased_at`) driven by every store's data map.

### Step A — Always dry-run first (read-only)

```bash
# Preview scope counts without opening a job or blocking traffic
npx agboss erase owner --tenant acme --owner usr-42 --dry-run --json
npx agboss erase thread --tenant acme --thread thr-9 --dry-run --json
npx agboss erase tenant --tenant acme --dry-run --json
npx agboss erase actor --tenant acme --actor emp-7 --dry-run --json
```

STOP and confirm the exact scope with an operator before executing a mutating erasure.

### Step B — Execute with provenance manifest & confirmation

For `tenant`, `owner`, or `thread`, pass `--provenance-manifest-out <file.jsonl>` so every affected
execution/thread id is streamed before erasure, then check tracked eval files for references:

```bash
# Erase one owner and record affected ids for git provenance lookup
npx agboss erase owner \
  --tenant acme \
  --owner usr-42 \
  --provenance-manifest-out .agboss/erase-usr-42.jsonl \
  --confirm owner:acme/usr-42 \
  --json

# Find any tracked eval cases or drafts referencing erased ids (prints file, line, id — never text)
npx agboss eval find-provenance --from-file .agboss/erase-usr-42.jsonl --json
```

For `actor` (keyed pseudonymisation — replaces actor id without deleting executions):

```bash
npx agboss erase actor \
  --tenant acme \
  --actor emp-7 \
  --anonymise-org-id \
  --reassign-open-pauses-to triage-queue \
  --confirm actor:acme/emp-7 \
  --json
```

### Step C — Inspect job status, handle blockers, or cancel Phase 1

```bash
npx agboss erase status <jobId> --json
```

- **`[erase.blocked-by-undo]` (exit `4`)** — Phase 1 kept the block and erased nothing because a
  live undo did not drain within `--undo-drain-timeout`. Wait for undo to finish and retry, or
  cancel Phase 1 (`npx agboss erase cancel <jobId> --dry-run --json` → `--yes --json`, `app.cancelErasure`),
  or only with explicit operator sign-off pass `--abandon-undo`. (Once Phase 2 starts, `erase cancel`
  refuses with `[erase.cannot-cancel]`.)
- **`[erase.blocked-by-open-pauses]` (exit `4`)** — Actor is the sole assignee of open pauses; pass
  `--reassign-open-pauses-to <assignee>` or reassign them first.
- **`[erase.completed-with-residue]` (exit `4`)** — SQLite WAL could not be truncated due to an
  active reader; checkpoint once readers drain and verify the report.
- Review the report's `outOfReach` section (tracing backend, logs, backups, git eval cases) and
  follow Playbook 4 (`eval deprecate`) if any git-tracked eval case holds erased provenance.
