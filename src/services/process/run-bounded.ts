import { spawn, type ChildProcessByStdio } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import type { Readable } from "node:stream";
import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import { isAbsolute } from "node:path";
import { CliSpawnFailedError } from "../../errors/factory-errors.js";

export interface BoundedRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface BoundedOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** The application's clock: the timeout runs on it. */
  readonly clock: Clock;
  /** Kept of each stream, from its end; default 1 MiB. */
  readonly maxBytes?: number;
  /** Files opened read-only and handed to the process as fd 3, 4, …. */
  readonly inheritedFiles?: readonly string[];
  /** Told the process's pid as soon as it is spawned. */
  readonly onSpawn?: (pid: number) => void;
}

const KEPT_KEYS = ["HOME", "LANG", "TMPDIR", "USER", "LOGNAME", "TERM", "SystemRoot"] as const;

/** An allowlisted environment for a child of the factory: no secret, no relative `PATH` entry, `CI` on. */
export function childEnvOf(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of KEPT_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  env["PATH"] = (source["PATH"] ?? "")
    .split(":")
    .filter((entry) => entry !== "" && isAbsolute(entry))
    .join(":");
  env["CI"] = "1";
  return env;
}

const tail = (text: string, max: number): string => (text.length > max ? text.slice(-max) : text);

/**
 * Runs a command with no shell, in a process group of its own: a timeout or an abort kills the
 * whole group, and a group that outlives its leader is reaped. A non-zero exit is a result.
 */
export function runBounded(
  command: string,
  args: readonly string[],
  options: BoundedOptions,
): Promise<BoundedRun> {
  const max = options.maxBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    const inherited = (options.inheritedFiles ?? []).map((path) => openSync(path, "r"));
    const child = ((): ChildProcessByStdio<null, Readable, Readable> => {
      try {
        return spawn(command, [...args], {
          cwd: options.cwd,
          env: { ...options.env },
          detached: true,
          stdio: ["ignore", "pipe", "pipe", ...inherited],
        }) as ChildProcessByStdio<null, Readable, Readable>;
      } finally {
        for (const fd of inherited) closeSync(fd);
      }
    })();
    if (child.pid !== undefined) options.onSpawn?.(child.pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const finished = new AbortController();
    void options.clock.sleep(ms(options.timeoutMs), finished.signal).then(() => {
      if (finished.signal.aborted) return;
      timedOut = true;
      killGroup();
    });
    options.signal?.addEventListener("abort", killGroup, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = tail(stdout + chunk.toString("utf8"), max);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"), max);
    });
    child.once("error", (error) => {
      finished.abort();
      reject(new CliSpawnFailedError(command, error.message));
    });
    child.once("close", (code) => {
      finished.abort();
      options.signal?.removeEventListener("abort", killGroup);
      killGroup();
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
  });
}
