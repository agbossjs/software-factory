import { DelegatedCliKind } from "../../config/factory-config.js";
import { matchesAny } from "./globs.js";

/**
 * What each vendor CLI loads and runs from a checkout (settings with hooks, MCP servers, rules):
 * a session writing them would plant commands for the next session or the human. Keyed by CLI, so
 * a CLI cannot be added without saying what its config is. `.agents` (skills and rules codex and
 * agy read) is the agboss skills directory too: only `agboss check --sync-only` writes it, which the
 * factory never runs inside a session's boundary (the post-session `agboss check` writes no skill).
 */
export const AGENT_CONFIG: Readonly<
  Record<
    DelegatedCliKind,
    { readonly directories: readonly string[]; readonly files: readonly string[] }
  >
> = {
  [DelegatedCliKind.Claude]: { directories: [".claude"], files: [".mcp.json", "CLAUDE.local.md"] },
  [DelegatedCliKind.Codex]: { directories: [".codex", ".agents"], files: ["AGENTS.override.md"] },
  [DelegatedCliKind.Agy]: { directories: [".agent", ".agents", ".gemini"], files: [] },
};

/** Directories never written, nor created, nor replaced by a link, at any depth. */
const PROTECTED_DIRECTORIES: readonly string[] = [
  ".git",
  ".github",
  ...new Set(Object.values(AGENT_CONFIG).flatMap((config) => config.directories)),
  // the developer's tools: editor tasks and launch configs, dev containers (initializeCommand runs
  // on the host), git hook managers
  ".vscode",
  ".idea",
  ".devcontainer",
  ".husky",
  ".lefthook",
  ".lefthook-local",
  ".yarn",
  ".mise",
  ".config/mise",
];

/**
 * Files never written, at any depth. A list of what is known to run: it lowers the risk, it is
 * not complete — the host never runs a tool from the worktree's config without the integrity gate.
 */
const PROTECTED_FILES: readonly string[] = [
  "gates.yaml",
  "signers.jsonl",
  ...Object.values(AGENT_CONFIG).flatMap((config) => config.files),
  // what a shell, a package manager or a hook manager runs on the developer's machine
  ".envrc",
  ".npmrc",
  ".yarnrc.yml",
  ".pnpmfile.cjs",
  ".pre-commit-config.yaml",
  ".devcontainer.json",
  ".yarnrc",
  ".pnpmfile.mjs",
  // the whole file: its settings run code (pnpm hooks, patches, catalogs of git deps)
  "pnpm-workspace.yaml",
  "mise.toml",
  ".mise.toml",
  "mise.*.toml",
  ".mise.*.toml",
  ".config/mise.toml",
  "mise/config.toml",
  "mise/config.*.toml",
  "lefthook.*",
  ".lefthook.*",
  "lefthook-local.*",
  ".lefthook-local.*",
];

/**
 * Never writable by a node, whatever its `allowedPaths` say: the signed gates and the CI, git's
 * metadata, and what a CLI or the developer's tools load from a checkout. A directory name is
 * protected as itself (a link of that name counts) and as everything below it, at any depth.
 */
export const PROTECTED_GLOBS: readonly string[] = [
  ...PROTECTED_DIRECTORIES.flatMap((name) => [name, `**/${name}`, `${name}/**`, `**/${name}/**`]),
  ...PROTECTED_FILES.flatMap((name) => [name, `**/${name}`]),
  "eval/approvals.jsonl",
  "**/eval/approvals.jsonl",
];

/** What `allowCiWorkflowEdits: true` opens again (Day-0 scaffolding only). */
export const CI_WORKFLOW_GLOB = ".github/workflows/**";

/** What a node may write: the target's directory, the globs inside it, the protected files never. */
export interface BoundaryPolicy {
  readonly subPath: string;
  /** Globs relative to the target directory; default everything inside it. */
  readonly allowedPaths: readonly string[];
  readonly allowCiWorkflowEdits: boolean;
}

/** The allowed globs as paths of the worktree root: each one scoped inside `subPath`. */
export function effectiveAllowedGlobs(policy: BoundaryPolicy): readonly string[] {
  const prefix = policy.subPath === "." ? "" : `${policy.subPath}/`;
  const allowed = policy.allowedPaths.length === 0 ? ["**"] : policy.allowedPaths;
  const scoped = allowed.map((glob) => `${prefix}${glob.replace(/^\.?\//u, "")}`);
  return policy.allowCiWorkflowEdits && policy.subPath === "."
    ? [...scoped, CI_WORKFLOW_GLOB]
    : scoped;
}

/** Why a path of the worktree root may not be changed, or `undefined` when it may. */
export function violationOf(
  path: string,
  policy: BoundaryPolicy,
  protectedDirs: readonly string[] = [],
): "protected" | "outside" | undefined {
  // protected names match without case: a case-insensitive file system makes `Gates.YAML` the same file
  const workflowOpened =
    policy.allowCiWorkflowEdits &&
    policy.subPath === "." &&
    matchesAny(path, [CI_WORKFLOW_GLOB], true);
  if (!workflowOpened && matchesAny(path, PROTECTED_GLOBS, true)) return "protected";
  // directories the repository's own tool config names (lefthook's source_dir)
  if (
    matchesAny(
      path,
      protectedDirs.flatMap((dir) => [dir, `${dir}/**`]),
      true,
    )
  ) {
    return "protected";
  }
  return matchesAny(path, effectiveAllowedGlobs(policy)) ? undefined : "outside";
}

/** Every path that may not have changed. */
export function violations(
  paths: readonly string[],
  policy: BoundaryPolicy,
  protectedDirs: readonly string[] = [],
): readonly string[] {
  return paths.filter((path) => violationOf(path, policy, protectedDirs) !== undefined);
}
