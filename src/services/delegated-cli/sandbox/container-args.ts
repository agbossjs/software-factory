import { join } from "node:path";

/** The proxy's port inside its container. */
export const PROXY_PORT = 3128;

/** The flags every container of the cage runs with: nothing writable but what is mounted, no privilege. */
const HARDENING = [
  "--init",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
] as const;

/** Names of the container objects of one session: unique per session, all under one prefix. */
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

export interface WorkerArgs {
  readonly names: SessionNames;
  readonly image: string;
  /** The command line inside the image, by name (`claude`, `npx --no-install agboss`), then its arguments. */
  readonly imageCommand: readonly string[];
  readonly args: readonly string[];
  /** The worktree: mounted read-write at its own path, so every path the session reports is a host path. */
  readonly worktreePath: string;
  /** The working directory inside the container (the target's directory in the worktree). */
  readonly cwd: string;
  /** `undefined`: no network at all; else the proxy's address on the session's internal network. */
  readonly proxyAddress: string | undefined;
  /** Variables passed by name (their values come from the runtime client's environment). */
  readonly passedVariables: readonly string[];
  readonly user: { readonly uid: number; readonly gid: number } | undefined;
}

/**
 * `run …` of the session container: the worktree is its only writable mount and its `.git` file is
 * mounted read-only over it (the gitdir it points at stays outside: git metadata cannot be touched
 * from inside). `HOME` is an empty tmpfs (no `~/.ssh`, `~/.aws`, no saved logins). With a proxy the
 * container sits on the session's internal network with no DNS: the proxy, by address, is the only
 * peer it can reach.
 */
export function workerRunArgs(spec: WorkerArgs): string[] {
  const network =
    spec.proxyAddress === undefined
      ? ["--network=none"]
      : [`--network=${spec.names.network}`, "--dns=127.0.0.1"];
  const proxyUrl =
    spec.proxyAddress === undefined
      ? undefined
      : `http://${spec.proxyAddress}:${String(PROXY_PORT)}`;
  const proxyEnv =
    proxyUrl === undefined
      ? []
      : ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].map(
          (name) => `--env=${name}=${proxyUrl}`,
        );
  return [
    "run",
    "--rm",
    "--interactive",
    `--name=${spec.names.worker}`,
    ...HARDENING,
    "--pids-limit=256",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=512m",
    ...(spec.user === undefined
      ? []
      : [`--user=${String(spec.user.uid)}:${String(spec.user.gid)}`]),
    ...network,
    `--volume=${spec.worktreePath}:${spec.worktreePath}:rw`,
    `--volume=${join(spec.worktreePath, ".git")}:${join(spec.worktreePath, ".git")}:ro`,
    `--workdir=${spec.cwd}`,
    "--env=HOME=/tmp/home",
    "--env=CI=1",
    "--env=NO_PROXY=",
    "--env=no_proxy=",
    ...proxyEnv,
    ...spec.passedVariables.map((name) => `--env=${name}`),
    "--",
    spec.image,
    ...spec.imageCommand,
    ...spec.args,
  ];
}

export interface ProxyArgs {
  readonly names: SessionNames;
  readonly image: string;
  /** The proxy script on the host, mounted read-only. */
  readonly scriptPath: string;
  readonly allowHosts: readonly string[];
  readonly allowPrivate: boolean;
}

/** `run …` of the egress proxy: detached, on the runtime's default network (its way out). */
export function proxyRunArgs(spec: ProxyArgs): string[] {
  return [
    "run",
    "--detach",
    "--rm",
    `--name=${spec.names.proxy}`,
    ...HARDENING,
    "--pids-limit=64",
    "--memory=256m",
    "--user=65534:65534",
    `--volume=${spec.scriptPath}:/egress-proxy.ts:ro`,
    `--env=EGRESS_ALLOW_HOSTS=${spec.allowHosts.join(",")}`,
    "--env=EGRESS_ALLOW_PORTS=443",
    `--env=EGRESS_LISTEN_PORT=${String(PROXY_PORT)}`,
    ...(spec.allowPrivate ? ["--env=EGRESS_ALLOW_PRIVATE=1"] : []),
    "--",
    spec.image,
    "node",
    "/egress-proxy.ts",
  ];
}
