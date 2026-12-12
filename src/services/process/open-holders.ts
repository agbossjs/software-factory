import type { Clock } from "@agboss/core";
import { childEnvOf, runBounded } from "./run-bounded.js";

/**
 * The processes (other than this one) that have a file under `directory` open or are working in
 * it, by `lsof`. A session's process group is killed, but a child that left it (`setsid`, a
 * daemon) is not in it: this finds the ones that still hold the worktree. A process that holds
 * nothing right now cannot be found this way.
 */
export async function openHolders(directory: string, clock: Clock): Promise<readonly number[]> {
  const run = await runBounded("lsof", ["-F", "p", "+D", directory], {
    cwd: "/", // lsof itself must not be working in the directory it looks at
    env: childEnvOf(process.env),
    timeoutMs: 60_000,
    clock,
  });
  // lsof exits 1 when nothing is open, with no output
  if (run.exitCode > 1 || run.timedOut)
    throw new Error(`lsof failed (${String(run.exitCode)}): ${run.stderr.slice(0, 300)}`);
  return [
    ...new Set(
      run.stdout
        .split("\n")
        .filter((line) => line.startsWith("p"))
        .map((line) => Number(line.slice(1))),
    ),
  ].filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}
