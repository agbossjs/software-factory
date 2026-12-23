import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import {
  ContainerEgress,
  ContainerRuntime,
  IsolationMode,
  type ContainerSettings,
} from "../../../config/factory-config.js";
import {
  ContainmentError,
  FactorySandboxUnavailableError,
} from "../../../errors/factory-errors.js";
import type { CliLaunch } from "../cli-launch.js";
import {
  proxyRunArgs,
  sessionNamesOf,
  workerRunArgs,
  type SessionNames,
} from "./container-args.js";
import { findExecutable } from "./find-executable.js";
import type { SandboxBackend, SandboxedLaunch, SandboxScope } from "./sandbox-backend.js";
import type { RunSandboxCommand } from "./sandbox-command.js";
import { VENDOR_ACCESS } from "./vendor-access.js";

/** The egress proxy's script, mounted into the proxy container (Node runs it, types stripped). */
const PROXY_SCRIPT = fileURLToPath(new URL("./egress-proxy.ts", import.meta.url));

/** Variables the runtime client itself needs to find its engine and its config. */
const CLIENT_VARIABLES = [
  "HOME",
  "USER",
  "LANG",
  "TMPDIR",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "XDG_RUNTIME_DIR",
] as const;

/**
 * The internal network of a proxied session gives the host no address on its bridge
 * (`gateway_mode=isolated`): without it the session container could reach every service listening
 * on the host through the bridge's gateway, around the proxy. Docker has the mode from 28.0.
 */
const ISOLATED_GATEWAY = [
  "--opt",
  "com.docker.network.bridge.gateway_mode_ipv4=isolated",
  "--opt",
  "com.docker.network.bridge.gateway_mode_ipv6=isolated",
] as const;
const ISOLATED_GATEWAY_SINCE: readonly [number, number] = [28, 0];

const COMMAND_MS = 60_000;
const PROXY_READY_MS = 30_000;
const POLL_MS = 250;

export interface OciContainerDeps {
  readonly run: RunSandboxCommand;
  readonly clock: Clock;
  /** The factory's own environment: `PATH` to find the runtime, the credentials to pass on. */
  readonly source: NodeJS.ProcessEnv;
  /** The run's id; default a random one. */
  readonly newId?: () => string;
}

/** Whether `version` (`28.1.1`, `28.0.0-rc.1`) is at least `[major, minor]`. */
export function versionAtLeast(
  version: string,
  [major, minor]: readonly [number, number],
): boolean {
  const match = /^(\d+)\.(\d+)/u.exec(version.trim());
  if (match?.[1] === undefined || match[2] === undefined) return false;
  const [have, haveMinor] = [Number(match[1]), Number(match[2])];
  return have > major || (have === major && haveMinor >= minor);
}

/**
 * `IsolationMode.Container`: the run happens in a `docker` / `podman` container that mounts only
 * the worktree (its `.git` file read-only), with no capability, no new privilege, a read-only root,
 * a bounded process count and an empty tmpfs `HOME`. A vendor session reaches its model API through
 * an allowlisting proxy in a container of its own (the session container's network is internal,
 * with no address of the host on it: there is no route around the proxy), or nothing
 * (`egress: none`); a run of the target's own code (`agboss check`, `npm test`) gets no network and
 * no credential. The containers and the network are removed when the run ends, however it ends,
 * and their absence is confirmed: anything left is a `ContainmentError`.
 */
export class OciContainerSandbox implements SandboxBackend {
  readonly mode = IsolationMode.Container;

  constructor(
    private readonly settings: ContainerSettings,
    private readonly deps: OciContainerDeps,
  ) {}

  async ensureAvailable(): Promise<void> {
    const runtime = await this.#runtime();
    if (this.#proxied() && basename(runtime) !== (ContainerRuntime.Docker as string)) {
      // no gateway isolation we can rely on: an internal network would still reach the host
      throw this.#unavailable(
        `egress: proxy needs docker >= ${ISOLATED_GATEWAY_SINCE.join(".")} (an internal network with an isolated gateway); ${basename(runtime)} is not supported for it — use docker, or egress: none`,
      );
    }
    const env = this.#clientEnv([]);
    const server = await this.deps.run(
      runtime,
      ["version", "--format", "{{.Server.Version}}"],
      env,
      COMMAND_MS,
    );
    if (server.exitCode !== 0 || server.timedOut) {
      throw this.#unavailable(
        `${runtime} cannot reach its engine: ${server.stderr.trim().slice(0, 300)}`,
      );
    }
    if (this.#proxied() && !versionAtLeast(server.stdout, ISOLATED_GATEWAY_SINCE)) {
      throw this.#unavailable(
        `egress: proxy needs docker >= ${ISOLATED_GATEWAY_SINCE.join(".")} for an isolated network gateway; the engine is ${server.stdout.trim()}`,
      );
    }
    const images = [this.settings.image, ...(this.#proxied() ? [this.settings.proxyImage] : [])];
    for (const image of images) {
      const inspected = await this.deps.run(
        runtime,
        ["image", "inspect", "--format", "{{.Id}}", image],
        env,
        COMMAND_MS,
      );
      if (inspected.exitCode !== 0 || inspected.timedOut) {
        // never pulled on the fly: what runs the session is an image somebody chose and fetched
        throw this.#unavailable(`the image "${image}" is not present (pull or build it first)`);
      }
    }
  }

  async prepare(launch: CliLaunch, scope: SandboxScope): Promise<SandboxedLaunch> {
    const runtime = await this.#runtime();
    // a bind mount of a missing path makes the runtime create it, inside the worktree: refuse instead
    if ((await lstat(join(scope.worktreePath, ".git")).catch(() => undefined)) === undefined) {
      throw this.#unavailable(`the worktree ${scope.worktreePath} has no .git to mount read-only`);
    }
    const access = scope.vendor === undefined ? undefined : VENDOR_ACCESS[scope.vendor];
    const credentials = access?.credentialVariables ?? [];
    const names = sessionNamesOf((this.deps.newId ?? randomUUID)());
    const env = this.#clientEnv(credentials);
    const proxied = access !== undefined && this.#proxied();
    const teardown = once(() => this.#teardown(runtime, names, env, proxied));
    let proxyAddress: string | undefined;
    if (proxied) {
      try {
        proxyAddress = await this.#startProxy(runtime, names, env, [
          ...access.hosts,
          ...this.settings.allowHosts,
        ]);
      } catch (error) {
        await teardown();
        throw error;
      }
    }
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const args = workerRunArgs({
      names,
      image: this.settings.image,
      imageCommand: scope.imageCommand,
      args: launch.args,
      worktreePath: scope.worktreePath,
      cwd: launch.cwd,
      proxyAddress,
      passedVariables: credentials,
      user: uid === undefined || gid === undefined ? undefined : { uid, gid },
    });
    return {
      launch: { command: runtime, args, stdin: launch.stdin, cwd: launch.cwd, env },
      teardown,
    };
  }

  #proxied(): boolean {
    return this.settings.egress === ContainerEgress.Proxy;
  }

  async #runtime(): Promise<string> {
    const wanted =
      this.settings.runtime === undefined
        ? Object.values(ContainerRuntime)
        : [this.settings.runtime];
    for (const name of wanted) {
      const found = await findExecutable(name, this.deps.source["PATH"]);
      if (found !== undefined) return found;
    }
    throw this.#unavailable(`no ${wanted.join(" or ")} on PATH`);
  }

  /** The runtime client's environment: what it needs to reach its engine, plus the credentials passed by name. */
  #clientEnv(credentials: readonly string[]): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of [...CLIENT_VARIABLES, ...credentials]) {
      const value = this.deps.source[key];
      if (value !== undefined) env[key] = value;
    }
    env["PATH"] = (this.deps.source["PATH"] ?? "")
      .split(":")
      .filter((entry) => entry.startsWith("/"))
      .join(":");
    return env;
  }

  /** Creates the internal network and the proxy, waits until it listens: its address there. */
  async #startProxy(
    runtime: string,
    names: SessionNames,
    env: Readonly<Record<string, string>>,
    allowHosts: readonly string[],
  ): Promise<string> {
    await this.#must(
      runtime,
      ["network", "create", "--internal", ...ISOLATED_GATEWAY, names.network],
      env,
      "cannot create the internal network with an isolated gateway",
    );
    await this.#must(
      runtime,
      proxyRunArgs({
        names,
        image: this.settings.proxyImage,
        scriptPath: PROXY_SCRIPT,
        allowHosts,
        allowPrivate: this.settings.allowPrivateAddresses,
      }),
      env,
      "cannot start the egress proxy",
    );
    await this.#must(
      runtime,
      ["network", "connect", names.network, names.proxy],
      env,
      "cannot attach the egress proxy",
    );
    const deadline = this.deps.clock.monotonicNow() + PROXY_READY_MS;
    for (;;) {
      const logs = await this.deps.run(runtime, ["logs", names.proxy], env, COMMAND_MS);
      if (logs.exitCode === 0 && logs.stdout.includes('"ready":true')) break;
      if (this.deps.clock.monotonicNow() >= deadline) {
        throw this.#unavailable(
          `the egress proxy did not start: ${(logs.stderr + logs.stdout).trim().slice(-300)}`,
        );
      }
      await this.deps.clock.sleep(ms(POLL_MS));
    }
    const inspected = await this.#must(
      runtime,
      [
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${names.network}").IPAddress}}`,
        names.proxy,
      ],
      env,
      "cannot find the egress proxy's address",
    );
    const address = inspected.trim();
    if (!/^[0-9a-f:.]+$/u.test(address)) {
      throw this.#unavailable(`the egress proxy has no address on ${names.network}: "${address}"`);
    }
    return address;
  }

  async #must(
    runtime: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    what: string,
  ): Promise<string> {
    const result = await this.deps.run(runtime, args, env, COMMAND_MS);
    if (result.exitCode !== 0 || result.timedOut) {
      throw this.#unavailable(`${what}: ${result.stderr.trim().slice(0, 300)}`);
    }
    return result.stdout;
  }

  /**
   * Removes the run's containers (and network), then lists them: the listing, not the removal's
   * exit code, says whether they are gone. Anything still listed, or a listing that fails, fails
   * the run closed.
   */
  async #teardown(
    runtime: string,
    names: SessionNames,
    env: Readonly<Record<string, string>>,
    proxied: boolean,
  ): Promise<void> {
    const containers = proxied ? [names.worker, names.proxy] : [names.worker];
    const problems: string[] = [];
    for (const name of containers)
      await this.deps.run(runtime, ["rm", "--force", name], env, COMMAND_MS);
    if (proxied) await this.deps.run(runtime, ["network", "rm", names.network], env, COMMAND_MS);
    const listings: [string[], readonly string[]][] = [
      [["ps", "--all", "--no-trunc", "--format", "{{.Names}}"], containers],
      ...(proxied
        ? [
            [["network", "ls", "--no-trunc", "--format", "{{.Name}}"], [names.network]] as [
              string[],
              readonly string[],
            ],
          ]
        : []),
    ];
    for (const [args, wanted] of listings) {
      const listed = await this.deps.run(runtime, args, env, COMMAND_MS);
      if (listed.exitCode !== 0 || listed.timedOut) {
        problems.push(
          `cannot list (${args.slice(0, 2).join(" ")}): ${listed.stderr.trim().slice(0, 200)}`,
        );
        continue;
      }
      const present = new Set(listed.stdout.split("\n").map((line) => line.trim()));
      problems.push(
        ...wanted.filter((name) => present.has(name)).map((name) => `${name} is still there`),
      );
    }
    if (problems.length > 0) {
      throw new ContainmentError(
        `the run's containers could not be removed (${problems.join("; ")})`,
      );
    }
  }

  #unavailable(reason: string): FactorySandboxUnavailableError {
    return new FactorySandboxUnavailableError(IsolationMode.Container, reason);
  }
}

/** `fn` run at most once; later calls share the first call's promise. */
function once(fn: () => Promise<void>): () => Promise<void> {
  let started: Promise<void> | undefined;
  return () => (started ??= fn());
}
