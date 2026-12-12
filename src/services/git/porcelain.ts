/** One path `git status` reports. */
export interface ChangedPath {
  readonly code: string;
  readonly path: string;
}

/**
 * Parses `git status --porcelain -z --untracked-files=all`: `XY path\0`, and for a rename or a
 * copy `XY to\0from\0` — both names are changed paths.
 */
export function parsePorcelainZ(output: string): readonly ChangedPath[] {
  const fields = output.split("\0");
  const changed: ChangedPath[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    changed.push({ code, path: field.slice(3) });
    if (code.includes("R") || code.includes("C")) {
      i += 1;
      const from = fields[i];
      if (from !== undefined && from !== "") changed.push({ code, path: from });
    }
  }
  return changed;
}

/** The worktrees `git worktree list --porcelain` names, as absolute paths. */
export function parseWorktreeList(output: string): readonly string[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}
