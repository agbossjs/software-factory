/**
 * A classic-BPF seccomp program for `bwrap --seccomp`: no io_uring (it could do what the filter
 * forbids without the syscalls it checks), no kernel keyring (`keyctl`, `add_key`,
 * `request_key`: Kerberos caches and other secrets live there), and — for a run of the target's
 * code — no Unix socket; everything else allowed. Every run has its own network namespace, so the
 * host's abstract Unix sockets are out of reach anyway. A
 * syscall of another architecture (or the x32 ABI) kills the process: the filter cannot vouch for
 * it.
 */

/** `struct sock_filter` instructions, assembled with labels. */
type Instruction = { readonly label?: string } & (
  | { readonly op: "ld"; readonly offset: number }
  | { readonly op: "jeq" | "jge"; readonly k: number; readonly yes: string; readonly no: string }
  | { readonly op: "ret"; readonly k: number }
);

const BPF_LD_W_ABS = 0x00 | 0x00 | 0x20;
const BPF_JMP_JEQ_K = 0x05 | 0x10 | 0x00;
const BPF_JMP_JGE_K = 0x05 | 0x30 | 0x00;
const BPF_RET_K = 0x06 | 0x00;

const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EACCES = 13;
const EPERM = 1;
const X32_SYSCALL_BIT = 0x40000000;

/** `struct seccomp_data`: nr at 0, arch at 4, args from 16 (the low half of arg0, little-endian). */
const NR = 0;
const ARCH = 4;
const ARG0_LOW = 16;
const AF_UNIX = 1;

interface ArchSyscalls {
  readonly audit: number;
  readonly ioUringSetup: number;
  readonly socket: number;
  /** add_key, request_key, keyctl */
  readonly keyring: readonly [number, number, number];
  readonly x32: boolean;
}

/** The architectures the filter knows: the audit arch and the syscall numbers it refuses. */
const ARCHES: Readonly<Partial<Record<NodeJS.Architecture, ArchSyscalls>>> = {
  x64: { audit: 0xc000003e, ioUringSetup: 425, socket: 41, keyring: [248, 249, 250], x32: true },
  arm64: {
    audit: 0xc00000b7,
    ioUringSetup: 425,
    socket: 198,
    keyring: [217, 218, 219],
    x32: false,
  },
};

/** Whether this machine's architecture has a filter. */
export const seccompSupported = (arch: NodeJS.Architecture = process.arch): boolean =>
  ARCHES[arch] !== undefined;

/** The program's bytes (little-endian `struct sock_filter` array) for `arch`. */
export function sandboxSeccompFilter(
  arch: NodeJS.Architecture = process.arch,
  options: { readonly denyUnixSockets: boolean } = { denyUnixSockets: true },
): Buffer {
  const known = ARCHES[arch];
  if (known === undefined) throw new Error(`no seccomp filter for the architecture ${arch}`);
  const all: Instruction[] = [
    { op: "ld", offset: ARCH },
    { op: "jeq", k: known.audit, yes: "nr", no: "kill" },
    { op: "ld", offset: NR, label: "nr" },
    ...(known.x32 ? [{ op: "jge" as const, k: X32_SYSCALL_BIT, yes: "kill", no: "uring" }] : []),
    { op: "jeq", k: known.ioUringSetup, yes: "deny", no: "add_key", label: "uring" },
    { op: "jeq", k: known.keyring[0], yes: "keyring", no: "request_key", label: "add_key" },
    { op: "jeq", k: known.keyring[1], yes: "keyring", no: "keyctl", label: "request_key" },
    {
      op: "jeq",
      k: known.keyring[2],
      yes: "keyring",
      no: options.denyUnixSockets ? "socket" : "allow",
      label: "keyctl",
    },
    // a run of the target's code reaches no Unix socket at all (a path socket outside the hidden
    // dirs — a database, the nix daemon, lxd — would be one); a vendor session needs one, to its
    // model proxy, and its root is an allowlist instead
    ...(options.denyUnixSockets
      ? [
          { op: "jeq" as const, k: known.socket, yes: "family", no: "allow", label: "socket" },
          { op: "ld" as const, offset: ARG0_LOW, label: "family" },
          { op: "jeq" as const, k: AF_UNIX, yes: "deny", no: "allow" },
        ]
      : []),
    { op: "ret", k: SECCOMP_RET_ERRNO | EACCES, label: "deny" },
    { op: "ret", k: SECCOMP_RET_ERRNO | EPERM, label: "keyring" },
    { op: "ret", k: SECCOMP_RET_ALLOW, label: "allow" },
    { op: "ret", k: SECCOMP_RET_KILL_PROCESS, label: "kill" },
  ];
  const labels = new Map<string, number>();
  all.forEach((instruction, index) => {
    if (instruction.label !== undefined) labels.set(instruction.label, index);
  });
  const out = Buffer.alloc(all.length * 8);
  all.forEach((instruction, index) => {
    const at = index * 8;
    if (instruction.op === "ld") {
      out.writeUInt16LE(BPF_LD_W_ABS, at);
      out.writeUInt32LE(instruction.offset, at + 4);
      return;
    }
    if (instruction.op === "ret") {
      out.writeUInt16LE(BPF_RET_K, at);
      out.writeUInt32LE(instruction.k >>> 0, at + 4);
      return;
    }
    const jump = (label: string): number => {
      const target = labels.get(label);
      if (target === undefined || target <= index)
        throw new Error(`a seccomp jump to ${label} is not forward`);
      return target - index - 1;
    };
    out.writeUInt16LE(instruction.op === "jeq" ? BPF_JMP_JEQ_K : BPF_JMP_JGE_K, at);
    out.writeUInt8(jump(instruction.yes), at + 2);
    out.writeUInt8(jump(instruction.no), at + 3);
    out.writeUInt32LE(instruction.k >>> 0, at + 4);
  });
  return out;
}
