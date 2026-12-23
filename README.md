# software-factory

A self-hosted Software Factory built in AGBoss HarnessDSL that creates, verifies and maintains AGBoss applications from Day 0 to Year 2. This is the Wave 1 foundation (`#4`): the shared contracts, the per-node autonomy engine, the 4-layer CLI cage, the worktree saga and the profiles. The Day-0 (`src/workflows/day0/**`) and Day-2 (`src/workflows/day2/**`) workflows build on it.

Needs Node 22.16+ and `@agboss/core` / `@agboss/cli` 0.1.2.

```
npm ci
npx agboss check && npm test      # offline, $0, no API key
```

## Profiles

Two files make a profile, both named after it:

- `profiles/<name>.profile.yaml`: the factory's own settings, per role (`planner`, `implementer`, `testAuthor`, `traceInvestigator`, `acceptanceReviewer`): `mode`, `model`, `delegatedCli`, `maxUsd`, `maxTokens`, `timeoutSeconds`, `stallSeconds`. Selected by `FACTORY_PROFILE` (default `anthropic-api`). Checked when the application starts.
- `src/config/<name>.config.yaml`: the AGBoss application overlay (`agboss check --profile <name>`, `createApp(App, { profile })`): the model and model provider of the controlled agent.

| Profile          | Runs on                                       | Modes it uses                 |
| ---------------- | --------------------------------------------- | ----------------------------- |
| `anthropic-api`  | Anthropic's metered API (`ANTHROPIC_API_KEY`) | controlled-api                |
| `gemini-api`     | Google's metered API (`GEMINI_API_KEY`)       | controlled-api                |
| `openrouter-api` | OpenRouter (`OPENROUTER_API_KEY`)             | controlled-api                |
| `claude-cli`     | your Claude plan (`claude`)                   | controlled-cli, delegated-cli |
| `codex-cli`      | your ChatGPT plan (`codex`)                   | controlled-cli, delegated-cli |
| `agy-cli`        | your Google plan (`agy`)                      | delegated-cli only            |
| `sqlite`         | storage overlay (`FACTORY_SQLITE_PATH`)       |                               |

Either an API profile or a CLI profile works alone: you do not pay for both. `claude-cli` and `agy-cli` ship with `acknowledgeVendorTermsRisk: false` and refuse to start until you set it to `true` yourself; the vendors' terms pages are logged at start. They are for personal local use; production and commercial use is an API profile. The factory never reads or copies a vendor's credential files: a CLI finds its own login through `HOME`.

The acceptance reviewer may not run as the implementer's identity (same mode, CLI and model): the profile is refused.

## The three node modes

- `controlled-api`: the `implementer-agent` over a metered API model and the jailed workspace tools.
- `controlled-cli`: the same agent over a tools-off CLI model (`claude -p`, `codex exec` with their own tools turned off and tool calls emulated as strict JSON). `agy` has no flag that turns its tools off (agboss#1221), so it is refused here and runs as `delegated-cli`.
- `delegated-cli`: a whole coding session of `claude`, `codex` or `agy` inside the cage below.

The tools (`read-workspace-file`, `search-workspace-files`, `write-workspace-file`, `edit-workspace-file`, `inspect-agboss-project`, `scaffold-or-seed-agboss`, `run-project-tests`) work only inside `<worktreeRoot>/<root execution id>/<subPath>`. There is no shell tool. `agboss eval approve`, `eval deprecate`, `signers` and anything about a holdout are refused by the command list.

## The delegated-cli cage

1. Boundary guard: a git snapshot before (clean worktree, HEAD, a digest of the `.git` file, the gitdir, the repository's config, hooks and `info/attributes`, a signature of every git-ignored file) and an inspection after: `git status`, the commits made, the ignored files that changed. A path outside the target's allowed globs, or one of `gates.yaml`, `signers.jsonl`, `eval/approvals.jsonl`, `.git`, `.github` (the workflows only with `allowCiWorkflowEdits`), is a violation: the worktree is reset to the snapshot (`git reset --hard`, `git clean -fdx`) and `FactoryError.BoundaryViolation` is thrown with the digest.
2. Live stream: the CLI's JSON stream (`claude -p --output-format stream-json`, `codex exec --json`, `agy -p --output-format stream-json`) is read as it comes; tools, subagents, tokens and cost are counted; a breach of `maxTokens` or `maxUsd`, silence longer than `stallSeconds` (heartbeats are no progress) or the total `timeoutSeconds` kills the process group.
3. `ExitReportDto`: the last JSON report of the final message is validated; none is `FactoryError.MalformedCliReport`, and the work is reverted.
4. `agboss check --json` in the target, under a heavy-check slot, before control returns; the boundary is looked at again afterwards.

### What the cage guarantees, and what it does not

It guarantees: tracked, untracked and git-ignored files of the worktree, and the git metadata that decides what a git command there runs, are compared with the snapshot after the session; a violation is reverted (or, when git's own metadata changed, the worktree is declared lost and its undo removes it) and no later git command trusts a worktree whose metadata changed; every git command of the factory runs in a closed config scope (no system or global config, no `HOME`, hooks, fsmonitor, external diff and textconv off); a repository whose config names a program (filter, include, alias, diff, fsmonitor, hooksPath, ...) is refused; the session's process group is killed and any process still holding the worktree (`lsof`) is killed, and the run fails closed if one cannot be cleared or the check cannot run; the environment is an allowlist without keys or secrets.

It does not guarantee: containment. The CLI runs as the user with the user's rights. It can read anything the user can, write outside the worktree (only the writes it reports itself are noticed), use the network, and start a process that left the process group and holds nothing open at the moment of the check (it may write later; the boundary is re-checked before the result is used, not continuously). A git-ignored file that was modified cannot be restored, only removed, and a changed file inside the allowed globs is not judged for content. The signature of a file above 256 KiB is not content-hashed. Real containment (a container, a PID and mount namespace, a separate user) is follow-up work.

### `os-sandbox` on macOS needs an acknowledgement

On macOS `isolation: os-sandbox` runs each session under `sandbox-exec` and follows every process the run starts from its root (polling the process table every 50 ms), killing them all when the run ends. One kind of process escapes that: one started by `posix_spawn` in a new session or process group whose parent exits before the next poll. It is not followed, not killed at the end, and may keep running as you, inside the sandbox's rules (it can still write the worktree, and reach the network in a vendor session). So on macOS `os-sandbox` refuses to start unless the profile says it accepts that risk:

```yaml
isolation: os-sandbox
osSandbox: { acceptUntrackedSpawnRisk: true }
```

Without it the start fails with `FactoryError.SandboxUnavailable`. `isolation: container` has no such gap. On Linux `bwrap` gives the run its own PID namespace, which dies with it: no acknowledgement is asked for there.

## Known gaps in `@agboss/core` 0.1.2

See the issue's report: native Anthropic and Gemini drivers (the API providers use the vendors' OpenAI-compatible endpoints), `preferInstead` on tools, injecting `RateLimitRepository` into a service (the heavy-check slots are lock files, single host), and the `@agboss/{mysql,github,telegram,slack}` packages (storage and channel overlays for them).
