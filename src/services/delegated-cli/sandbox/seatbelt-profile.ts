import { dirname } from "node:path";

export interface SeatbeltSpec {
  /** Real paths throughout (macOS: `/private/var`, not `/var`). */
  readonly worktreePath: string;
  /** The run's own HOME and TMPDIR: empty, writable, removed after the run. */
  readonly scratchPath: string;
  /** Directories never readable (the user's HOME, the user's temp dir) except what is allowed below. */
  readonly hiddenPaths: readonly string[];
  /** Directories readable inside a hidden one: the vendor CLI's and node's installations. */
  readonly readOnlyPaths: readonly string[];
  /** The run may open network connections (a vendor session) or none at all. */
  readonly network: boolean;
}

/** The sysctls node and the vendor CLIs read: never `kern.procargs2` or `kern.proc.*` (other processes' arguments and environment). */
const SYSCTL_NAMES = [
  "kern.ostype",
  "kern.osrelease",
  "kern.osversion",
  "kern.osproductversion",
  "kern.osvariant_status",
  "kern.version",
  "kern.hostname",
  "kern.maxfilesperproc",
  "kern.maxproc",
  "kern.argmax",
  "kern.boottime",
  "kern.usrstack64",
  "kern.secure_kernel",
  "machdep.cpu.brand_string",
  "sysctl.proc_cputype",
  "vm.loadavg",
] as const;

/** Mach services every run may reach: logging, notifications, user lookup. */
const MACH_SERVICES = [
  "com.apple.system.logger",
  "com.apple.system.notification_center",
  "com.apple.system.opendirectoryd.libinfo",
] as const;

/** Mach services of a run with network: certificate trust and DNS. */
const NETWORK_MACH_SERVICES = [
  "com.apple.trustd",
  "com.apple.trustd.agent",
  "com.apple.dnssd.service",
] as const;

/** The DNS resolver's socket: the one Unix socket a run with network may connect to. */
const DNS_SOCKET = "/private/var/run/mDNSResponder";

/** An SBPL string literal. */
const quoted = (path: string): string =>
  `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** Every ancestor of `path`, `/` excluded. */
function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(path); dir !== "/" && dir !== "."; dir = dirname(dir)) out.push(dir);
  return out;
}

/**
 * The Seatbelt profile (`sandbox-exec -p`) of `IsolationMode.OsSandbox` on macOS: nothing is
 * allowed but what is listed. Reads: the whole file system except the hidden directories (the
 * user's HOME and temp dir), where only the worktree, the run's scratch dir and the CLI's
 * installation can be read — their ancestors give their metadata only, never a listing. Writes:
 * the worktree (its `.git` never, the worktree directory itself never moved or replaced) and the
 * scratch dir. Network: a vendor session only, IP hosts and the DNS resolver's socket. Signals:
 * inside the sandbox only. Mach services and sysctls: a short list (no pasteboard, keychain,
 * LaunchServices; no other process's arguments). Rules later in the profile win over earlier ones.
 */
export function seatbeltProfile(spec: SeatbeltSpec): string {
  const visible = [spec.worktreePath, spec.scratchPath, ...spec.readOnlyPaths];
  const dotGit = `${spec.worktreePath}/.git`;
  const ancestors = [...new Set(visible.flatMap(ancestorsOf))];
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow signal (target same-sandbox))",
    `(allow sysctl-read (sysctl-name-prefix "hw.") ${SYSCTL_NAMES.map((name) => `(sysctl-name ${quoted(name)})`).join(" ")})`,
    `(allow mach-lookup ${[...MACH_SERVICES, ...(spec.network ? NETWORK_MACH_SERVICES : [])].map((name) => `(global-name ${quoted(name)})`).join(" ")})`,
    '(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))',
    // no new session or process group by setsid/setpgid: the run stays one group to follow and kill
    "(deny syscall-unix (syscall-number 147 82))",
    "(allow pseudo-tty)",
    "(allow file-ioctl)",
    // a run with network reaches IP hosts and the DNS resolver, no other Unix socket (no docker,
    // no ssh agent, no session bus); a run of the target's code reaches nothing
    ...(spec.network
      ? [
          "(allow system-socket)",
          "(allow network-outbound (remote ip))",
          `(allow network-outbound (literal ${quoted(DNS_SOCKET)}))`,
        ]
      : []),
    "(allow file-read*)",
    ...spec.hiddenPaths.map((path) => `(deny file-read* (subpath ${quoted(path)}))`),
    ...ancestors.map((path) => `(allow file-read-metadata (literal ${quoted(path)}))`),
    ...visible.map((path) => `(allow file-read* (subpath ${quoted(path)}))`),
    `(allow file-write* (subpath ${quoted(spec.worktreePath)}) (subpath ${quoted(spec.scratchPath)}))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))',
    `(deny file-write* (literal ${quoted(dotGit)}) (subpath ${quoted(dotGit)}))`,
    // the worktree itself cannot be moved away, removed or replaced (a swap would put another
    // directory under the path every later check looks at), nor any directory above it
    `(deny file-write-unlink ${[spec.worktreePath, ...ancestorsOf(spec.worktreePath)].map((path) => `(literal ${quoted(path)})`).join(" ")})`,
    `(deny file-write-create (literal ${quoted(spec.worktreePath)}))`,
    "",
  ].join("\n");
}
