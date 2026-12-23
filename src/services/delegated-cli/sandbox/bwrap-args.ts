export interface BwrapSpec {
  readonly worktreePath: string;
  /** The user's HOMEs (the account's and `$HOME`): each replaced by an empty tmpfs. */
  readonly homePaths: readonly string[];
  /** Directories inside HOME the run must read: the vendor CLI's and node's installations. */
  readonly readOnlyPaths: readonly string[];
  readonly cwd: string;
  /** Its `.git` (checked: a plain file or directory where it stands), mounted read-only over it. */
  readonly dotGit: string;
  /**
   * A vendor session's way to its model: the run's private directory holding the model proxy's
   * Unix socket and the forwarder script, mounted read-only at `/run/factory`; the command is run
   * through the forwarder. `undefined`: no way out at all.
   */
  readonly model:
    { readonly runDir: string; readonly node: string; readonly port: number } | undefined;
  /** For a vendor session: the CLI's and node's installations outside the system roots, read-only. */
  readonly toolchainPaths: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
  /** The fd bwrap reads its seccomp program from (`seccomp-filter.ts`). */
  readonly seccompFd: number;
}

/** The HOME inside the sandbox: on the tmpfs, empty. */
export const SANDBOX_HOME = "/tmp/home";

/**
 * `bwrap …` of `IsolationMode.OsSandbox` on Linux: the root read-only, HOME, `/tmp` and `/run`
 * (sockets: the docker socket, the ssh agent, the session bus) replaced by empty tmpfs, the worktree
 * the only writable mount with its `.git` read-only over it; its own PID, IPC and UTS namespaces
 * (the whole tree dies with it), a new session (no terminal injection), and a network namespace of
 * its own with nothing but loopback: a vendor session reaches only the model proxy, through a Unix
 * socket and a forwarder on 127.0.0.1; a seccomp filter refuses io_uring and the kernel keyring.
 */
/** What a vendor session sees of the host: the system's programs, libraries and configuration. */
export const SYSTEM_ROOTS: readonly string[] = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/etc",
];

/** Where the run's private directory appears inside the sandbox. */
export const FACTORY_RUN_DIR = "/run/factory";

export function bwrapArgs(spec: BwrapSpec): string[] {
  const command =
    spec.model === undefined
      ? [spec.command, ...spec.args]
      : [
          spec.model.node,
          `${FACTORY_RUN_DIR}/forwarder.cjs`,
          String(spec.model.port),
          `${FACTORY_RUN_DIR}/model.sock`,
          "--",
          spec.command,
          ...spec.args,
        ];
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    // every run: its own network namespace, loopback only (the host's abstract sockets stay out)
    "--unshare-net",
    // the target's code reads the host's tree (its toolchain is anywhere), with no Unix socket
    // (seccomp); a vendor session, which needs one socket, reads an allowlisted root only
    ...(spec.model === undefined
      ? ["--ro-bind", "/", "/"]
      : SYSTEM_ROOTS.flatMap((path) => ["--ro-bind-try", path, path])),
    ...(spec.model === undefined
      ? []
      : spec.toolchainPaths.flatMap((path) => ["--ro-bind", path, path])),
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/var/tmp",
    "--tmpfs",
    "/run",
    ...spec.homePaths.flatMap((path) => ["--tmpfs", path]),
    ...spec.readOnlyPaths.flatMap((path) => ["--ro-bind", path, path]),
    ...(spec.model === undefined ? [] : ["--ro-bind", spec.model.runDir, FACTORY_RUN_DIR]),
    "--dir",
    SANDBOX_HOME,
    "--bind",
    spec.worktreePath,
    spec.worktreePath,
    "--ro-bind",
    spec.dotGit,
    spec.dotGit,
    "--chdir",
    spec.cwd,
    "--seccomp",
    String(spec.seccompFd),
    "--",
    ...command,
  ];
}
