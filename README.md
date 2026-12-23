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
4. `agboss check --json` in the target — inside the profile's sandbox, with no network and no credential (it loads code the session wrote) — under a heavy-check slot, before control returns; the boundary is looked at again afterwards.

### Where a session runs: `isolation`

Every profile says where its delegated sessions run, and where every later run of the target's own code runs (`agboss check`, `npm test`, the `agboss` tools: after a session the worktree holds code the session wrote, and loading it on the host would undo the sandbox the session ran in):

```yaml
isolation: container          # the default; or os-sandbox, or host-post-check
container: { image: "software-factory-cli:local", egress: proxy }   # container only
```

A mode this machine cannot provide stops the start (`FactoryError.SandboxUnavailable`): a missing `docker`, `bwrap` or `sandbox-exec`, a missing image, an engine that cannot isolate the network. The factory never falls back to a weaker mode. `docker/cli-sandbox/Dockerfile` builds the image (the CLI versions are build arguments you choose).

### What the cage guarantees, and what it does not

All three modes keep the four layers above. What differs is what a session can do _while it runs_:

|                              | `container` (default)                                                                                                                                             | `os-sandbox`                                                                                                                                                                                                | `host-post-check`                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Runs on                      | `docker` / `podman`                                                                                                                                               | `bwrap` (Linux), `sandbox-exec` (macOS)                                                                                                                                                                     | the host, as the user                                                                 |
| Files it can write           | the worktree only (its `.git` read-only), a tmpfs `/tmp`                                                                                                          | the worktree only (its `.git` read-only), a scratch dir                                                                                                                                                     | anything the user can write (only reported writes and the worktree are checked after) |
| Files it can read            | the image and the worktree                                                                                                                                        | the host's files except every `HOME` and the shared temp dirs (`/tmp`, `/var/tmp`; macOS: the per-user temp root; Linux: `/run`) — an empty `HOME` stands in; the CLI's own installation stays readable     | anything the user can read (`~/.ssh`, `~/.aws`, ...)                                  |
| Network of a session         | its model API only, through the model proxy (below); none with `egress: none`                                                                                     | its model API only, through the model proxy: Linux, its own network namespace with loopback only; macOS, the proxy's port on 127.0.0.1 only                                                                 | open                                                                                  |
| Network of the target's code | none                                                                                                                                                              | none                                                                                                                                                                                                        | open                                                                                  |
| Credentials                  | never in the sandbox: the model proxy holds the vendor's key; the session gets a per-run token                                                                    | the same (the proxy runs in the factory's process)                                                                                                                                                          | none passed: the CLI uses its saved login in `HOME`                                   |
| Processes left behind        | the containers are removed after the run, their removal confirmed; those of a factory that died are removed before the next run; the proxy exits with the factory | Linux: own PID namespace, dies with its parent; macOS: no `setsid`/`setpgid`, every process followed from the root (50 ms polls) and killed at teardown, and a supervisor kills the run if the factory dies | process group + `lsof` check                                                          |
| Shell (`claude`)             | `Bash` allowed                                                                                                                                                    | `Bash` allowed                                                                                                                                                                                              | `--tools Read,Edit,Write,Grep,Glob`, `Bash` refused                                   |
| Vendors                      | `claude` (API key or OAuth token), `codex` (API key)                                                                                                              | the same                                                                                                                                                                                                    | `claude` only                                                                         |

Every mode: `claude` reads no settings from the checkout (`--setting-sources user`) and runs no hook (`disableAllHooks`); a session may not write, nor create as a link, what a CLI or the developer's tools load from a checkout — `.claude`, `.mcp.json`, `CLAUDE.local.md`, `.codex`, `.agents`, `AGENTS.override.md`, `.agent`, `.gemini`, `.vscode`, `.envrc`, `.npmrc` — nor `.git` or `.github`, at any depth (they would plant commands for the next session or the human); a `.git` entry below the worktree's root (a nested repository, a link) ends the run before git is asked anything, and the worktree is discarded; a submodule entry added, repointed or removed (in the index or in a commit) is a violation.

**The model proxy.** The vendor CLI is pointed at it (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`) with a per-run token in place of its key. It serves the model endpoints only (`POST /v1/messages`, `/v1/messages/count_tokens`; `POST /v1/responses`, `/v1/chat/completions`) — no Files, Batches or other storage API that could keep data for another account — accepts the run's token only, drops every credential header the session sent, adds the real key, and talks to one fixed origin over TLS. So the session can neither read the key nor send it, nor use the API under an account of its own. `agy` cannot be pointed at such a proxy: it is refused in every mode (and on the host its tools cannot be restricted). `codex` with a ChatGPT login cannot be fronted either: give it `OPENAI_API_KEY`.

**Container details.** `--read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=256 --memory=4g --cpus=2 --init --pull=never`, the image run by the id that was checked (the proxy's image pinned by digest), the user's uid, a tmpfs `HOME`, `--mount` binds of the worktree and its `.git` (checked: a plain file or directory where it stands, never a link). The model proxy runs in a container of its own, attached to the factory (it exits when the factory is gone); the session container sits on an internal network whose gateway is isolated (Docker ≥ 28.0, `gateway_mode=isolated`: the host has no address there) with no DNS. Podman, and Docker before 28.0, are refused with `egress: proxy` (use `egress: none` there). In a container the target's code runs on Linux with the worktree's own `node_modules` (`npx --no-install agboss`, `npm test`): on a macOS host, a dependency with a native build made for macOS will not load there — use `os-sandbox` on macOS for such targets.

**What no mode guarantees.** The session can send anything it read in the worktree to its own model, under your account (that is its job). On macOS (`os-sandbox`, behind `acceptUntrackedSpawnRisk`): a process started by `posix_spawn` with a new session or process group whose parent exits within one 50 ms poll is not followed, and is not killed at teardown (the `lsof` check still finds one that holds the worktree); launchd answers a sandboxed `launchctl print` with the arguments and environment of your other launchd jobs (a session can read, but no longer send them anywhere but its model); `sandbox-exec` is deprecated by Apple (still shipped and used by vendor CLIs themselves) — if a future macOS drops or refuses it, `os-sandbox` refuses to start there. On Linux `os-sandbox` reads the host's files outside `HOME` and the temp dirs (other checkouts under `/srv`, readable files in `/etc`). In every mode a git-ignored file that was modified cannot be restored, only removed, a changed file inside the allowed globs is not judged for content, and the signature of a file above 256 KiB is not content-hashed. Windows is not supported (no sandbox: every mode but `host-post-check` refuses to start).

`host-post-check` is for local development: the start and every session log `[factory.unisolated-host-mode]`. It guarantees what the four layers check after the fact — tracked, untracked and git-ignored files and the git metadata compared with the snapshot, a violation reverted (or, when git's own metadata changed, the worktree declared lost), every git command of the factory in a closed config scope (no system or global config, no `HOME`, hooks, fsmonitor, external diff and textconv off, no replace refs or grafts), a repository whose git config sets anything but a short allowlist of plain keys refused (read once: the bytes checked are the bytes hashed; with #9), the process group and any process still holding the worktree killed — and nothing while the session runs.

### `os-sandbox` on macOS needs an acknowledgement

On macOS `isolation: os-sandbox` runs each session under `sandbox-exec` and follows every process the run starts from its root (polling the process table every 50 ms), killing them all when the run ends. One kind of process escapes that: one started by `posix_spawn` in a new session or process group whose parent exits before the next poll. It is not followed, not killed at the end, and may keep running as you, inside the sandbox's rules (it can still write the worktree, and reach the model proxy while the run lasts). So on macOS `os-sandbox` refuses to start unless the profile says it accepts that risk:

```yaml
isolation: os-sandbox
osSandbox: { acceptUntrackedSpawnRisk: true }
```

Without it the start fails with `FactoryError.SandboxUnavailable`. `isolation: container` has no such gap. On Linux `bwrap` gives the run its own PID namespace, which dies with it: no acknowledgement is asked for there.

## Known gaps in `@agboss/core` 0.1.2

See the issue's report: native Anthropic and Gemini drivers (the API providers use the vendors' OpenAI-compatible endpoints), `preferInstead` on tools, injecting `RateLimitRepository` into a service (the heavy-check slots are lock files, single host), and the `@agboss/{mysql,github,telegram,slack}` packages (storage and channel overlays for them).
