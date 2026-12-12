# Software Factory: instructions for coding agents

This is an [AGBoss](https://agboss.dev) application (`SoftwareFactoryApplication`) that builds and maintains AGBoss applications. Before writing AGBoss code read `.agents/skills/agboss/SKILL.md` (managed by `agboss check`, never edit it).

The loop after every change: `npx agboss check` → `npm run typecheck` → `npm run lint` → `npm test`.

## Project rules

- Every component is stateless (`agboss/no-component-state`). A service that touches the file system, `git`, a child process or the network says so: `@Injectable({ effect })` and `@AllowAmbientEffects({ reason })`, and is reached through a split `@Port` (`reads` vs `writes-idempotent` vs `writes-external`) with `injectAs`. `npx agboss check` reports no `[effect.*]`, `[state.*]` or `[limits.*]` diagnostic.
- Nothing in `src/` may reach a path outside the execution's worktree, write `gates.yaml`, `signers.jsonl`, `eval/approvals.jsonl`, `.git/**` or `.github/**`, or run `agboss eval approve`, `eval deprecate`, `signers` or anything about a holdout: those are decisions of a human, and the cage and the command list refuse them. Never weaken those checks to make a test pass.
- Tests are `$0`: no real model API, no real CLI session. Use fake and scripted models (`@agboss/core/testing`) and the fake CLIs of `tests/support`.
- One workflow area per issue: `src/workflows/foundation/**` is the foundation, `src/workflows/day0/**` and `src/workflows/day2/**` belong to the Day-0 and Day-2 issues and stay file-disjoint.
- Same quality bar as the framework: strict lint (typescript-eslint strict), `knip` (no unused files or dependencies), small files, one class per file, no `any`.
