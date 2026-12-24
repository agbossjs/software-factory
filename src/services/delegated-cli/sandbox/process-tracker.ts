import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import { ContainmentError } from "../../../errors/factory-errors.js";
import type { RunSandboxCommand } from "./sandbox-command.js";

/** One process as `ps` lists it; `started` tells a reused pid from the process the run made. */
export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly started: string;
}

/** Parses `ps -A -o pid=,ppid=,pgid=,lstart=` (lstart: five words, `Mon Dec 23 16:27:47 2026`). */
export function parseProcessRows(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const words = line.trim().split(/\s+/u);
    if (words.length < 8) continue;
    const [pid, ppid, pgid] = words.slice(0, 3).map(Number);
    if (pid === undefined || ppid === undefined || pgid === undefined) continue;
    if (![pid, ppid, pgid].every((value) => Number.isInteger(value) && value > 0)) continue;
    rows.push({ pid, ppid, pgid, started: words.slice(3, 8).join(" ") });
  }
  return rows;
}

const key = (row: ProcessRow): string => `${String(row.pid)}@${row.started}`;

/**
 * The processes of one run: its root and everything descended from it — by parent, or by process
 * group — as seen by polling the process table while the run lives. A process stays the run's
 * after its parent died and it was handed to launchd (the poll saw it before), and by its start
 * time a pid the system gave to another process later is never mistaken for it.
 */
export function descendantsIn(
  rows: readonly ProcessRow[],
  known: ReadonlyMap<string, ProcessRow>,
): ProcessRow[] {
  const byKey = new Map(known);
  const pids = (): Set<number> => {
    const alive = new Set(rows.map(key));
    // a root not yet seen by a poll (no start time) still counts: its children name it
    return new Set(
      [...byKey.values()]
        .filter((row) => row.started === "" || alive.has(key(row)))
        .map((row) => row.pid),
    );
  };
  for (let grew = true; grew;) {
    grew = false;
    const ours = pids();
    for (const row of rows) {
      if (byKey.has(key(row))) continue;
      if (ours.has(row.ppid) || ours.has(row.pgid)) {
        byKey.set(key(row), row);
        grew = true;
      }
    }
  }
  return [...byKey.values()];
}

const POLL_MS = 50;
const KILL_ROUNDS = 10;
const KILL_PAUSE_MS = 200;
const PS_MS = 10_000;

/**
 * Follows one run's processes from its root's pid until `stop`, then kills every one still alive
 * (by pid, after checking its start time) until none is left; processes that keep appearing, or a
 * process table that cannot be read, are a `ContainmentError`. The sandbox refuses `setsid` and
 * `setpgid`, so a process leaves the run's group only through `posix_spawn` with a new session or
 * group; one whose parent also exits before the next poll is not seen — the window is one poll
 * (50 ms).
 */
export class ProcessTracker {
  readonly #known = new Map<string, ProcessRow>();
  readonly #stopped = new AbortController();
  #polling: Promise<void> | undefined;

  constructor(
    private readonly run: RunSandboxCommand,
    private readonly clock: Clock,
  ) {}

  /** Starts following the run whose root is `pid` (and its process group). */
  attach(pid: number): void {
    this.#known.set(`root:${String(pid)}`, { pid, ppid: 0, pgid: pid, started: "" });
    this.#polling ??= this.#poll();
  }

  async #rows(): Promise<ProcessRow[]> {
    const listed = await this.run(
      "/bin/ps",
      ["-A", "-o", "pid=,ppid=,pgid=,lstart="],
      { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      PS_MS,
    );
    if (listed.exitCode !== 0 || listed.timedOut) {
      throw new ContainmentError(
        `cannot read the process table: ${listed.stderr.trim().slice(0, 200)}`,
      );
    }
    return parseProcessRows(listed.stdout);
  }

  #absorb(rows: readonly ProcessRow[]): void {
    // first everything that hangs off what is known (the root's placeholder included) ...
    for (const row of descendantsIn(rows, this.#known)) this.#known.set(key(row), row);
    // ... then the placeholder goes: seen, the root's own row (its start time guards it from now
    // on) stands in for it; not seen, the root is gone and its pid may go to another process —
    // nothing unrelated may be adopted through it
    for (const [placeholder, root] of [...this.#known].filter(([name]) =>
      name.startsWith("root:"),
    )) {
      this.#known.delete(placeholder);
      const row = rows.find((candidate) => candidate.pid === root.pid);
      if (row !== undefined) this.#known.set(key(row), row);
    }
  }

  async #poll(): Promise<void> {
    while (!this.#stopped.signal.aborted) {
      try {
        this.#absorb(await this.#rows());
      } catch {
        // a missed poll is caught up by the final sweep, which fails closed
      }
      await this.clock.sleep(ms(POLL_MS), this.#stopped.signal);
    }
  }

  /** Stops following, then kills the run's processes until none is alive. */
  async killAll(): Promise<void> {
    this.#stopped.abort();
    await this.#polling;
    for (let round = 0; round < KILL_ROUNDS; round += 1) {
      const rows = await this.#rows();
      this.#absorb(rows);
      const alive = new Set(rows.map(key));
      const ours = [...this.#known.values()].filter(
        (row) => alive.has(key(row)) && row.pid !== process.pid,
      );
      if (ours.length === 0) return;
      for (const row of ours) {
        try {
          process.kill(row.pid, "SIGKILL");
        } catch {
          // gone already
        }
      }
      await this.clock.sleep(ms(KILL_PAUSE_MS));
    }
    throw new ContainmentError("processes of the sandboxed run keep running after being killed");
  }
}
