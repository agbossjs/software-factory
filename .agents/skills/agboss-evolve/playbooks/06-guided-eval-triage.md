# Playbook 6 — Guided Triage of Failed Eval Cases (`agboss eval triage`)

Use this playbook when approved eval cases go red after a prompt, policy or model edit and the person
in front of you must tell a **regression** (the code or prompt broke intended behaviour) from an
**intent change** (the business rule intentionally moved for a cohort) — before anything is signed.
`agboss eval triage` (`#1558`) is a headless, `$0`, offline state machine: it sorts the cases, you ask
the person a few closed questions through your own question tool, and it drafts the unsigned
`.intent.yaml` the person later signs (`#1449`, `#1467`). Never answer for the person, never offer
"approve all", and never sign.

## Hard rules

1. **Never invent an answer or a `statement`.** Every answer, and the plain-words statement of what
   changed, is the person's own. "Not sure" is an answer: it lands in `undecided`, never in an intent
   change.
2. **Never sign.** `eval approve` is human-only (`[usage.human-touch-required]`). You print the
   commands `eval triage` gives you and stop. `eval/approvals.jsonl` is never edited.
3. **Invariants are regressions.** A case guarding an invariant (`invariant`, `security`, `path-scope`,
   `compensation`, `budget`, `tenancy`, `pii` cohorts, a ledger invariant, a failed tool invariant) is
   locked into `regression` and is never in a question. An answer that reaches one fails with
   `[eval.triage-invariant-forbidden]` (exit 2): do not retry it with another wording.
4. **No `--show-text`** unless the person asked for raw run text; the plan is structure only (check
   names, route and tool names, cohort tags).
5. **Act only on `regression`.** Fix code or prompts for those cases and nothing else. An
   `intent-change-candidate` waits for the person's signature; `undecided` waits for the person.

## Step 1 — Get the plan at `$0` (no question asked yet)

```bash
npx agboss eval run --suite <suite> --report .agboss/eval/red.run.json
npx agboss eval triage --report .agboss/eval/red.run.json --json
```

Read `result` (`kind: "agboss.eval-triage-plan"`):

| Part                               | What to do                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `prechecked.judgeUnreliable`       | Follow `nextStep` (`agboss eval calibrate`); stop all agent edits until the judge is reliable.                                         |
| `prechecked.simulatorInvalid`      | Fix the simulator (`eval.simulator-invalid`), run again.                                                                               |
| `prechecked.driftOrInconclusive`   | Run again or verify drift (`nextStep`); nothing is asked.                                                                              |
| `buckets.regression` (`invariant`) | Fix the code. Never a question.                                                                                                        |
| `buckets.structural`               | A signature with no semantic change; hand the person its `nextStep` command.                                                           |
| `clusters`                         | Ask the questions below, once per cluster, however many cases it holds. `agreeingDrafts` shows the `mine-traces` evidence that agrees. |

If the plan has no `clusters`, you are done with questions: fix the regressions and hand over the
commands.

## Step 2 — Ask the closed questions, per cluster

For each cluster, show the person its structure — `failedChecks`, `diff.expected` against
`diff.observed`, the cohorts, how many `caseIds` — then ask with your native question UI (Claude Code
`AskUserQuestion`, Gemini/Antigravity, Cursor and Codex equivalents), using the options the plan
gives:

1. `ruleChanged` — "Did a business rule, policy, or user expectation intentionally change for these
   cases?" `yes` / `no` / `not-sure`. `no` is a regression; `not-sure` is undecided.
2. If `yes`: `cohorts` (multi-select from the plan's options, `*` is everyone) and
   `newBehaviourWanted` — "Is the candidate's new outcome what you want for the selected cohort(s)?"
   `no` is still a regression (the code fails the new rule); `not-sure` is undecided.
3. If both are `yes`: ask the person to write, or confirm word for word, the **statement** of what
   changes ("refunds are 30 days for EU customers"). Never write it for them.

If one cluster hides different causes, answer `{ "clusterId": "...", "decision": "split" }` for it,
or run with `--per-case`, and the follow-up plan asks it one case at a time.

## Step 3 — Write the answers and sort

Write `.agboss/eval/triage-answers.json` from the person's answers only:

```json
{
  "planHash": "<copy from the plan>",
  "clusters": [
    { "clusterId": "c-…", "ruleChanged": "no" },
    {
      "clusterId": "c-…",
      "ruleChanged": "yes",
      "cohorts": ["region:eu"],
      "newBehaviourWanted": "yes",
      "statement": "<the person's words>"
    }
  ]
}
```

```bash
npx agboss eval triage --report .agboss/eval/red.run.json --answers .agboss/eval/triage-answers.json --write-intents --json
```

- Pass the same `--per-case` flag the plan was made with; after a `split`, copy the follow-up plan's
  `planHash` and `splitClusters` into the answers and repeat the earlier answers.
- `[eval.triage-stale-plan]` (exit 2) means the run, the cases or the drafts changed since the
  questions were asked: run Step 1 again and re-ask; never edit the hash.
- `--write-intents` drafts one **unsigned** `eval-suites/intent-changes/<workflow>/<id>.intent.yaml`
  per (workflow, cohorts, statement): the person's statement, `scope.cohorts`, `scope.cases` locked to the
  answered clusters' cases (and `scope.nodes` for a suite of one node) so the signed intent covers only those
  cases, and their answers as `eval-triage` evidence. Pass `--cohort-wide` only when the person wants the
  intent to cover every case of its cohorts: it leaves `scope.cases` out. A `mine-traces` draft that agrees
  is completed, its evidence kept.

## Step 4 — Act on the buckets, then hand over

`result.buckets`:

- `regression` — fix the code or prompt, re-run `npx agboss eval run`, and repeat from Step 1 until
  none is left that you can fix.
- `intentChangeCandidate` — touch nothing; the cases wait for the person.
- `structural` and `undecided` — list them; `undecided` needs the person's decision.

Then **stop** and print, verbatim, `result.commands` for the person — the intent change first, then
the cases under it (the case's expectation must be rewritten before the case is signed):

```bash
npx agboss eval approve --key <your key> --item intent-change:<workflow>/<id>
npx agboss eval approve --key <your key> --item case:<suite>/<case>,… --intent <workflow>/<id>
```

`npx agboss gate check pull-request` keeps holding the unsigned draft until a person signs it.
