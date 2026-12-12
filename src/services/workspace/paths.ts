import { posix } from "node:path";
import { InvalidTargetError, PathOutsideJailError } from "../../errors/factory-errors.js";

/**
 * A target's `subPath`, normalized: `"."` for the repository root, else a relative `/` path with
 * no `.` or `..` segment. Absolute paths, backslashes, NUL and `..` are refused before anything runs.
 */
export function normalizeSubPath(subPath: string): string {
  if (subPath.includes("\0")) throw new InvalidTargetError("subPath holds a NUL byte");
  if (subPath.includes("\\")) throw new InvalidTargetError("subPath must use / separators");
  if (subPath.startsWith("/") || /^[A-Za-z]:/u.test(subPath)) {
    throw new InvalidTargetError("subPath must be relative");
  }
  if (subPath.split("/").includes(".."))
    throw new InvalidTargetError("subPath must not contain ..");
  const normalized = posix.normalize(subPath === "" ? "." : subPath).replace(/\/+$/u, "");
  return normalized === "" ? "." : normalized;
}

/**
 * A file path a node names (relative to its target), resolved against the target directory of the
 * worktree: the path of the result relative to the worktree root. Lexical check only; the
 * workspace service adds the symlink check on the real files.
 */
export function jailedPath(subPath: string, requested: string): string {
  if (requested.includes("\0") || requested.includes("\\") || requested.startsWith("/")) {
    throw new PathOutsideJailError(requested);
  }
  const joined = posix.normalize(posix.join(subPath, requested));
  const base = subPath === "." ? "" : `${subPath}/`;
  if (joined === ".." || joined.startsWith("../") || (base !== "" && !joined.startsWith(base))) {
    throw new PathOutsideJailError(requested);
  }
  if (joined === "." || joined === ".git" || joined.startsWith(".git/")) {
    throw new PathOutsideJailError(requested);
  }
  return joined;
}
