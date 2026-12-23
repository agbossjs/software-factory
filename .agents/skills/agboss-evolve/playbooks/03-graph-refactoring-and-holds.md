# Playbook 3 — Graph Refactoring, Rolling-Deploy Compatibility & Held Executions

Use this playbook when splitting, merging, renaming, or rewiring graph nodes on a live application
that has paused or in-flight executions (`#996`, `#1031`, `#1458`, `#1465`).

## 1. Scaffold & Run `$0` Tests for Refactored Nodes

Whenever you split an agent/workflow into smaller nodes or merge nodes:

```bash
npx agboss generate test --missing --dry-run
npx agboss generate test --missing
npx agboss check --json
npm test
```

Verify isolated behavior with `testAgent`, `testUnit`, and `testService`, and verify pause/restart
continuity with `testWith(App)` + `recoverApp()` (and shared SQLite storage tests for V1 → V2
deployment handoff).

## 2. Export Live Snapshots & Prove Compatibility Before Deploy (`#1465`)

Never guess whether a refactor breaks paused production users. Export the snapshots and resting
execution counts currently stored in production (runs read-only, registers no build rank, sweeps
nothing):

```bash
# Export live snapshots from the deployed store ($0)
npx agboss snapshots export --json > .agboss/live-snapshots.json

# Layer 2 compatibility proof against every live resting point ($0; exit 6 on [check.incompatible])
npx agboss check --against .agboss/live-snapshots.json --json
```

Also compare candidate vs baseline eval runs at the workflow boundary (boundary-level `eval diff`
still compares suites even after internal nodes were split or merged):

```bash
npx agboss describe --output .agboss/candidate-snapshot.json
npx agboss eval diff \
  eval-suites/baselines/desk-eval-suite.baseline.json \
  .agboss/eval/candidate.run.json \
  --base-snapshot .agboss/live-snapshots.json \
  --candidate-snapshot .agboss/candidate-snapshot.json \
  --json
```

### How compatibility works at runtime (`ADR-0043`)

- **Compatible by default** — Executions whose resting point is proven compatible across all six
  persisted channels (path scope/undo, agent loop tools/`answeredWith`, contexts, launches/quorums,
  routing/errors/child finishes, PII policies and ceilings) **continue automatically** on any build
  with `target.buildSequence >= execution.latestBuildSequence`. Prompt edits and unrelated route
  additions strand nobody.
- **Renamed nodes are removed nodes** — Node names are checkpoint and idempotency identities. If you
  rename a node, `check --against` reports every resting execution at the old name.
- **Handling incompatible resting points (`exit 6`)**:
  1. Either keep the old node/contract reachable during a two-step rolling drain while new traffic
     routes to the v2 path; OR
  2. Author and unit-test a custom `WorkflowSettings.builder().onIncompatibleResume(…)` policy
     explicitly handling the reported resting points; OR
  3. Drain or cancel resting pauses intentionally before cutover.

If a node was renamed and you are updating baselines and cassettes across suites, see Playbook 4
(`npx agboss eval migrate-cases --all --rename old-node=new-node`).

## 3. Post-Deploy Held-Execution & Rollback Operations (`#1458`, `#1465`)

When no live build can continue an execution (incompatible snapshot after a forced deploy, a lost
`piiSecret`, or `[model.snapshot-mismatch]`), the framework freezes the tree under `frameworkHold`
**before** pause timers can expire — keeping the checkpoint intact and undoing nothing.

`frameworkHold` (`agboss holds`, `app.listHeld` / `app.liftHold` / `app.cancelHeld`) is **distinct**
from operator pause (`app.pause` / `app.unpause`): `app.unpause` never clears a `frameworkHold`.

### The hold policy acts first (`#1552`)

Since 0.1.3 the framework acts on a held tree by its `holdPolicy` before an operator does: a compatible build of
another id lifts `restored-value-invalid`, `no-compatible-build` and `model-snapshot-mismatch` trees on its own (under
the tree's lease, `actor: "system:hold-policy"` in the status history); every reason is escalated once across the
cluster (`initial`, then `escalated` after `escalateAfter`) to the `HoldEscalationNotice` channel or the
`hold.escalation-due` log; an opt-in `ttl` cancels with the full undo and stays held on `[execution.hold-undo-blocked]`.
Watch `agboss.cluster.executions.oldest_held.age` and `agboss.instance.holds.policy_actions`; what is still held after a
deployment is what the policy could not prove — inspect it as below, by group.

### Step A — Inspect held executions (read-only)

```bash
npx agboss holds list --all-tenants --json
# `groups`: one per (reason, heldByBuildId) with count, oldest age, recommendedAction and recommendedCommand
# Filter by build, reason (all five), execution, thread, or tenant:
npx agboss holds list --tenant acme --reason no-compatible-build --limit 50 --json
```

### Step B — Roll back build rank if lifting on an older build (`#1465`)

`agboss holds lift` refuses to lift a hold onto a build whose `buildSequence` is lower than the
build that last touched the execution. If you rolled back to a previous compatible build `<v1-buildId>`,
promote its rank first (dry-run before `--yes`):

```bash
# Preview the new buildSequence rank without mutating the store
npx agboss snapshots activate --build <v1-buildId> --dry-run --json

# After operator confirmation, promote the build rank
npx agboss snapshots activate --build <v1-buildId> --yes --json
```

### Step C — Lift or cancel holds (always `--dry-run` first)

Never run `holds lift` or `holds cancel` without `--dry-run` first (`[usage.confirmation-required]`,
exit `2` without `--dry-run` or `--yes`):

```bash
# Preview which held executions would be lifted (adjusts pause deadlines by wall-clock hold time)
npx agboss holds lift --build <buildId> --all-tenants --dry-run --json

# Execute after operator confirmation (crash-safe; shifts open pause deadlines once per hold epoch)
npx agboss holds lift --build <buildId> --all-tenants --yes --note "Restored compatible build" --json

# Cancel held executions that cannot be recovered (runs undo; fails closed on [execution.hold-undo-blocked])
npx agboss holds cancel --execution <executionId> --tenant acme --dry-run --json
npx agboss holds cancel --execution <executionId> --tenant acme --yes --note "Operator approved cancel" --json
```

If an execution's checkpoint cannot be unsealed for undo (`[execution.hold-undo-blocked]`), restore
the missing key (`previousPiiSecret`) first, or use `app.stop` in code as the explicit no-undo
escape hatch.
