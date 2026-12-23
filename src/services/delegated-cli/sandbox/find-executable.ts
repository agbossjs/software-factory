import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/**
 * The absolute path of the executable `name` on `PATH`, or `undefined`. Only absolute `PATH`
 * entries count: a relative one would let a binary planted in the worktree stand in for the
 * sandbox program.
 */
export async function findExecutable(
  name: string,
  path: string | undefined,
): Promise<string | undefined> {
  for (const dir of (path ?? "").split(":")) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}
