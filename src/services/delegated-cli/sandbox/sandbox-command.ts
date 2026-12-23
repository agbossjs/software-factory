import type { Clock } from "@agboss/core";
import { spawn } from "node:child_process";
import { runBounded } from "../../process/run-bounded.js";

/** What one sandbox program call (`docker network create`, `bwrap --version`, …) gave back. */
export interface SandboxCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs a sandbox program with no shell and a bounded time; a test passes a fake one. */
export type RunSandboxCommand = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  inheritedFiles?: readonly string[],
) => Promise<SandboxCommandResult>;

/** The real runner: a process group of its own, killed at the timeout. */
export const hostSandboxCommand =
  (clock: Clock): RunSandboxCommand =>
  (command, args, env, timeoutMs, inheritedFiles) =>
    runBounded(command, args, {
      cwd: "/",
      env,
      timeoutMs,
      clock,
      ...(inheritedFiles === undefined ? {} : { inheritedFiles }),
    });

/** A sandbox program that runs alongside the session (the model proxy's container client). */
export interface SandboxProcess {
  /** Its first line of output, or a rejection when it ends before printing one. */
  readonly firstLine: Promise<string>;
  /** Ends it (idempotent). */
  readonly stop: () => void;
}

/**
 * Starts a long-running sandbox program with its stdin held open by this process: when the factory
 * dies, the pipe closes, and a program that exits on the end of its stdin (the model proxy) goes
 * with it.
 */
export type StartSandboxProcess = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) => SandboxProcess;

/** The most of a first line read before it is given up on. */
const FIRST_LINE_MAX = 4096;

/** The real starter. */
export const hostSandboxProcess: StartSandboxProcess = (command, args, env) => {
  const child = spawn(command, [...args], {
    cwd: "/",
    env: { ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => undefined);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-2000);
  });
  const firstLine = new Promise<string>((resolve, reject) => {
    let pending = "";
    // the first line only, bounded; after it the output is read and dropped (never kept)
    const onData = (chunk: Buffer): void => {
      pending += chunk.toString("utf8");
      const at = pending.indexOf("\n");
      if (at >= 0) {
        child.stdout.off("data", onData);
        child.stdout.resume();
        const line = pending.slice(0, at);
        pending = "";
        resolve(line);
      } else if (pending.length > FIRST_LINE_MAX) {
        child.stdout.off("data", onData);
        child.stdout.resume();
        pending = "";
        reject(new Error(`no line within ${String(FIRST_LINE_MAX)} characters`));
      }
    };
    child.stdout.on("data", onData);
    child.once("error", (error) => {
      reject(error);
    });
    child.once("close", (code) => {
      reject(
        new Error(`exited (${String(code)}) before it was ready: ${stderr.trim().slice(-300)}`),
      );
    });
  });
  // a rejection nobody awaits yet must not crash the factory
  firstLine.catch(() => undefined);
  let stopped = false;
  return {
    firstLine,
    stop: () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGKILL");
    },
  };
};
