import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import type { ModelProxySettings } from "./model-proxy.js";

/** The model proxy of one `os-sandbox` run: a child process of the factory. */
export interface LocalModelProxy {
  /** The TCP port on 127.0.0.1, when it listens on one. */
  readonly port: number | undefined;
  /** The child's pid. */
  readonly pid: number;
  /** The node flags it runs with (its heap bound among them). */
  readonly execArgv: readonly string[];
  /** Stops it and drops every connection (idempotent). */
  readonly close: () => Promise<void>;
}

/**
 * The child's heap: what a session's requests can use at most (bodies in flight are bounded by the
 * proxy's own byte budget, 64 MiB, each held a few times while checked). Past it the child dies
 * of its own out-of-memory — the run fails, the factory and its other runs do not.
 */
const PROXY_HEAP_MB = 512;

const SCRIPT = fileURLToPath(new URL("./model-proxy.ts", import.meta.url));

/** How long the child may take to say it listens. */
const READY_MS = 15_000;

/**
 * Starts the model proxy for one run in a child process (`node model-proxy.ts`, its own heap
 * bound), on a Unix socket (`{ socketPath }`, inside the run's private directory) or on a free
 * port of 127.0.0.1 (`{ port: 0 }`). The credential goes to the child in its environment; the
 * sandbox gets the run's token and a way to reach the proxy, nothing else. The child exits when
 * the factory is gone (its stdin closes).
 */
export async function startLocalModelProxy(
  settings: ModelProxySettings,
  listen: { readonly socketPath: string } | { readonly port: 0 },
  clock: Clock,
): Promise<LocalModelProxy> {
  const execArgv = [
    `--max-old-space-size=${String(PROXY_HEAP_MB)}`,
    // Node 22.16 strips TypeScript types only when asked; later versions do it by default
    ...(process.features.typescript ? [] : ["--experimental-strip-types"]),
  ];
  const child = spawn(process.execPath, [...execArgv, SCRIPT], {
    cwd: "/",
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      PATH: process.env["PATH"] ?? "",
      MODEL_PROXY_UPSTREAM: settings.upstream,
      MODEL_PROXY_ROUTES: settings.routes.join(","),
      MODEL_PROXY_RUN_TOKEN: settings.runToken,
      MODEL_PROXY_AUTH: settings.auth,
      MODEL_PROXY_CREDENTIAL: settings.credential,
      MODEL_PROXY_FLAVOR: settings.flavor,
      ...(settings.model === undefined ? {} : { MODEL_PROXY_MODEL: settings.model }),
      MODEL_PROXY_EXIT_ON_STDIN_END: "1",
      ...("socketPath" in listen
        ? { MODEL_PROXY_SOCKET: listen.socketPath }
        : { MODEL_PROXY_HOST: "127.0.0.1", MODEL_PROXY_PORT: "0" }),
    },
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("the model proxy could not be started");
  const lines = createInterface({ input: child.stdout });
  const ready = (async () => {
    for await (const line of lines) {
      const parsed = JSON.parse(line) as { ready?: boolean; listening?: number | string };
      if (parsed.ready === true) return parsed;
    }
    throw new Error("the model proxy exited before it was ready");
  })();
  const waiting = new AbortController();
  const timer = clock.sleep(ms(READY_MS), waiting.signal).then(() => {
    throw new Error("the model proxy did not start in time");
  });
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closed ??= (async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    })());
  try {
    const answer = await Promise.race([ready, timer]);
    waiting.abort();
    // its log lines (refusals) keep flowing: drained, so a full pipe never stalls it
    child.stdout.resume();
    return {
      port: typeof answer.listening === "number" ? answer.listening : undefined,
      pid,
      execArgv,
      close,
    };
  } catch (error) {
    waiting.abort();
    await close();
    throw error;
  }
}
