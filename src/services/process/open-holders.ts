import type { Clock } from "@agboss/core";
import { childEnvOf, runBounded } from "./run-bounded.js";

/**
 * The processes (other than this one) that have a file under `directory` open or are working in
 * it, by `lsof`. A session's process group is killed, but a child that left it (`setsid`, a
 * daemon) is not in it: this finds the ones that still hold the worktree. A process that holds
 * nothing right now cannot be found this way.
 */
export async function openHolders(
  directory: string,
  clock: Clock,
  lsof = "lsof",
): Promise<readonly number[]> {
  const run = await runBounded(lsof, ["-F", "p", "+D", directory], {
    cwd: "/", // lsof itself must not be working in the directory it looks at
    env: childEnvOf(process.env),
    timeoutMs: 60_000,
    clock,
  });
  // lsof exits 1 when nothing is open, with no output
  if (run.exitCode > 1 || run.timedOut)
    throw new Error(`lsof failed (${String(run.exitCode)}): ${run.stderr.slice(0, 300)}`);
  // `-F p` prints `p<pid>` lines, each followed by its `f<descriptor>` lines, and nothing else: any
  // other answer is not lsof's (BusyBox's prints every open file and exits 0), and is not taken
  // for "nobody"
  const lines = run.stdout.split("\n").filter((line) => line !== "");
  if (!lines.every((line) => /^(?:p\d+|f\S+)$/u.test(line))) {
    throw new Error(`lsof's output was not understood: ${run.stdout.slice(0, 120)}`);
  }
  return [
    ...new Set(lines.filter((line) => line.startsWith("p")).map((line) => Number(line.slice(1)))),
  ].filter((pid) => pid !== process.pid);
}
