/** How one node of the factory runs: the three autonomy modes of the epic. */
export enum NodeAutonomyMode {
  ControlledApi = "controlled-api",
  ControlledCli = "controlled-cli",
  DelegatedCli = "delegated-cli",
}

/** The vendor CLIs a `delegated-cli` node can run as a whole coding session. */
export enum DelegatedCliKind {
  Claude = "claude",
  Codex = "codex",
  Agy = "agy",
}

/**
 * Where a delegated session runs, and so what the cage can promise (README "What the cage
 * guarantees"). `Container` and `OsSandbox` contain the session while it runs; `HostPostCheck`
 * runs it on the host and only checks the worktree and git metadata afterwards — an explicit
 * opt-out for local development, never chosen by default and never fallen back to.
 */
export enum IsolationMode {
  /** An OCI container (`docker` / `podman`): only the worktree mounted, egress limited. The default. */
  Container = "container",
  /** The OS's own sandbox: `bwrap` on Linux, `sandbox-exec` on macOS. */
  OsSandbox = "os-sandbox",
  /** No sandbox: the session runs on the host, the post-run check is all there is. */
  HostPostCheck = "host-post-check",
}

/** How a session container reaches the network. */
export enum ContainerEgress {
  /**
   * Through the model proxy in a container of its own: the session container sits on an internal
   * network with no route out and knows only the proxy and a run token; the proxy holds the
   * vendor's credential and serves the model endpoints only. The default.
   */
  Proxy = "proxy",
  /** No network at all (`--network=none`): for tests and offline runs. */
  None = "none",
}

/** The OCI runtimes `IsolationMode.Container` can drive. */
export enum ContainerRuntime {
  Docker = "docker",
  Podman = "podman",
}

/** The settings of `IsolationMode.Container` (the profile's `container:` mapping). */
export interface ContainerSettings {
  /** The runtime; default the first of `docker`, `podman` found on `PATH`. */
  readonly runtime?: ContainerRuntime;
  /** The image the vendor CLI runs in: it must hold the CLI under its own name (`claude`, `codex`, `agy`). */
  readonly image: string;
  readonly egress: ContainerEgress;
  /** The image the model proxy runs on (a stock Node image, pinned by digest). */
  readonly proxyImage: string;
  /**
   * The proxy container's memory limit (`docker run --memory`), default DEFAULT_PROXY_MEMORY: above
   * the proxy's own byte budget for bodies in flight (64 MiB, each held a few times while it is
   * checked), so a session's requests cannot exhaust it.
   */
  readonly proxyMemory?: string;
}

/** The settings of `IsolationMode.OsSandbox` (the profile's `osSandbox:` mapping). */
export interface OsSandboxSettings {
  /**
   * macOS only: run under `sandbox-exec` although a process the run starts with `posix_spawn` in a
   * new session or process group, whose parent exits within one poll (50 ms), is neither followed
   * nor killed at teardown and may keep running. Without it `os-sandbox` refuses to start on
   * macOS. Linux (`bwrap`, its own PID namespace) does not need it.
   */
  readonly acceptUntrackedSpawnRisk: boolean;
}

/** The proxy container's memory limit when the profile names none. */
export const DEFAULT_PROXY_MEMORY = "512m";

/** The proxy's image when the profile names none. */
export const DEFAULT_PROXY_IMAGE =
  "node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f";

/**
 * Whether the vendor CLI can be held to a list of tools by its own flags, so that, run on the
 * host (`IsolationMode.HostPostCheck`), it has no shell and no network tool. `codex` always has its
 * shell (its `--sandbox` limits writes, not reads) and `agy` has no tools-off flag (agboss#1221):
 * on the host they are refused, they run only inside `Container` or `OsSandbox`.
 */
export const SUPPORTS_HOST_TOOL_RESTRICTION: Readonly<Record<DelegatedCliKind, boolean>> = {
  [DelegatedCliKind.Claude]: true,
  [DelegatedCliKind.Codex]: false,
  [DelegatedCliKind.Agy]: false,
};

/** How the factory spreads parallel work over one repository. */
export enum ConcurrencyStrategy {
  SerialPerRepo = "serial-per-repo",
  PathLockedWaves = "path-locked-waves",
  OptimisticRebase = "optimistic-rebase",
}

/** The task roles each configured on its own. */
export const FACTORY_ROLES = [
  "planner",
  "implementer",
  "testAuthor",
  "traceInvestigator",
  "acceptanceReviewer",
] as const;

export type FactoryRole = (typeof FACTORY_ROLES)[number];

/** One role's settings. `delegatedCli` is required exactly when `mode` is `delegated-cli`. */
export interface RoleConfig {
  readonly mode: NodeAutonomyMode;
  readonly model: string;
  readonly delegatedCli?: DelegatedCliKind;
  readonly maxUsd: number;
  readonly maxTokens: number;
  readonly timeoutSeconds: number;
  /** Silence longer than this ends a delegated session; default `min(timeoutSeconds / 2, 300)`. */
  readonly stallSeconds?: number;
}

/** How long a delegated session may stay silent before the cage kills it. */
export const stallSecondsOf = (role: Pick<RoleConfig, "timeoutSeconds" | "stallSeconds">): number =>
  role.stallSeconds ?? Math.min(role.timeoutSeconds / 2, 300);

/**
 * The factory's own profile (a file in `profiles/`): the AGBoss application config
 * (`src/config/*.config.ts`) cannot carry it, the framework schema takes no keys of ours.
 */
export interface FactoryProfile {
  readonly name: string;
  /** A vendor CLI on a subscription: the vendor's terms are the user's risk, said out loud. */
  readonly acknowledgeVendorTermsRisk: boolean;
  readonly concurrency: ConcurrencyStrategy;
  /** Where every delegated session of this profile runs; default `IsolationMode.Container`. */
  readonly isolation: IsolationMode;
  /** The container's settings; present exactly when `isolation` is `IsolationMode.Container`. */
  readonly container?: ContainerSettings;
  /** The settings of `IsolationMode.OsSandbox`; present only under it. */
  readonly osSandbox?: OsSandboxSettings;
  readonly roles: Readonly<Record<FactoryRole, RoleConfig>>;
}

/** The vendor pages logged when a subscription CLI profile starts. */
export const VENDOR_TERMS_URLS: Readonly<Record<DelegatedCliKind, string>> = {
  [DelegatedCliKind.Claude]: "https://code.claude.com/docs/en/legal-and-compliance",
  [DelegatedCliKind.Codex]: "https://openai.com/policies/row-terms-of-use/",
  [DelegatedCliKind.Agy]:
    "https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md",
};
