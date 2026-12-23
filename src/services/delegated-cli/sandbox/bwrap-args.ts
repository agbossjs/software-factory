import { join } from "node:path";

export interface BwrapSpec {
  readonly worktreePath: string;
  /** The user's HOMEs (the account's and `$HOME`): each replaced by an empty tmpfs. */
  readonly homePaths: readonly string[];
  /** Directories inside HOME the run must read: the vendor CLI's and node's installations. */
  readonly readOnlyPaths: readonly string[];
  readonly cwd: string;
  /** The run may reach the network (a vendor session) or has none of its own. */
  readonly network: boolean;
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
 * (the whole tree dies with it), a new session (no terminal injection), and no network of its own
 * for a run of the target's code; a seccomp filter (no Unix socket, no io_uring) for every run:
 * a vendor session shares the host's network namespace, and with it the abstract Unix sockets.
 */
export function bwrapArgs(spec: BwrapSpec): string[] {
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    ...(spec.network ? [] : ["--unshare-net"]),
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    // the resolver's stub lives under /run on systemd hosts: name resolution, nothing else
    "--ro-bind-try",
    "/run/systemd/resolve",
    "/run/systemd/resolve",
    ...spec.homePaths.flatMap((path) => ["--tmpfs", path]),
    ...spec.readOnlyPaths.flatMap((path) => ["--ro-bind", path, path]),
    "--dir",
    SANDBOX_HOME,
    "--bind",
    spec.worktreePath,
    spec.worktreePath,
    "--ro-bind",
    join(spec.worktreePath, ".git"),
    join(spec.worktreePath, ".git"),
    "--chdir",
    spec.cwd,
    "--seccomp",
    String(spec.seccompFd),
    "--",
    spec.command,
    ...spec.args,
  ];
}
