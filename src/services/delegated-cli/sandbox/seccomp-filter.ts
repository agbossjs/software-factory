/**
 * A classic-BPF seccomp program for `bwrap --seccomp`: `socket(AF_UNIX, …)` fails with `EACCES`,
 * everything else is allowed. With the host's network namespace shared (a vendor session must
 * reach its model API), the abstract Unix socket namespace is shared too — the session bus, an
 * X server, an agent socket bound there would be reachable; filesystem Unix sockets are already
 * hidden. No Unix socket can be created (nor an io_uring, which could create one), so none can be
 * connected. `socketpair` (the CLI's own
 * child pipes) stays allowed: it reaches nothing outside. A syscall of another architecture
 * (or the x32 ABI) kills the process: the filter cannot vouch for it.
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
const AF_UNIX = 1;
const X32_SYSCALL_BIT = 0x40000000;

/** `struct seccomp_data`: nr at 0, arch at 4, args from 16 (the low half of arg0, little-endian). */
const NR = 0;
const ARCH = 4;
const ARG0_LOW = 16;

/** The architectures the filter knows: the audit arch and the `socket` syscall number. */
const ARCHES: Readonly<
  Partial<
    Record<
      NodeJS.Architecture,
      { audit: number; socket: number; ioUringSetup: number; x32: boolean }
    >
  >
> = {
  x64: { audit: 0xc000003e, socket: 41, ioUringSetup: 425, x32: true },
  arm64: { audit: 0xc00000b7, socket: 198, ioUringSetup: 425, x32: false },
};

/** Whether this machine's architecture has a filter. */
export const seccompSupported = (arch: NodeJS.Architecture = process.arch): boolean =>
  ARCHES[arch] !== undefined;

/** The program's bytes (little-endian `struct sock_filter` array) for `arch`. */
export function denyUnixSocketsFilter(arch: NodeJS.Architecture = process.arch): Buffer {
  const known = ARCHES[arch];
  if (known === undefined) throw new Error(`no seccomp filter for the architecture ${arch}`);
  const all: Instruction[] = [
    { op: "ld", offset: ARCH },
    { op: "jeq", k: known.audit, yes: "nr", no: "kill" },
    { op: "ld", offset: NR, label: "nr" },
    ...(known.x32 ? [{ op: "jge" as const, k: X32_SYSCALL_BIT, yes: "kill", no: "uring" }] : []),
    // io_uring can open a socket without the socket syscall (IORING_OP_SOCKET): no io_uring at all
    { op: "jeq", k: known.ioUringSetup, yes: "deny", no: "socket", label: "uring" },
    { op: "jeq", k: known.socket, yes: "family", no: "allow", label: "socket" },
    { op: "ld", offset: ARG0_LOW, label: "family" },
    { op: "jeq", k: AF_UNIX, yes: "deny", no: "allow" },
    { op: "ret", k: SECCOMP_RET_ERRNO | EACCES, label: "deny" },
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
