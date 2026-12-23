/** The proxy's port inside its container. */
export const PROXY_PORT = 3128;

/** The label every container and network of the cage carries: the sweep at start finds them by it. */
export const OWNER_LABEL = "dev.agboss.software-factory.owner";

/** The flags every container of the cage runs with: nothing writable but what is mounted, no privilege. */
const HARDENING = [
  "--init",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  // what runs is the image that was checked, never one fetched on the way
  "--pull=never",
] as const;

/** Names of the container objects of one run: unique per run, all under one prefix. */
export interface SessionNames {
  readonly worker: string;
  readonly proxy: string;
  readonly network: string;
}

export const sessionNamesOf = (id: string): SessionNames => ({
  worker: `sf-${id}-cli`,
  proxy: `sf-${id}-proxy`,
  network: `sf-${id}-net`,
});

/** `--mount` of a bind (no `:`-split short syntax: a path may hold `:` or `,`). */
const bind = (path: string, readonly: boolean): string => {
  if (/[,"\n]/u.test(path)) throw new Error(`a path the cage cannot mount: ${path}`);
  return `--mount=type=bind,src=${path},dst=${path}${readonly ? ",readonly" : ""}`;
};

/** A vendor session's way to its model: the proxy's address and what the CLI is told. */
export interface WorkerModelAccess {
  /** The proxy's address on the session's internal network. */
  readonly proxyAddress: string;
  /** `ANTHROPIC_BASE_URL` (the value gets `http://<proxy>:<port>` + this path). */
  readonly baseUrlVariable: string;
  readonly baseUrlPath: string;
  /** The variable that carries the run's token: passed by name (its value is in the client's env). */
  readonly tokenVariable: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface WorkerArgs {
  readonly names: SessionNames;
  readonly owner: string;
  /** The image's id, as checked. */
  readonly image: string;
  /** The command line inside the image, by name (`claude`, `npx --no-install agboss`), then its arguments. */
  readonly imageCommand: readonly string[];
  readonly args: readonly string[];
  /** The worktree's real path: mounted read-write at its own path, so every reported path is a host path. */
  readonly worktreePath: string;
  /** Its `.git` (checked: a plain file or directory where it stands), mounted read-only over it. */
  readonly dotGit: string;
  /** The working directory inside the container (the target's directory in the worktree). */
  readonly cwd: string;
  /** `undefined`: no network at all (the target's code, `egress: none`). */
  readonly model: WorkerModelAccess | undefined;
  readonly user: { readonly uid: number; readonly gid: number } | undefined;
}

/**
 * `run …` of the session container: the worktree is its only writable mount and its `.git` is
 * mounted read-only over it (the gitdir it points at stays outside). `HOME` is an empty tmpfs (no
 * `~/.ssh`, `~/.aws`, no saved logins). A vendor session sits on its internal network with no DNS
 * and knows only the model proxy's address and a run token: no credential enters the container.
 */
export function workerRunArgs(spec: WorkerArgs): string[] {
  const { model } = spec;
  const network =
    model === undefined
      ? ["--network=none"]
      : [`--network=${spec.names.network}`, "--dns=127.0.0.1"];
  const modelEnv =
    model === undefined
      ? []
      : [
          `--env=${model.baseUrlVariable}=http://${model.proxyAddress}:${String(PROXY_PORT)}${model.baseUrlPath}`,
          `--env=${model.tokenVariable}`,
          ...Object.entries(model.env).map(([name, value]) => `--env=${name}=${value}`),
        ];
  return [
    "run",
    "--rm",
    "--interactive",
    `--name=${spec.names.worker}`,
    `--label=${OWNER_LABEL}=${spec.owner}`,
    ...HARDENING,
    "--pids-limit=256",
    "--memory=4g",
    "--cpus=2",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=512m",
    ...(spec.user === undefined
      ? []
      : [`--user=${String(spec.user.uid)}:${String(spec.user.gid)}`]),
    ...network,
    bind(spec.worktreePath, false),
    bind(spec.dotGit, true),
    `--workdir=${spec.cwd}`,
    "--env=HOME=/tmp/home",
    "--env=CI=1",
    ...modelEnv,
    "--",
    spec.image,
    ...spec.imageCommand,
    ...spec.args,
  ];
}

export interface ProxyArgs {
  readonly names: SessionNames;
  readonly owner: string;
  /** The proxy image's id, as checked. */
  readonly image: string;
  /** The proxy script on the host, mounted read-only. */
  readonly scriptPath: string;
  readonly upstream: string;
  readonly routes: readonly string[];
  readonly auth: string;
}

/**
 * `run …` of the model proxy, on the runtime's default network (its way out). The run
 * token and the real credential are passed by name (`MODEL_PROXY_RUN_TOKEN`,
 * `MODEL_PROXY_CREDENTIAL`): their values are in the client's environment, never on a command line.
 */
export function proxyRunArgs(spec: ProxyArgs): string[] {
  return [
    "run",
    // attached, its stdin held by the factory: it exits (and --rm removes it) when the factory is gone
    "--interactive",
    "--rm",
    `--name=${spec.names.proxy}`,
    `--label=${OWNER_LABEL}=${spec.owner}`,
    ...HARDENING,
    "--pids-limit=64",
    "--memory=256m",
    "--cpus=0.5",
    "--user=65534:65534",
    `--mount=type=bind,src=${spec.scriptPath},dst=/model-proxy.ts,readonly`,
    `--env=MODEL_PROXY_UPSTREAM=${spec.upstream}`,
    `--env=MODEL_PROXY_ROUTES=${spec.routes.join(",")}`,
    `--env=MODEL_PROXY_AUTH=${spec.auth}`,
    `--env=MODEL_PROXY_PORT=${String(PROXY_PORT)}`,
    "--env=MODEL_PROXY_EXIT_ON_STDIN_END=1",
    "--env=MODEL_PROXY_RUN_TOKEN",
    "--env=MODEL_PROXY_CREDENTIAL",
    "--",
    spec.image,
    "node",
    "/model-proxy.ts",
  ];
}
