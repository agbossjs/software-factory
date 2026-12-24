import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import type { TerminatedReason } from "../../dto/session-digest.dto.js";
import { CliSpawnFailedError } from "../../errors/factory-errors.js";
import type { CliLaunch } from "./cli-launch.js";
import { SessionMeter, type SessionLimits } from "./session-meter.js";
import type { StreamParser } from "./stream-parsers/types.js";

export interface SessionOutcome {
  readonly exitCode: number | null;
  /** `completed` and `non-zero-exit` are the CLI's own end; the others are the cage's kill. */
  readonly terminated: TerminatedReason;
  readonly meter: SessionMeter;
  readonly durationMs: number;
  readonly stderrTail: string;
  /** The caller's signal ended it. */
  readonly cancelled: boolean;
}

const TICK_MS = 250;
const STDERR_TAIL = 2000;

/**
 * Ends the process and everything it started (its process group). Called again after the leader
 * exited, it reaps what the session left running in the background: nothing may outlive the
 * session and write into the worktree after the boundary check.
 */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

/**
 * Runs one CLI session in a process group of its own and reads its stdout as JSON lines. The cage
 * (layer 2) is here: each event updates the meter, a breach of the token or USD ceiling kills the
 * group at once, and a watcher on the application's clock kills it on silence or on the total timeout.
 */
export async function runSession(
  launch: CliLaunch,
  parser: StreamParser,
  limits: SessionLimits,
  clock: Clock,
  signal: AbortSignal,
): Promise<SessionOutcome> {
  const startedAt = clock.monotonicNow();
  const meter = new SessionMeter(startedAt);
  let killedFor: TerminatedReason | undefined;
  let cancelled = false;
  let stderrTail = "";

  const inherited = (launch.inheritedFiles ?? []).map((path) => openSync(path, "r"));
  const child = ((): ChildProcessByStdio<Writable, Readable, Readable> => {
    try {
      // the three pipes are there whatever follows them: the extra fds only add to the array
      return spawn(launch.command, [...launch.args], {
        cwd: launch.cwd,
        env: { ...launch.env },
        detached: true,
        stdio: ["pipe", "pipe", "pipe", ...inherited],
      }) as ChildProcessByStdio<Writable, Readable, Readable>;
    } finally {
      for (const fd of inherited) closeSync(fd);
    }
  })();

  if (child.pid !== undefined) launch.onSpawn?.(child.pid);

  const kill = (reason: TerminatedReason): void => {
    killedFor ??= reason;
    killGroup(child);
  };
  const onAbort = (): void => {
    cancelled = true;
    kill("non-zero-exit");
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => {
      reject(new CliSpawnFailedError(launch.command, error.message));
    });
    child.once("close", (code) => {
      resolve(code);
    });
  });
  // a CLI that dies before reading its prompt closes the pipe: that is its exit, not our failure
  child.stdin.on("error", () => undefined);
  child.stdin.end(launch.stdin);
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL);
  });

  let pending = "";
  const feed = (line: string): void => {
    meter.apply(parser.parse(line), clock.monotonicNow());
    const breached = meter.breach(limits, clock.monotonicNow(), startedAt);
    if (breached === "budget-exceeded") kill(breached);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) feed(line);
  });

  const stop = new AbortController();
  const watch = (async (): Promise<void> => {
    for (;;) {
      await clock.sleep(ms(TICK_MS), stop.signal);
      if (stop.signal.aborted) return;
      const breached = meter.breach(limits, clock.monotonicNow(), startedAt);
      if (breached !== undefined) kill(breached);
    }
  })();

  let exitCode: number | null;
  try {
    exitCode = await closed;
  } finally {
    stop.abort();
    signal.removeEventListener("abort", onAbort);
    killGroup(child);
    await watch;
  }
  if (pending.trim() !== "") feed(pending);

  const own: TerminatedReason =
    exitCode === 0 && !meter.finalIsError ? "completed" : "non-zero-exit";
  return {
    exitCode,
    terminated: killedFor ?? own,
    meter,
    durationMs: Math.round(clock.monotonicNow() - startedAt),
    stderrTail,
    cancelled,
  };
}
