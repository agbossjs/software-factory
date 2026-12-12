import { matchesAny } from "./globs.js";

/** Never writable by a node, whatever its `allowedPaths` say (the signed gates and the CI). */
export const PROTECTED_GLOBS: readonly string[] = [
  "gates.yaml",
  "**/gates.yaml",
  "signers.jsonl",
  "**/signers.jsonl",
  "eval/approvals.jsonl",
  "**/eval/approvals.jsonl",
  ".git/**",
  ".git",
  "**/.git/**",
  "**/.git",
  ".github/**",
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
): "protected" | "outside" | undefined {
  // protected names match without case: a case-insensitive file system makes `Gates.YAML` the same file
  const workflowOpened =
    policy.allowCiWorkflowEdits &&
    policy.subPath === "." &&
    matchesAny(path, [CI_WORKFLOW_GLOB], true);
  if (!workflowOpened && matchesAny(path, PROTECTED_GLOBS, true)) return "protected";
  return matchesAny(path, effectiveAllowedGlobs(policy)) ? undefined : "outside";
}

/** Every path that may not have changed. */
export function violations(paths: readonly string[], policy: BoundaryPolicy): readonly string[] {
  return paths.filter((path) => violationOf(path, policy) !== undefined);
}
