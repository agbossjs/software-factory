import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import {
  ContainerEgress,
  ContainerRuntime,
  IsolationMode,
  type ContainerSettings,
  DEFAULT_PROXY_MEMORY,
} from "../../../config/factory-config.js";
import {
  ContainmentError,
  FactorySandboxUnavailableError,
} from "../../../errors/factory-errors.js";
import type { CliLaunch } from "../cli-launch.js";
import {
  OWNER_LABEL,
  proxyRunArgs,
  sessionNamesOf,
  workerRunArgs,
  type SessionNames,
} from "./container-args.js";
import { findExecutable } from "./find-executable.js";
import type { SandboxBackend, SandboxedLaunch, SandboxScope } from "./sandbox-backend.js";
import {
  hostSandboxProcess,
  type RunSandboxCommand,
  type SandboxProcess,
  type StartSandboxProcess,
} from "./sandbox-command.js";
import { exactModelOf } from "./model-request-policy.js";
import { credentialOf, VENDOR_FRONTING, type VendorFronting } from "./vendor-access.js";
import { checkedWorktree } from "./worktree-root.js";

/** The model proxy's scripts, mounted into the proxy container (Node runs them, types stripped). */
const PROXY_SCRIPTS = ["./model-proxy.ts", "./model-request-policy.ts"].map((file) =>
  fileURLToPath(new URL(file, import.meta.url)),
);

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
 * The internal network of a vendor session gives the host no address on its bridge
 * (`gateway_mode=isolated`): without it the session container could reach every service listening
 * on the host through the bridge's gateway. Docker has the mode from 28.0.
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

export interface OciContainerDeps {
  readonly run: RunSandboxCommand;
  readonly clock: Clock;
  /** The factory's own environment: `PATH` to find the runtime, the credential the proxy holds. */
  readonly source: NodeJS.ProcessEnv;
  /** Starts the model proxy's container client; default the real one. */
  readonly start?: StartSandboxProcess;
  /** The run's id; default a random one. */
  readonly newId?: () => string;
  /** The run's token; default 32 random bytes. */
  readonly newToken?: () => string;
  /** Whether names differ by letter case in a directory; default a probe on disk. */
  readonly caseSensitive?: (dir: string) => Promise<boolean>;
  /** This factory process, as the label of what it starts: `<host>:<pid>:<start time>`. */
  readonly owner?: string;
}

/** Whether names that differ only by letter case are different files in `dir` (a probe). */
export async function caseSensitiveAt(dir: string): Promise<boolean> {
  const probe = await mkdtemp(join(dir, ".sf-case-"));
  try {
    await writeFile(join(probe, "CASE"), "");
    return (await lstat(join(probe, "case")).catch(() => undefined)) === undefined;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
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

/** A process's start time as `ps` prints it (`Mon_Dec_23_16-27-47_2026`), or `undefined` when it is gone. */
async function startOf(run: RunSandboxCommand, pid: number): Promise<string | undefined> {
  const listed = await run(
    "/bin/ps",
    ["-o", "lstart=", "-p", String(pid)],
    { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    COMMAND_MS,
  );
  // no ":" in it: the owner label is ":"-separated
  const started = listed.stdout.trim().split(/\s+/u).join("_").replaceAll(":", "-");
  return listed.exitCode === 0 && started !== "" ? started : undefined;
}

/**
 * `<host>:<pid>:<start time>` of this factory process: what its containers are labelled with. The
 * start time tells this process from a later one that got the same pid.
 */
export async function factoryOwner(run: RunSandboxCommand): Promise<string> {
  const started = await startOf(run, process.pid);
  // without it a later sweep could not tell this factory from one that is gone: no container
  if (started === undefined) {
    throw new FactorySandboxUnavailableError(
      IsolationMode.Container,
      "this factory's own start time cannot be read (ps): its containers could not be told from a dead factory's",
    );
  }
  return `${hostname()}:${String(process.pid)}:${started}`;
}

/**
 * Whether the factory of an owner label is alive on this host (`undefined`: not this host's). A
 * pid now held by a process that started at another time is a factory that is gone.
 */
async function ownerAlive(run: RunSandboxCommand, owner: string): Promise<boolean | undefined> {
  const parts = owner.split(":");
  const started = parts.pop() ?? "";
  const pid = Number(parts.pop());
  if (parts.join(":") !== hostname()) return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  // a label from before start times were required: never swept on a guess
  if (started === "unknown") return undefined;
  const now = await startOf(run, pid);
  return now !== undefined && now === started;
}

/**
 * `IsolationMode.Container`: the run happens in a `docker` / `podman` container that mounts only
 * the worktree (its `.git` read-only), with no capability, no new privilege, a read-only root,
 * bounded processes, memory and CPU, and an empty tmpfs `HOME`, from an image checked by id and
 * never pulled. A vendor session never holds its credential: it reaches its model API through a
 * model proxy in a container of its own that injects the credential and serves the model endpoints
 * only; the session container's network is internal, with no address of the host on it. A run of
 * the target's own code (`agboss check`, `npm test`) gets no network. Containers and networks
 * carry this factory's label: those of a factory that is gone are removed before a run; a run's
 * own are removed when it ends, and their absence confirmed — anything left is a
 * `ContainmentError`.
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
    const env = this.#clientEnv({});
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
    for (const image of [
      this.settings.image,
      ...(this.#proxied() ? [this.settings.proxyImage] : []),
    ]) {
      await this.#imageId(runtime, env, image);
    }
    await this.#sweepStale(runtime, env);
  }

  async prepare(launch: CliLaunch, scope: SandboxScope): Promise<SandboxedLaunch> {
    const runtime = await this.#runtime();
    // the worktree the execution names, checked: a .git link would make the mount follow it
    const { root, dotGit } = await checkedWorktree(this.mode, scope.worktreePath);
    // on a file system that folds case, ".GIT" is another name for the read-only ".git" bind:
    // the container could rewrite the pointer through the read-write worktree mount
    if (!(await (this.deps.caseSensitive ?? caseSensitiveAt)(dirname(root)))) {
      throw this.#unavailable(
        `the worktree ${root} is on a file system that does not tell letter case apart (.GIT is .git there): put the worktree root on a case-sensitive volume, or use isolation: os-sandbox`,
      );
    }
    const inside = relative(scope.worktreePath, launch.cwd);
    if (inside.startsWith("..")) throw this.#unavailable(`${launch.cwd} is outside the worktree`);
    const cwd = join(root, inside);
    const fronting = this.#frontingOf(scope);
    const names = sessionNamesOf((this.deps.newId ?? randomUUID)());
    const owner = this.deps.owner ?? (await factoryOwner(this.deps.run));
    const token = (this.deps.newToken ?? (() => randomBytes(32).toString("hex")))();
    const workerEnv = this.#clientEnv(
      fronting === undefined ? {} : { [fronting.vendor.tokenVariable]: token },
    );
    // everything that can fail without the proxy is settled before the proxy (and the credential
    // it holds) starts: the worker's image, the mounts
    const image = await this.#imageId(runtime, workerEnv, this.settings.image);
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const argsWith = (proxyAddress: string | undefined): string[] =>
      workerRunArgs({
        names,
        owner,
        image,
        imageCommand: scope.imageCommand,
        args: launch.args,
        worktreePath: root,
        dotGit,
        cwd,
        model:
          fronting === undefined || proxyAddress === undefined
            ? undefined
            : {
                proxyAddress,
                baseUrlVariable: fronting.vendor.baseUrlVariable,
                baseUrlPath: fronting.vendor.baseUrlPath,
                tokenVariable: fronting.vendor.tokenVariable,
                env: fronting.vendor.env,
              },
        user: uid === undefined || gid === undefined ? undefined : { uid, gid },
      });
    // the mounts are checked here (a path --mount cannot carry throws), still without a proxy
    argsWith(fronting === undefined ? undefined : "0.0.0.0");
    let proxy: SandboxProcess | undefined;
    const teardown = once(() => {
      proxy?.stop();
      return this.#teardown(runtime, names, workerEnv, fronting !== undefined);
    });
    try {
      let proxyAddress: string | undefined;
      if (fronting !== undefined) {
        proxyAddress = await this.#startProxy(
          runtime,
          names,
          owner,
          token,
          fronting,
          scope.model,
          (started) => {
            proxy = started;
          },
        );
      }
      return {
        launch: {
          command: runtime,
          args: argsWith(proxyAddress),
          stdin: launch.stdin,
          cwd: launch.cwd,
          env: workerEnv,
        },
        teardown,
      };
    } catch (error) {
      // a proxy that started (and holds the credential) never outlives a run that did not
      await teardown();
      throw error;
    }
  }

  /**
   * How a vendor session reaches its model: `undefined` for a run of the target's code or with
   * `egress: none`. A vendor that cannot be fronted, or whose credential the factory does not
   * hold, refuses the run.
   */
  #frontingOf(
    scope: SandboxScope,
  ):
    | { readonly vendor: VendorFronting; readonly credential: string; readonly auth: string }
    | undefined {
    if (scope.vendor === undefined || !this.#proxied()) return undefined;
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

  /** The runtime client's environment: what it needs to reach its engine, plus `extra`. */
  #clientEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of CLIENT_VARIABLES) {
      const value = this.deps.source[key];
      if (value !== undefined) env[key] = value;
    }
    env["PATH"] = (this.deps.source["PATH"] ?? "")
      .split(":")
      .filter((entry) => entry.startsWith("/"))
      .join(":");
    return { ...env, ...extra };
  }

  /** The id of a present image (never pulled): what runs is the image that was checked. */
  async #imageId(
    runtime: string,
    env: Readonly<Record<string, string>>,
    image: string,
  ): Promise<string> {
    const inspected = await this.deps.run(
      runtime,
      ["image", "inspect", "--format", "{{.Id}}", image],
      env,
      COMMAND_MS,
    );
    const id = inspected.stdout.trim();
    if (inspected.exitCode !== 0 || inspected.timedOut || !/^sha256:[0-9a-f]{64}$/u.test(id)) {
      throw this.#unavailable(`the image "${image}" is not present (pull or build it first)`);
    }
    return id;
  }

  /** Creates the internal network and starts the model proxy: its handle and address there. */
  async #startProxy(
    runtime: string,
    names: SessionNames,
    owner: string,
    token: string,
    fronting: {
      readonly vendor: VendorFronting;
      readonly credential: string;
      readonly auth: string;
    },
    model: string | undefined,
    onStarted: (proxy: SandboxProcess) => void,
  ): Promise<string> {
    const env = this.#clientEnv({});
    const proxyImage = await this.#imageId(runtime, env, this.settings.proxyImage);
    await this.#must(
      runtime,
      [
        "network",
        "create",
        "--internal",
        `--label=${OWNER_LABEL}=${owner}`,
        ...ISOLATED_GATEWAY,
        names.network,
      ],
      env,
      "cannot create the internal network with an isolated gateway",
    );
    const proxy = (this.deps.start ?? hostSandboxProcess)(
      runtime,
      proxyRunArgs({
        names,
        owner,
        image: proxyImage,
        scriptPaths: PROXY_SCRIPTS,
        flavor: fronting.vendor.flavor,
        model: exactModelOf(fronting.vendor.flavor, model),
        upstream: fronting.vendor.upstream,
        routes: fronting.vendor.routes,
        auth: fronting.auth,
        memory: this.settings.proxyMemory ?? DEFAULT_PROXY_MEMORY,
      }),
      // the token and the credential, by name: in the client's environment, on no command line
      this.#clientEnv({
        MODEL_PROXY_RUN_TOKEN: token,
        MODEL_PROXY_CREDENTIAL: fronting.credential,
      }),
    );
    onStarted(proxy);
    try {
      const ready = await withDeadline(proxy.firstLine, this.deps.clock, PROXY_READY_MS);
      if (!ready.includes('"ready":true')) {
        throw this.#unavailable(`the model proxy did not start: ${ready.slice(0, 300)}`);
      }
    } catch (error) {
      if (error instanceof FactorySandboxUnavailableError) throw error;
      throw this.#unavailable(
        `the model proxy did not start: ${error instanceof Error ? error.message : "?"}`,
      );
    }
    await this.#must(
      runtime,
      ["network", "connect", names.network, names.proxy],
      env,
      "cannot attach the model proxy",
    );
    const inspected = await this.#must(
      runtime,
      [
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${names.network}").IPAddress}}`,
        names.proxy,
      ],
      env,
      "cannot find the model proxy's address",
    );
    const address = inspected.trim();
    if (!/^[0-9a-f:.]+$/u.test(address)) {
      throw this.#unavailable(`the model proxy has no address on ${names.network}: "${address}"`);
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
   * Removes the containers and networks of factories on this host that are gone (a crash, a
   * kill): a run left running is never left running. One that cannot be removed refuses the run.
   */
  async #sweepStale(runtime: string, env: Readonly<Record<string, string>>): Promise<void> {
    const listings: readonly [readonly string[], readonly string[]][] = [
      [
        [
          "ps",
          "--all",
          "--filter",
          `label=${OWNER_LABEL}`,
          "--format",
          `{{.Names}}\t{{.Label "${OWNER_LABEL}"}}`,
        ],
        ["rm", "--force"],
      ],
      [
        [
          "network",
          "ls",
          "--filter",
          `label=${OWNER_LABEL}`,
          "--format",
          `{{.Name}}\t{{.Label "${OWNER_LABEL}"}}`,
        ],
        ["network", "rm"],
      ],
    ];
    for (const [list, remove] of listings) {
      const listed = await this.deps.run(runtime, list, env, COMMAND_MS);
      if (listed.exitCode !== 0 || listed.timedOut) {
        throw new ContainmentError(
          `cannot list the cage's leftovers: ${listed.stderr.trim().slice(0, 200)}`,
        );
      }
      for (const line of listed.stdout.split("\n")) {
        const [name = "", owner = ""] = line.trim().split("\t");
        if (name === "" || (await ownerAlive(this.deps.run, owner)) !== false) continue;
        const removed = await this.deps.run(runtime, [...remove, name], env, COMMAND_MS);
        if (removed.exitCode !== 0 && !/no such|not found/iu.test(removed.stderr)) {
          throw new ContainmentError(`cannot remove ${name}, left by a factory that is gone`);
        }
      }
    }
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
    for (const name of containers) {
      await this.deps.run(runtime, ["rm", "--force", name], env, COMMAND_MS);
    }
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

/** `promise`, or a rejection after `ms` on the application's clock. */
async function withDeadline<T>(promise: Promise<T>, clock: Clock, timeoutMs: number): Promise<T> {
  const stop = new AbortController();
  const timeout = clock.sleep(ms(timeoutMs), stop.signal).then(() => {
    throw new Error(`no answer in ${String(timeoutMs)} ms`);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    stop.abort();
    timeout.catch(() => undefined);
  }
}

/** `fn` run at most once; later calls share the first call's promise. */
function once(fn: () => Promise<void>): () => Promise<void> {
  let started: Promise<void> | undefined;
  return () => (started ??= fn());
}
