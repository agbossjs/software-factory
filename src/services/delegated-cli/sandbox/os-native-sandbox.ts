import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, sep } from "node:path";
import type { Clock } from "@agboss/core";
import { IsolationMode } from "../../../config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../errors/factory-errors.js";
import type { CliLaunch } from "../cli-launch.js";
import { bwrapArgs, SANDBOX_HOME } from "./bwrap-args.js";
import { findExecutable } from "./find-executable.js";
import { ProcessTracker } from "./process-tracker.js";
import type { SandboxBackend, SandboxedLaunch, SandboxScope } from "./sandbox-backend.js";
import type { RunSandboxCommand } from "./sandbox-command.js";
import { seatbeltProfile } from "./seatbelt-profile.js";
import { denyUnixSocketsFilter, seccompSupported } from "./seccomp-filter.js";
import { VENDOR_ACCESS } from "./vendor-access.js";

/** macOS ships it here; a `sandbox-exec` found anywhere else is not trusted. */
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROBE_MS = 30_000;

/** Variables that point a CLI at its saved login inside HOME: the sandbox hides HOME, they go too. */
const HOME_POINTERS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGY_CONFIG_DIR"] as const;

export interface OsNativeDeps {
  readonly run: RunSandboxCommand;
  readonly clock: Clock;
  readonly source: NodeJS.ProcessEnv;
  /** `process.platform`; a test passes another. */
  readonly platform?: NodeJS.Platform;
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
 * writable place besides the run's scratch dir, its `.git` is read-only, and a run of the target's
 * code has no network. The network of a vendor session is not filtered (only `Container` limits
 * egress). A missing or refusing sandbox program is a `FactorySandboxUnavailableError`.
 */
export class OsNativeSandbox implements SandboxBackend {
  readonly mode = IsolationMode.OsSandbox;

  constructor(private readonly deps: OsNativeDeps) {}

  async ensureAvailable(): Promise<void> {
    await this.#homes();
    const platform = this.deps.platform ?? process.platform;
    if (platform === "darwin") {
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
        await writeFile(join(dir, "filter.bpf"), denyUnixSocketsFilter());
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
    const worktreePath = await realpath(scope.worktreePath);
    const homes = await this.#homes();
    const executable = await this.#executableOf(launch);
    const node = await this.#realOrUndefined(await findExecutable("node", launch.env["PATH"]));
    const network = scope.vendor !== undefined;
    const env = this.#envOf(launch, scope);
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
    if (platform === "linux") {
      const readOnly = installsIn([...homes, "/tmp", "/run"]);
      const bwrap = await this.#bwrap();
      // the seccomp program, outside the sandbox's view (its /tmp is a fresh tmpfs)
      const dir = await mkdtemp(join(await realpath(tmpdir()), "sf-bwrap-"));
      await writeFile(join(dir, "filter.bpf"), denyUnixSocketsFilter());
      const args = bwrapArgs({
        worktreePath,
        homePaths: homes,
        readOnlyPaths: readOnly,
        cwd: launch.cwd,
        network,
        command: launch.command,
        args: launch.args,
        seccompFd: 3,
      });
      return {
        launch: {
          ...launch,
          command: bwrap,
          args,
          env: { ...env, HOME: SANDBOX_HOME, TMPDIR: "/tmp" },
          inheritedFiles: [join(dir, "filter.bpf")],
        },
        // --unshare-pid and --die-with-parent: the whole tree is gone with bwrap
        teardown: () => rm(dir, { recursive: true, force: true }),
      };
    }
    if (platform !== "darwin") throw this.#unavailable(`no OS sandbox for ${platform}`);
    const userTmp = await realpath(tmpdir());
    const scratch = await mkdtemp(join(userTmp, "sf-sandbox-"));
    // every shared temp dir: /tmp, /var/tmp, and the per-user dir that holds T (temp) and C (caches)
    const sharedTmp = await Promise.all(
      ["/tmp", "/var/tmp"].map((path) => realpath(path).catch(() => path)),
    );
    const hidden = [...new Set([...homes, ...sharedTmp, dirname(userTmp), userTmp])];
    const tracker = new ProcessTracker(this.deps.run, this.deps.clock);
    const profile = seatbeltProfile({
      worktreePath,
      scratchPath: scratch,
      hiddenPaths: hidden,
      readOnlyPaths: installsIn(hidden),
      network,
    });
    return {
      launch: {
        ...launch,
        command: SANDBOX_EXEC,
        args: ["-p", profile, launch.command, ...launch.args],
        env: { ...env, HOME: scratch, TMPDIR: scratch },
        // every process the run starts is followed from its root, and killed at teardown
        onSpawn: (pid) => {
          tracker.attach(pid);
        },
      },
      teardown: async () => {
        await tracker.killAll();
        await rm(scratch, { recursive: true, force: true });
      },
    };
  }

  /** The environment inside: the launch's, without pointers into HOME; a vendor's credentials by value. */
  #envOf(launch: CliLaunch, scope: SandboxScope): Record<string, string> {
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(launch.env).filter(
        ([key]) => !(HOME_POINTERS as readonly string[]).includes(key),
      ),
    );
    if (scope.vendor !== undefined) {
      for (const key of VENDOR_ACCESS[scope.vendor].credentialVariables) {
        const value = this.deps.source[key];
        if (value !== undefined) env[key] = value;
      }
    }
    return env;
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

  #unavailable(reason: string): FactorySandboxUnavailableError {
    return new FactorySandboxUnavailableError(IsolationMode.OsSandbox, reason);
  }
}
