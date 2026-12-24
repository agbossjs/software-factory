import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { Clock } from "@agboss/core";
import { IsolationMode } from "../../../config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../errors/factory-errors.js";
import type { CliLaunch } from "../cli-launch.js";
import { bwrapArgs, SANDBOX_HOME, SYSTEM_ROOTS } from "./bwrap-args.js";
import { startLocalModelProxy, type LocalModelProxy } from "./local-model-proxy.js";
import type { ModelProxySettings, UpstreamAuth } from "./model-proxy.js";
import { exactModelOf } from "./model-request-policy.js";
import { FORWARDER_SCRIPT, SUPERVISOR_SCRIPT } from "./run-helpers.js";
import { findExecutable } from "./find-executable.js";
import { ProcessTracker } from "./process-tracker.js";
import type { SandboxBackend, SandboxedLaunch, SandboxScope } from "./sandbox-backend.js";
import type { RunSandboxCommand } from "./sandbox-command.js";
import { seatbeltProfile } from "./seatbelt-profile.js";
import { sandboxSeccompFilter, seccompSupported } from "./seccomp-filter.js";
import { credentialOf, VENDOR_FRONTING, type VendorFronting } from "./vendor-access.js";
import { checkedWorktree } from "./worktree-root.js";

/** macOS ships it here; a `sandbox-exec` found anywhere else is not trusted. */
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROBE_MS = 30_000;

/** The port of the forwarder inside a Linux run's own network namespace. */
const FORWARDER_PORT = 3128;

/** The model proxy's settings for one run. */
const proxySettingsFor = (
  fronting: {
    readonly vendor: VendorFronting;
    readonly credential: string;
    readonly auth: UpstreamAuth;
  },
  token: string,
  model: string | undefined,
): ModelProxySettings => {
  const exact = exactModelOf(fronting.vendor.flavor, model);
  return {
    upstream: fronting.vendor.upstream,
    routes: fronting.vendor.routes,
    runToken: token,
    auth: fronting.auth,
    credential: fronting.credential,
    flavor: fronting.vendor.flavor,
    ...(exact === undefined ? {} : { model: exact }),
  };
};

/** `fn` run at most once; later calls share the first call's promise. */
function once(fn: () => Promise<void>): () => Promise<void> {
  let started: Promise<void> | undefined;
  return () => (started ??= fn());
}

/** Variables that point a CLI at its saved login inside HOME: the sandbox hides HOME, they go too. */
const HOME_POINTERS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGY_CONFIG_DIR"] as const;

export interface OsNativeDeps {
  readonly run: RunSandboxCommand;
  readonly clock: Clock;
  readonly source: NodeJS.ProcessEnv;
  /** `process.platform`; a test passes another. */
  readonly platform?: NodeJS.Platform;
  /** The profile's `osSandbox.acceptUntrackedSpawnRisk`: macOS refuses to run without it. */
  readonly acceptUntrackedSpawnRisk?: boolean;
  /** The run's token; default 32 random bytes. */
  readonly newToken?: () => string;
}

const isInside = (path: string, dir: string): boolean =>
  path === dir || path.startsWith(dir === sep ? dir : dir + sep);

/**
 * The directory a CLI's executable needs readable, and no more: the package of a node CLI
 * (`<prefix>/lib/node_modules/<pkg>` or `<prefix>/lib/node_modules/@scope/<pkg>`), else the
 * directory the executable itself sits in. Never widened to a parent: a `<home>/bin/x` exposes
 * `<home>/bin`, not HOME.
 */
export function installPrefixOf(executable: string): string {
  const marker = `${sep}lib${sep}node_modules${sep}`;
  const at = executable.indexOf(marker);
  if (at > 0) {
    const [first = "", second = ""] = executable.slice(at + marker.length).split(sep);
    const pkg = first.startsWith("@") ? `${first}${sep}${second}` : first;
    if (pkg !== "" && !pkg.endsWith(sep)) return executable.slice(0, at + marker.length) + pkg;
  }
  return dirname(executable);
}

/**
 * `IsolationMode.OsSandbox`: the run happens under the operating system's own sandbox, on the
 * host's binaries — `bwrap` on Linux, `sandbox-exec` (Seatbelt; deprecated by Apple, still
 * shipped) on macOS. The user's HOME is hidden (an empty one stands in), the worktree is the only
 * writable place besides the run's scratch dir, its `.git` is read-only. A vendor session never
 * holds its credential: a model proxy in the factory's own process does, and the session can reach
 * that proxy and nothing else (Linux: its own network namespace, the proxy's Unix socket through a
 * forwarder on 127.0.0.1; macOS: the proxy's port on 127.0.0.1 only). A run of the target's code
 * has no network. On macOS a supervisor outside the sandbox kills the run when the factory dies.
 * A missing or refusing sandbox program is a `FactorySandboxUnavailableError`.
 */
export class OsNativeSandbox implements SandboxBackend {
  readonly mode = IsolationMode.OsSandbox;

  constructor(private readonly deps: OsNativeDeps) {}

  async ensureAvailable(): Promise<void> {
    await this.#homes();
    const platform = this.deps.platform ?? process.platform;
    if (platform === "darwin") {
      this.#refuseUnacceptedSpawnRisk();
      // a trivial profile that sandbox-exec must accept and run under
      const probe = await this.deps
        .run(
          SANDBOX_EXEC,
          ["-p", "(version 1)(allow default)", "/usr/bin/true"],
          { PATH: "/usr/bin:/bin" },
          PROBE_MS,
        )
        .catch((error: unknown) => ({
          exitCode: -1,
          stdout: "",
          stderr: String(error),
          timedOut: false,
        }));
      if (probe.exitCode !== 0 || probe.timedOut) {
        throw this.#unavailable(
          `${SANDBOX_EXEC} does not run a profile here: ${probe.stderr.trim().slice(0, 300)}`,
        );
      }
      return;
    }
    if (platform === "linux") {
      const bwrap = await this.#bwrap();
      if (!seccompSupported())
        throw this.#unavailable(`no seccomp filter for the architecture ${process.arch}`);
      // user namespaces may be off, or this bwrap may not take a seccomp program: the probe tells
      const dir = await mkdtemp(join(await realpath(tmpdir()), "sf-bwrap-probe-"));
      let probe;
      try {
        await writeFile(join(dir, "filter.bpf"), sandboxSeccompFilter());
        probe = await this.deps.run(
          bwrap,
          [
            "--die-with-parent",
            "--unshare-pid",
            "--ro-bind",
            "/",
            "/",
            "--seccomp",
            "3",
            "--",
            "/bin/true",
          ],
          { PATH: "/usr/bin:/bin" },
          PROBE_MS,
          [join(dir, "filter.bpf")],
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      if (probe.exitCode !== 0 || probe.timedOut) {
        throw this.#unavailable(
          `bwrap cannot make a sandbox here: ${probe.stderr.trim().slice(0, 300)}`,
        );
      }
      return;
    }
    throw this.#unavailable(`no OS sandbox for ${platform}`);
  }

  async prepare(launch: CliLaunch, scope: SandboxScope): Promise<SandboxedLaunch> {
    const platform = this.deps.platform ?? process.platform;
    if (platform !== "linux" && platform !== "darwin") {
      throw this.#unavailable(`no OS sandbox for ${platform}`);
    }
    if (platform === "darwin") this.#refuseUnacceptedSpawnRisk();
    // the worktree the execution names, checked: a .git link would make a bind follow it
    const { root: worktreePath, dotGit } = await checkedWorktree(this.mode, scope.worktreePath);
    const inside = relative(scope.worktreePath, launch.cwd);
    if (inside.startsWith("..")) throw this.#unavailable(`${launch.cwd} is outside the worktree`);
    const cwd = join(worktreePath, inside);
    const homes = await this.#homes();
    const executable = await this.#executableOf(launch);
    const node = await this.#realOrUndefined(await findExecutable("node", launch.env["PATH"]));
    const fronting = this.#frontingOf(scope);
    /**
     * The installations of the CLI and of node that stand in a hidden directory: readable again.
     * One that is a hidden directory, holds one, or holds the worktree would expose what the
     * sandbox hides: the run is refused instead.
     */
    const installsIn = (hidden: readonly string[]): string[] => {
      const prefixes = [
        ...new Set(
          [executable, node].flatMap((path) => (path === undefined ? [] : [installPrefixOf(path)])),
        ),
      ].filter((prefix) => hidden.some((dir) => isInside(prefix, dir)));
      for (const prefix of prefixes) {
        if (hidden.some((dir) => isInside(dir, prefix)) || isInside(worktreePath, prefix)) {
          throw this.#unavailable(
            `the CLI's installation ${prefix} would expose a hidden directory or the worktree's surroundings`,
          );
        }
      }
      return prefixes;
    };
    /**
     * A vendor session's root is an allowlist (SYSTEM_ROOTS): the CLI's and node's installations
     * elsewhere are added, read-only. One that holds the worktree is refused.
     */
    const toolchainOutside = (hidden: readonly string[]): string[] => {
      const prefixes = [
        ...new Set(
          [executable, node].flatMap((path) => (path === undefined ? [] : [installPrefixOf(path)])),
        ),
      ].filter(
        (prefix) =>
          !SYSTEM_ROOTS.some((root) => isInside(prefix, root)) &&
          !hidden.some((dir) => isInside(prefix, dir)),
      );
      for (const prefix of prefixes) {
        if (
          prefix === "/" ||
          isInside(worktreePath, prefix) ||
          hidden.some((dir) => isInside(dir, prefix))
        ) {
          throw this.#unavailable(
            `the CLI's installation ${prefix} would expose a hidden directory or the worktree's surroundings`,
          );
        }
      }
      return prefixes;
    };
    // the run's private directory: outside every view of the sandbox, 0700
    const userTmp = await realpath(tmpdir());
    const runDir = await mkdtemp(join(userTmp, "sf-run-"));
    await chmod(runDir, 0o700);
    let proxy: LocalModelProxy | undefined;
    const cleanup = async (): Promise<void> => {
      await proxy?.close();
      await rm(runDir, { recursive: true, force: true });
    };
    try {
      const token = (this.deps.newToken ?? (() => randomBytes(32).toString("hex")))();
      const baseEnv = this.#envOf(
        launch,
        fronting === undefined ? undefined : { token, fronting: fronting.vendor },
      );
      if (platform === "linux") {
        if (fronting !== undefined && node === undefined) {
          throw this.#unavailable("no node on PATH to carry a vendor session to its model proxy");
        }
        if (fronting !== undefined) {
          await writeFile(join(runDir, "forwarder.cjs"), FORWARDER_SCRIPT, { mode: 0o444 });
          proxy = await startLocalModelProxy(
            proxySettingsFor(fronting, token, scope.model),
            {
              socketPath: join(runDir, "model.sock"),
            },
            this.deps.clock,
          );
        }
        // the target's code gets no Unix socket at all; a vendor session needs one, to its proxy
        await writeFile(
          join(runDir, "filter.bpf"),
          sandboxSeccompFilter(process.arch, { denyUnixSockets: fronting === undefined }),
        );
        const hidden = [...homes, "/tmp", "/var/tmp", "/run"];
        const args = bwrapArgs({
          worktreePath,
          dotGit,
          homePaths: homes,
          readOnlyPaths: installsIn(hidden),
          toolchainPaths: fronting === undefined ? [] : toolchainOutside(hidden),
          cwd,
          model:
            fronting === undefined || node === undefined
              ? undefined
              : { runDir, node, port: FORWARDER_PORT },
          command: launch.command,
          args: launch.args,
          seccompFd: 3,
        });
        const modelEnv =
          fronting === undefined
            ? {}
            : {
                [fronting.vendor.baseUrlVariable]:
                  `http://127.0.0.1:${String(FORWARDER_PORT)}${fronting.vendor.baseUrlPath}`,
              };
        return {
          launch: {
            ...launch,
            command: await this.#bwrap(),
            args,
            env: { ...baseEnv, ...modelEnv, HOME: SANDBOX_HOME, TMPDIR: "/tmp" },
            inheritedFiles: [join(runDir, "filter.bpf")],
          },
          // --unshare-pid and --die-with-parent: the whole tree is gone with bwrap
          teardown: once(cleanup),
        };
      }
      const scratch = await mkdtemp(join(userTmp, "sf-sandbox-"));
      // every shared temp dir: /tmp, /var/tmp, and the per-user dir that holds T (temp) and C (caches)
      const sharedTmp = await Promise.all(
        ["/tmp", "/var/tmp"].map((path) => realpath(path).catch(() => path)),
      );
      const hidden = [...new Set([...homes, ...sharedTmp, dirname(userTmp), userTmp])];
      if (fronting !== undefined) {
        proxy = await startLocalModelProxy(
          proxySettingsFor(fronting, token, scope.model),
          { port: 0 },
          this.deps.clock,
        );
      }
      const profile = seatbeltProfile({
        worktreePath,
        scratchPath: scratch,
        hiddenPaths: hidden,
        readOnlyPaths: installsIn(hidden),
        proxyPort: proxy?.port,
      });
      await writeFile(join(runDir, "supervisor.cjs"), SUPERVISOR_SCRIPT, { mode: 0o444 });
      const tracker = new ProcessTracker(this.deps.run, this.deps.clock);
      const modelEnv =
        fronting === undefined || proxy?.port === undefined
          ? {}
          : {
              [fronting.vendor.baseUrlVariable]:
                `http://127.0.0.1:${String(proxy.port)}${fronting.vendor.baseUrlPath}`,
            };
      return {
        launch: {
          ...launch,
          cwd,
          // the supervisor (outside the sandbox) leads the run's group and kills it should the
          // factory die; the sandboxed command runs under it
          command: process.execPath,
          args: [
            join(runDir, "supervisor.cjs"),
            "--",
            SANDBOX_EXEC,
            "-p",
            profile,
            launch.command,
            ...launch.args,
          ],
          env: { ...baseEnv, ...modelEnv, HOME: scratch, TMPDIR: scratch },
          // every process the run starts is followed from its root, and killed at teardown
          onSpawn: (pid) => {
            tracker.attach(pid);
          },
        },
        teardown: once(async () => {
          try {
            await tracker.killAll();
          } finally {
            await rm(scratch, { recursive: true, force: true });
            await cleanup();
          }
        }),
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /**
   * How a vendor session reaches its model: `undefined` for a run of the target's code. A vendor
   * that cannot be fronted by the model proxy, or whose credential the factory does not hold,
   * refuses the run.
   */
  #frontingOf(
    scope: SandboxScope,
  ):
    | { readonly vendor: VendorFronting; readonly credential: string; readonly auth: UpstreamAuth }
    | undefined {
    if (scope.vendor === undefined) return undefined;
    const vendor = VENDOR_FRONTING[scope.vendor];
    if (vendor === undefined) {
      throw this.#unavailable(
        `${scope.vendor} cannot be pointed at a proxy that holds its credential: it does not run in a sandbox`,
      );
    }
    const credential = credentialOf(vendor, this.deps.source);
    if (credential === undefined) {
      throw this.#unavailable(
        `no credential for ${scope.vendor} in the factory's environment (one of ${vendor.credentials.map((entry) => entry.variable).join(", ")})`,
      );
    }
    return { vendor, credential: credential.value, auth: credential.auth };
  }

  /**
   * The environment inside: the launch's, without pointers into HOME and without any credential
   * variable; a vendor session gets the run's token in its key variable and its quieting variables.
   */
  #envOf(
    launch: CliLaunch,
    model: { readonly token: string; readonly fronting: VendorFronting } | undefined,
  ): Record<string, string> {
    const credentials = new Set(
      Object.values(VENDOR_FRONTING).flatMap((vendor) =>
        vendor === undefined ? [] : vendor.credentials.map((entry) => entry.variable),
      ),
    );
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(launch.env).filter(
        ([key]) =>
          !(HOME_POINTERS as readonly string[]).includes(key) &&
          !credentials.has(key) &&
          // a proxy the host names is no way out of a sandbox with no network: never inherited
          !/^(?:http|https|all|no|ftp)_proxy$/iu.test(key),
      ),
    );
    if (model === undefined) return env;
    return { ...env, ...model.fronting.env, [model.fronting.tokenVariable]: model.token };
  }

  /**
   * Every HOME to hide: the account's (`os.userInfo()`) and `$HOME` when it differs. None at all
   * is a `FactorySandboxUnavailableError`: hiding nothing is not a sandbox.
   */
  async #homes(): Promise<string[]> {
    let account: string | undefined;
    try {
      account = userInfo().homedir;
    } catch {
      account = undefined;
    }
    const homes = [
      ...new Set(
        (
          await Promise.all(
            [account, this.deps.source["HOME"]].map((path) => this.#realOrUndefined(path)),
          )
        ).filter((path): path is string => path !== undefined && path !== sep),
      ),
    ];
    if (homes.length === 0) throw this.#unavailable("no home directory to hide could be resolved");
    return homes;
  }

  async #executableOf(launch: CliLaunch): Promise<string | undefined> {
    const found = launch.command.includes(sep)
      ? launch.command
      : await findExecutable(launch.command, launch.env["PATH"]);
    return this.#realOrUndefined(found);
  }

  async #realOrUndefined(path: string | undefined): Promise<string | undefined> {
    if (path === undefined || path === "") return undefined;
    return realpath(path).catch(() => undefined);
  }

  async #bwrap(): Promise<string> {
    const found = await findExecutable("bwrap", this.deps.source["PATH"]);
    if (found === undefined) throw this.#unavailable("no bwrap on PATH");
    return found;
  }

  /**
   * On macOS a process started by `posix_spawn` in a new session or group, whose parent exits
   * within one poll, escapes the tracker: the profile must accept that risk in so many words.
   */
  #refuseUnacceptedSpawnRisk(): void {
    if (this.deps.acceptUntrackedSpawnRisk === true) return;
    throw this.#unavailable(
      "on macOS a process the run starts with posix_spawn in a new session or process group, whose parent exits within 50 ms, is not followed and may outlive the run; set osSandbox: { acceptUntrackedSpawnRisk: true } to accept that, or use isolation: container",
    );
  }

  #unavailable(reason: string): FactorySandboxUnavailableError {
    return new FactorySandboxUnavailableError(IsolationMode.OsSandbox, reason);
  }
}
