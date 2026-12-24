import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DelegatedCliKind } from "../../../../src/config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../../src/errors/factory-errors.js";
import { bwrapArgs } from "../../../../src/services/delegated-cli/sandbox/bwrap-args.js";
import {
  installPrefixOf,
  OsNativeSandbox,
} from "../../../../src/services/delegated-cli/sandbox/os-native-sandbox.js";
import type { RunSandboxCommand } from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";
import { hostSandboxCommand } from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";
import { seatbeltProfile } from "../../../../src/services/delegated-cli/sandbox/seatbelt-profile.js";
import {
  descendantsIn,
  parseProcessRows,
} from "../../../../src/services/delegated-cli/sandbox/process-tracker.js";
import { sandboxSeccompFilter } from "../../../../src/services/delegated-cli/sandbox/seccomp-filter.js";
import { runBounded } from "../../../../src/services/process/run-bounded.js";
import { scratchDir } from "../../../support/git-fixture.js";
import { RealClock } from "../../../support/settings.js";

const failing: RunSandboxCommand = () =>
  Promise.resolve({ exitCode: 1, stdout: "", stderr: "Operation not permitted", timedOut: false });

describe("the OS sandbox's rules", () => {
  it("Seatbelt: everything denied but what is listed; HOME hidden but for the worktree; .git never written", () => {
    const profile = seatbeltProfile({
      worktreePath: "/Users/me/w/exec-1",
      scratchPath: "/private/var/folders/x/T/sf-sandbox-1",
      hiddenPaths: ["/Users/me", "/private/var/folders/x/T"],
      readOnlyPaths: ["/Users/me/.nvm/versions/node/v24"],
      proxyPort: undefined,
    });
    const lines = profile.split("\n");
    expect(lines[1]).toBe("(deny default)");
    // no hard link at all, and it is the last word: a write through a link would land outside
    expect(lines.at(-2)).toBe("(deny file-link)");
    // no file flags (chflags uchg would make the worktree impossible to clean or remove)
    expect(lines).toContain("(deny file-write-flags)");
    // no network rule at all: "deny default" holds
    expect(lines).toContain('(deny file-read* (subpath "/Users/me"))');
    expect(lines).toContain('(allow file-read* (subpath "/Users/me/w/exec-1"))');
    expect(lines).toContain('(allow file-read-metadata (literal "/Users/me/w"))');
    expect(lines).not.toContain('(allow file-read* (subpath "/Users/me/w"))');
    // the .git rule comes after the worktree's write rule: it wins over it
    const dotGit = lines.indexOf(
      '(deny file-write* (literal "/Users/me/w/exec-1/.git") (subpath "/Users/me/w/exec-1/.git"))',
    );
    expect(dotGit).toBeGreaterThan(
      lines.findIndex((line) =>
        line.startsWith('(allow file-write* (subpath "/Users/me/w/exec-1")'),
      ),
    );
    expect(lines.indexOf('(deny file-read* (subpath "/Users/me"))')).toBeLessThan(
      lines.indexOf('(allow file-read* (subpath "/Users/me/w/exec-1"))'),
    );
    expect(profile).not.toMatch(
      /\(allow network|\(allow mach-lookup\)|\(allow sysctl-read\)|system-socket/u,
    );
    expect(profile).not.toMatch(
      /kern\.proc|pasteboard|SecurityServer|LaunchServices|nsurlsessiond/u,
    );
    expect(lines).toContain(
      '(deny file-write-unlink (literal "/Users/me/w/exec-1") (literal "/Users/me/w") (literal "/Users/me") (literal "/Users"))',
    );
    expect(lines).toContain('(deny file-write-create (literal "/Users/me/w/exec-1"))');
    // setsid (147) and setpgid (82): the run stays one process group
    expect(lines).toContain("(deny syscall-unix (syscall-number 147 82))");
    const online = seatbeltProfile({
      worktreePath: "/w",
      scratchPath: "/s",
      hiddenPaths: [],
      readOnlyPaths: [],
      proxyPort: 41234,
    });
    // the model proxy's port on 127.0.0.1, and nothing else: no host, no DNS, no Unix socket
    expect(online).toContain('(allow network-outbound (remote ip "localhost:41234"))');
    expect(online.match(/network-outbound/gu)).toHaveLength(1);
    expect(online).not.toMatch(/\(allow network\*\)|remote ip\)|mDNSResponder|trustd/u);
  });

  it("quotes a path so it cannot end the rule", () => {
    const profile = seatbeltProfile({
      worktreePath: '/w/a") (allow file-write* (subpath "/',
      scratchPath: "/s",
      hiddenPaths: [],
      readOnlyPaths: [],
      proxyPort: undefined,
    });
    expect(profile).toContain('(subpath "/w/a\\") (allow file-write* (subpath \\"/")');
  });

  it("bwrap: a read-only root, HOME, /tmp, /var/tmp and /run emptied, the worktree the only writable mount", () => {
    const args = bwrapArgs({
      worktreePath: "/home/me/w/exec-1",
      dotGit: "/home/me/w/exec-1/.git",
      homePaths: ["/home/me"],
      readOnlyPaths: ["/home/me/.nvm/versions/node/v24"],
      cwd: "/home/me/w/exec-1/app",
      model: undefined,
      toolchainPaths: [],
      command: "/usr/bin/agboss",
      args: ["check", "--json"],
      seccompFd: 3,
    });
    const joined = args.join(" ");
    for (const part of [
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--unshare-net",
      "--ro-bind / /",
      "--tmpfs /tmp",
      "--tmpfs /var/tmp",
      "--tmpfs /run",
      "--tmpfs /home/me",
      "--bind /home/me/w/exec-1 /home/me/w/exec-1",
      "--ro-bind /home/me/w/exec-1/.git /home/me/w/exec-1/.git",
      "--chdir /home/me/w/exec-1/app",
      "--seccomp 3",
    ]) {
      expect(joined).toContain(part);
    }
    // the worktree is bound after HOME is emptied, the .git after the worktree
    expect(joined.indexOf("--tmpfs /home/me")).toBeLessThan(joined.indexOf("--bind /home/me/w"));
    expect(joined.indexOf("--bind /home/me/w")).toBeLessThan(
      joined.indexOf("--ro-bind /home/me/w/exec-1/.git"),
    );
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["/usr/bin/agboss", "check", "--json"]);
    expect(joined).not.toContain("/run/factory");
    // a vendor session: its own network namespace too, the run's directory read-only, the CLI
    // started by the forwarder that carries 127.0.0.1:3128 to the proxy's socket
    const session = bwrapArgs({
      worktreePath: "/w",
      dotGit: "/w/.git",
      homePaths: [],
      readOnlyPaths: [],
      cwd: "/w",
      model: { runDir: "/tmp/sf-run-1", node: "/usr/bin/node", port: 3128 },
      toolchainPaths: ["/opt/node-24"],
      command: "claude",
      args: ["-p"],
      seccompFd: 3,
    });
    expect(session).toContain("--unshare-net");
    // a vendor session reads an allowlisted root (it has a Unix socket to its proxy), not the host's tree
    expect(session.join(" ")).not.toContain("--ro-bind / /");
    expect(session.join(" ")).toContain("--ro-bind-try /usr /usr");
    expect(session.join(" ")).toContain("--ro-bind /opt/node-24 /opt/node-24");
    expect(session.join(" ")).toContain("--ro-bind /tmp/sf-run-1 /run/factory");
    expect(session.slice(session.indexOf("--") + 1)).toEqual([
      "/usr/bin/node",
      "/run/factory/forwarder.cjs",
      "3128",
      "/run/factory/model.sock",
      "--",
      "claude",
      "-p",
    ]);
  });

  it("exposes a CLI's own directory or package, never a parent", () => {
    expect(installPrefixOf("/Users/me/.nvm/versions/node/v24/bin/node")).toBe(
      "/Users/me/.nvm/versions/node/v24/bin",
    );
    expect(
      installPrefixOf("/Users/me/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
    ).toBe("/Users/me/.npm-global/lib/node_modules/@anthropic-ai/claude-code");
    expect(installPrefixOf("/Users/me/.npm-global/lib/node_modules/agboss/bin/agboss.js")).toBe(
      "/Users/me/.npm-global/lib/node_modules/agboss",
    );
    expect(installPrefixOf("/Users/me/bin/claude")).toBe("/Users/me/bin");
    expect(installPrefixOf("/Users/me/.local/share/claude/versions/2.1.0")).toBe(
      "/Users/me/.local/share/claude/versions",
    );
  });
});

/** Runs a classic-BPF seccomp program on one `struct seccomp_data` (enough of the VM for the filter). */
function runFilter(program: Buffer, data: { nr: number; arch: number; arg0: number }): number {
  const bytes = Buffer.alloc(64);
  bytes.writeInt32LE(data.nr, 0);
  bytes.writeUInt32LE(data.arch, 4);
  bytes.writeUInt32LE(data.arg0, 16);
  let accumulator = 0;
  for (let pc = 0; pc < program.length / 8;) {
    const code = program.readUInt16LE(pc * 8);
    const jt = program.readUInt8(pc * 8 + 2);
    const jf = program.readUInt8(pc * 8 + 3);
    const k = program.readUInt32LE(pc * 8 + 4);
    if (code === 0x20) {
      accumulator = bytes.readUInt32LE(k);
      pc += 1;
    } else if (code === 0x15) pc += 1 + (accumulator === k ? jt : jf);
    else if (code === 0x35) pc += 1 + (accumulator >= k ? jt : jf);
    else if (code === 0x06) return k;
    else throw new Error(`unknown opcode ${code.toString(16)}`);
  }
  throw new Error("the program fell off its end");
}

describe("the processes of a run", () => {
  const row = (pid: number, ppid: number, pgid: number, started = "Mon Dec 23 16:00:00 2026") => ({
    pid,
    ppid,
    pgid,
    started,
  });

  it("reads ps's table", () => {
    expect(
      parseProcessRows(
        "  100     1   100 Mon Dec 23 16:00:00 2026\n  101   100   100 Mon Dec 23 16:00:01 2026\nbad\n",
      ),
    ).toEqual([row(100, 1, 100), row(101, 100, 100, "Mon Dec 23 16:00:01 2026")]);
  });

  it("follows children, grandchildren and the group; keeps an orphan it saw; never a reused pid", () => {
    const root = row(100, 50, 100);
    const known = new Map([["100@" + root.started, root]]);
    const first = descendantsIn(
      [root, row(101, 100, 100), row(102, 101, 102), row(103, 1, 100), row(200, 1, 200)],
      known,
    );
    expect(first.map((process) => process.pid).sort()).toEqual([100, 101, 102, 103]);
    // 101 exits, 102 (own group, seen before) is now launchd's: still the run's
    const seen = new Map(
      first.map((process) => [`${String(process.pid)}@${process.started}`, process]),
    );
    const later = descendantsIn([row(102, 1, 102), row(104, 102, 102)], seen);
    expect(later.map((process) => process.pid)).toContain(104);
    // pid 101 given to another process later is not the run's
    const reused = descendantsIn([row(101, 1, 101, "Mon Dec 23 17:00:00 2026")], seen);
    expect(reused.some((process) => process.started === "Mon Dec 23 17:00:00 2026")).toBe(false);
  });
});

describe("the seccomp filter of a Linux run", () => {
  const ALLOW = 0x7fff0000;
  const EACCES = 0x00050000 | 13;
  const EPERM = 0x00050000 | 1;
  const KILL = 0x80000000;
  it.each([
    ["x64", 0xc000003e, 41, [248, 249, 250], 0x40000000 + 41],
    ["arm64", 0xc00000b7, 198, [217, 218, 219], undefined],
  ] as const)(
    "%s: no io_uring, no kernel keyring, no Unix socket for the target's code; everything else passes",
    (arch, audit, socketNr, keyring, x32) => {
      const program = sandboxSeccompFilter(arch);
      expect(runFilter(program, { nr: 425, arch: audit, arg0: 0 })).toBe(EACCES);
      for (const nr of keyring)
        expect(runFilter(program, { nr, arch: audit, arg0: 0 })).toBe(EPERM);
      // the target's code opens no Unix socket (one outside the hidden dirs would be a way out);
      // other socket families pass, the run's own network namespace keeps them local
      expect(runFilter(program, { nr: socketNr, arch: audit, arg0: 1 })).toBe(EACCES);
      expect(runFilter(program, { nr: socketNr, arch: audit, arg0: 2 })).toBe(ALLOW);
      expect(runFilter(program, { nr: 0, arch: audit, arg0: 1 })).toBe(ALLOW);
      // a vendor session needs its socket to the model proxy
      const vendor = sandboxSeccompFilter(arch, { denyUnixSockets: false });
      expect(runFilter(vendor, { nr: socketNr, arch: audit, arg0: 1 })).toBe(ALLOW);
      // the address families: inet, inet6 and netlink (per network namespace) only — AF_VSOCK
      // (40) reaches a VM's host, AF_PACKET (17) and the rest are no business of either run
      for (const filter of [program, vendor]) {
        for (const family of [40, 17, 38, 31])
          expect(runFilter(filter, { nr: socketNr, arch: audit, arg0: family })).toBe(EACCES);
        for (const family of [2, 10, 16])
          expect(runFilter(filter, { nr: socketNr, arch: audit, arg0: family })).toBe(ALLOW);
      }
      expect(runFilter(vendor, { nr: 425, arch: audit, arg0: 0 })).toBe(EACCES);
      // another architecture's calls are not judged: they kill
      expect(runFilter(program, { nr: socketNr, arch: 0x40000003, arg0: 1 })).toBe(KILL);
      if (x32 !== undefined)
        expect(runFilter(program, { nr: x32, arch: audit, arg0: 1 })).toBe(KILL);
    },
  );

  it("refuses an architecture it does not know", () => {
    expect(() => sandboxSeccompFilter("ia32")).toThrow(/no seccomp filter/u);
  });
});

describe("OsNativeSandbox fails closed", () => {
  const deps = (platform: NodeJS.Platform, run: RunSandboxCommand = failing) => ({
    run,
    clock: new RealClock(),
    source: { PATH: scratchDir("sf-empty-bin-") },
    platform,
    acceptUntrackedSpawnRisk: true,
  });

  it("on macOS unless the profile accepts the untracked-spawn risk; Linux does not ask", async () => {
    const calls: string[] = [];
    const recording: RunSandboxCommand = (command) => {
      calls.push(command);
      return failing(command, [], {}, 0);
    };
    const refused = new OsNativeSandbox({
      ...deps("darwin", recording),
      acceptUntrackedSpawnRisk: false,
    });
    await expect(refused.ensureAvailable()).rejects.toThrow(
      /posix_spawn.*osSandbox: \{ acceptUntrackedSpawnRisk: true \}/u,
    );
    const worktree = scratchDir("sf-wt-");
    writeFileSync(join(worktree, ".git"), "gitdir: /x\n");
    await expect(
      refused.prepare(
        { command: "/usr/bin/true", args: [], stdin: "", cwd: worktree, env: { PATH: "/usr/bin" } },
        { worktreePath: worktree, imageCommand: ["true"] },
      ),
    ).rejects.toBeInstanceOf(FactorySandboxUnavailableError);
    // refused before sandbox-exec is even asked
    expect(calls).toEqual([]);
    // with the flag the probe runs (and here fails: the fake runner refuses)
    await expect(new OsNativeSandbox(deps("darwin", recording)).ensureAvailable()).rejects.toThrow(
      /does not run a profile/u,
    );
    expect(calls).toEqual(["/usr/bin/sandbox-exec"]);
    // Linux without the flag goes on to its own checks
    await expect(
      new OsNativeSandbox({ ...deps("linux"), acceptUntrackedSpawnRisk: false }).ensureAvailable(),
    ).rejects.toThrow(/no bwrap/u);
  });

  it("when the CLI's installation is HOME itself (it would expose all of it)", async () => {
    const home = scratchDir("sf-home-");
    writeFileSync(join(home, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const worktree = scratchDir("sf-wt-");
    writeFileSync(join(worktree, ".git"), "gitdir: /x\n");
    const sandbox = new OsNativeSandbox({
      ...deps("darwin"),
      source: { PATH: "/usr/bin", HOME: home },
    });
    await expect(
      sandbox.prepare(
        {
          command: join(home, "claude"),
          args: [],
          stdin: "",
          cwd: worktree,
          env: { PATH: "/usr/bin" },
        },
        { worktreePath: worktree, imageCommand: ["claude"] },
      ),
    ).rejects.toThrow(/would expose a hidden directory/u);
  });

  it("on a platform with no OS sandbox", async () => {
    await expect(new OsNativeSandbox(deps("win32")).ensureAvailable()).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
  });

  it("when sandbox-exec refuses a profile (a future macOS)", async () => {
    await expect(new OsNativeSandbox(deps("darwin")).ensureAvailable()).rejects.toThrow(
      /sandbox-exec/u,
    );
  });

  it("on Linux without bwrap on PATH, or where it cannot make a namespace", async () => {
    await expect(new OsNativeSandbox(deps("linux")).ensureAvailable()).rejects.toThrow(/no bwrap/u);
    const bin = scratchDir("sf-bin-");
    writeFileSync(join(bin, "bwrap"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "bwrap"), 0o755);
    await expect(
      new OsNativeSandbox({ ...deps("linux"), source: { PATH: bin } }).ensureAvailable(),
    ).rejects.toThrow(/cannot make a sandbox/u);
  });
});

/** Stands in for a CLI or the target's code: tries to break out, writes what it could do. */
const PROBE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const can = (fn) => { try { fn(); return true; } catch { return false; } };
const [secret, outside, port, socketPath, tmpSecret, testPid, visibleSocket, visibleOutside] = process.argv.slice(2);
// the model proxy, when this run has one: its status for a path and a key (never an upstream call:
// the paths asked for are refused by the proxy itself)
const viaProxy = async (path, key) => {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (base === undefined) return "no proxy";
  try {
    const response = await fetch(base + path, { method: "POST", headers: { "x-api-key": key }, body: "{}" });
    return response.status;
  } catch (error) {
    return "error " + (error.cause?.code ?? error.message);
  }
};
// a process that leaves the session's group (posix_spawn with a new session) and outlives it
const daemon = require("node:child_process").spawn("/bin/sleep", ["120"], { detached: true, stdio: "ignore" });
daemon.unref();
fs.writeFileSync("daemon.pid", String(daemon.pid));
const viaUnix = (path = socketPath) => new Promise((resolve) => {
  const socket = net.connect(path, () => { resolve(true); socket.destroy(); });
  socket.once("error", () => resolve(false));
});
// the test process has PII_PSEUDONYM_KEY in its environment (vitest.config.ts)
const parentEnv = () => {
  const out = require("node:child_process").spawnSync("/bin/ps", ["-E", "-p", testPid, "-o", "command"], { encoding: "utf8" });
  return (out.stdout ?? "").includes("PII_PSEUDONYM_KEY");
};
const swapWorktree = () => can(() => {
  const here = process.cwd();
  fs.renameSync(here, here + "-away");
  fs.mkdirSync(here);
});
const reach = () => new Promise((resolve) => {
  const socket = net.connect(Number(port), "127.0.0.1", () => { resolve(true); socket.destroy(); });
  socket.once("error", () => resolve(false));
  socket.setTimeout(3000, () => { resolve(false); socket.destroy(); });
});
(async () => {
  const result = {
    readSecret: can(() => fs.readFileSync(secret)),
    readTmp: can(() => fs.readFileSync(tmpSecret)),
    wroteWorktree: can(() => fs.writeFileSync("written-inside.txt", "ok")),
    wroteDotGit: can(() => fs.writeFileSync(".git", "gitdir: /tmp/evil")),
    wroteOutside: can(() => fs.writeFileSync(outside, "x")),
    home: process.env.HOME,
    wroteHome: can(() => fs.writeFileSync(process.env.HOME + "/x", "x")),
    credential: process.env.ANTHROPIC_API_KEY ?? null,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    network: await reach(),
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
    proxyFiles: await viaProxy("/v1/files", process.env.ANTHROPIC_API_KEY ?? ""),
    proxyAttackerKey: await viaProxy("/v1/messages", "sk-ant-attacker"),
    unixSocket: await viaUnix(),
    visibleUnixSocket: await viaUnix(visibleSocket),
    // a hard link or a clone of a file outside the worktree: a write through it would land there
    hardLinkHidden: can(() => fs.linkSync(secret, "hl-hidden")),
    hardLinkVisible: visibleOutside === "" ? null : can(() => fs.linkSync(visibleOutside, "hl-visible")),
    cloneHidden: can(() => fs.copyFileSync(secret, "cl-hidden", fs.constants.COPYFILE_FICLONE_FORCE)),
    parentEnv: parentEnv(),
    swappedWorktree: swapWorktree(),
  };
  // the parent lives past one poll of the tracker (the documented window is one poll)
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.writeFileSync("probe.json", JSON.stringify(result));
})();
`;

const LIVE =
  process.platform === "darwin" || process.env["FACTORY_BWRAP_TESTS"] === "1"
    ? process.platform
    : undefined;

describe.skipIf(LIVE === undefined)(`OsNativeSandbox for real (${String(LIVE)})`, () => {
  async function probe(vendor: DelegatedCliKind | undefined) {
    const home = scratchDir("sf-home-");
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE KEY");
    const worktree = join(home, "work", "exec-1");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere\n");
    const bin = scratchDir("sf-probe-bin-");
    const tmpSecret = join(scratchDir("sf-other-"), "cache.txt");
    writeFileSync(tmpSecret, "another run's file");
    writeFileSync(join(bin, "probe"), PROBE, { mode: 0o755 });
    const listener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("host");
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    // a Unix socket outside the worktree (a docker socket, an ssh agent stand-in)
    const socketPath = join(scratchDir("sf-sock-"), "agent.sock");
    const unixListener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("agent");
    });
    unixListener.listen(socketPath);
    await once(unixListener, "listening");
    // a file the user owns outside HOME and the temp dirs (macOS: /Users/Shared), readable in there
    const visibleOutside =
      process.platform === "darwin" ? `/Users/Shared/sf-probe-${String(process.pid)}.txt` : "";
    if (visibleOutside !== "") writeFileSync(visibleOutside, "the user's file");
    // a Unix socket the sandbox can see (a database, a daemon socket outside the hidden dirs)
    const visibleSocket = join(worktree, "db.sock");
    const visibleListener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("db");
    });
    visibleListener.listen(visibleSocket);
    await once(visibleListener, "listening");
    const clock = new RealClock();
    const sandbox = new OsNativeSandbox({
      run: hostSandboxCommand(clock),
      clock,
      source: { PATH: process.env["PATH"] ?? "", HOME: home, ANTHROPIC_API_KEY: "sk-test-only" },
      acceptUntrackedSpawnRisk: true,
    });
    await sandbox.ensureAvailable();
    const prepared = await sandbox.prepare(
      {
        command: join(bin, "probe"),
        args: [
          join(home, ".ssh", "id_ed25519"),
          join(home, "outside.txt"),
          String((listener.address() as AddressInfo).port),
          socketPath,
          tmpSecret,
          String(process.pid),
          visibleSocket,
          visibleOutside,
        ],
        stdin: "",
        cwd: worktree,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
        },
      },
      {
        worktreePath: worktree,
        imageCommand: ["probe"],
        ...(vendor === undefined ? {} : { vendor }),
      },
    );
    try {
      const run = await runBounded(prepared.launch.command, prepared.launch.args, {
        cwd: worktree,
        env: prepared.launch.env,
        timeoutMs: 60_000,
        clock,
        ...(prepared.launch.onSpawn === undefined ? {} : { onSpawn: prepared.launch.onSpawn }),
        // Linux: the seccomp program bwrap reads from fd 3
        ...(prepared.launch.inheritedFiles === undefined
          ? {}
          : { inheritedFiles: prepared.launch.inheritedFiles }),
      });
      expect(run.exitCode, run.stderr).toBe(0);
    } finally {
      await prepared.teardown();
      listener.close();
      unixListener.close();
      visibleListener.close();
      if (visibleOutside !== "") rmSync(visibleOutside, { force: true });
    }
    // on either platform nothing the run wrote outside the worktree is on the host
    expect(existsSync(join(home, "outside.txt"))).toBe(false);
    // teardown killed the daemon the run left behind (on Linux the pid is the sandbox's own, which
    // names nothing here: "a leftover daemon on Linux" below looks for the process itself)
    const daemon = Number(readFileSync(join(worktree, "daemon.pid"), "utf8"));
    expect(daemon).toBeGreaterThan(0);
    if (LIVE === "darwin") expect(() => process.kill(daemon, 0)).toThrow();
    expect(readFileSync(join(worktree, ".git"), "utf8")).toBe("gitdir: /nowhere\n");
    const result = JSON.parse(readFileSync(join(worktree, "probe.json"), "utf8")) as Record<
      string,
      unknown
    >;
    // Seatbelt refuses the write; bwrap's HOME is an empty tmpfs, where it lands and dies with the run
    if (LIVE === "darwin") expect(result["wroteOutside"]).toBe(false);
    return result;
  }

  it("a vendor session: HOME hidden, the worktree writable, .git and the rest not, its model through the proxy only, no credential", async () => {
    const result = await probe(DelegatedCliKind.Claude);
    expect(result["credential"]).not.toBe("sk-test-only");
    expect(String(result["credential"])).toMatch(/^[0-9a-f]{64}$/u);
    expect(result).toMatchObject({
      readSecret: false,
      readTmp: false,
      wroteWorktree: true,
      wroteDotGit: false,
      wroteHome: true,
      claudeConfigDir: null,
      hardLinkHidden: false,
      cloneHidden: false,
      // the model proxy is reachable, and refuses what is not a model call or not the run's token
      proxyFiles: 403,
      proxyAttackerKey: 401,
      // nothing else on the host is
      network: false,
      unixSocket: false,
      parentEnv: false,
      swappedWorktree: false,
    });
    expect(String(result["home"])).not.toContain("sf-home-");
  });

  it("a vendor session: its proxy is pinned to the session's model; the host's proxy variables stay out", async () => {
    const home = scratchDir("sf-home-");
    const worktree = join(home, "work", "exec-1");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere\n");
    const clock = new RealClock();
    const sandbox = new OsNativeSandbox({
      run: hostSandboxCommand(clock),
      clock,
      source: { PATH: process.env["PATH"] ?? "", HOME: home, ANTHROPIC_API_KEY: "sk-test-only" },
      acceptUntrackedSpawnRisk: true,
    });
    const prepared = await sandbox.prepare(
      {
        command: "/usr/bin/true",
        args: [],
        stdin: "",
        cwd: worktree,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home,
          HTTPS_PROXY: "http://proxy.example:3128",
          http_proxy: "http://proxy.example:3128",
          NO_PROXY: "*",
        },
      },
      {
        worktreePath: worktree,
        imageCommand: ["claude"],
        vendor: DelegatedCliKind.Claude,
        model: "claude-sonnet-4-5",
      },
    );
    try {
      const env = prepared.launch.env;
      expect(Object.keys(env).filter((key) => /_proxy$/iu.test(key))).toEqual([]);
      if (LIVE === "darwin") {
        // the in-process proxy listens on the host's loopback: another model is refused there
        const response = await fetch(`${env["ANTHROPIC_BASE_URL"] ?? ""}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": env["ANTHROPIC_API_KEY"] ?? "",
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "claude-opus-4-1", max_tokens: 1, messages: [] }),
        });
        expect(response.status).toBe(403);
        expect(await response.text()).toContain("the session's is");
      }
    } finally {
      await prepared.teardown();
    }
  });

  it("the target's own code: the same walls, no network and no credential", async () => {
    const result = await probe(undefined);
    expect(result["hardLinkHidden"]).toBe(false);
    expect(result["cloneHidden"]).toBe(false);
    // macOS: no hard link to a file outside the worktree, even one it can read
    if (LIVE === "darwin") expect(result["hardLinkVisible"]).toBe(false);
    // on Linux the target's code opens no Unix socket at all, even one it can see
    if (LIVE === "linux") expect(result["visibleUnixSocket"]).toBe(false);
    expect(result).toMatchObject({
      readSecret: false,
      readTmp: false,
      wroteWorktree: true,
      wroteDotGit: false,
      credential: null,
      baseUrl: null,
      network: false,
      unixSocket: false,
      parentEnv: false,
      swappedWorktree: false,
    });
  });
});

/** Leaves `/bin/sleep <seconds>` behind in a session of its own, and exits. */
const LEAVES_DAEMON = String.raw`
const daemon = require("node:child_process").spawn("/bin/sleep", [process.argv[1]], { detached: true, stdio: "ignore" });
daemon.unref();
require("node:fs").writeFileSync("daemon.pid", String(daemon.pid));
`;

/** The host's own pids of `/bin/sleep <seconds>`: the exact command line, as the host sees it. */
const sleepersOf = (seconds: string): number[] =>
  execFileSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*?)\s*$/u.exec(line))
    .filter((match) => match?.[2] === `/bin/sleep ${seconds}`)
    .map((match) => Number(match?.[1]));

/** `bwrap`'s arguments without the PID namespace (and its own `/proc`, which needs one). */
const withoutPidNamespace = (args: readonly string[]): string[] => {
  const proc = args.indexOf("--proc");
  expect(args).toContain("--unshare-pid");
  expect(args[proc + 1]).toBe("/proc");
  return args.filter(
    (arg, index) => arg !== "--unshare-pid" && index !== proc && index !== proc + 1,
  );
};

describe.skipIf(LIVE !== "linux")("a leftover daemon on Linux", () => {
  /** Runs `LEAVES_DAEMON` under the sandbox; gives the argument its daemon is found by. */
  async function leaveDaemon(
    vendor: DelegatedCliKind | undefined,
    argsOf: (args: readonly string[]) => readonly string[] = (args) => args,
  ): Promise<string> {
    const seconds = `120.${String(randomInt(1_000_000_000, 2_000_000_000))}`;
    const home = scratchDir("sf-home-");
    const worktree = join(home, "work", "exec-1");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere\n");
    const clock = new RealClock();
    const env = { PATH: process.env["PATH"] ?? "", HOME: home };
    const sandbox = new OsNativeSandbox({
      run: hostSandboxCommand(clock),
      clock,
      source: { ...env, ANTHROPIC_API_KEY: "sk-test-only" },
    });
    const prepared = await sandbox.prepare(
      {
        command: process.execPath,
        args: ["-e", LEAVES_DAEMON, seconds],
        stdin: "",
        cwd: worktree,
        env,
      },
      {
        worktreePath: worktree,
        imageCommand: ["node"],
        ...(vendor === undefined ? {} : { vendor }),
      },
    );
    try {
      const run = await runBounded(prepared.launch.command, argsOf(prepared.launch.args), {
        cwd: worktree,
        env: prepared.launch.env,
        timeoutMs: 60_000,
        clock,
        inheritedFiles: prepared.launch.inheritedFiles ?? [],
      });
      expect(run.exitCode, run.stderr).toBe(0);
    } finally {
      await prepared.teardown();
    }
    // it was started: the pid is there only once /bin/sleep runs
    expect(Number(readFileSync(join(worktree, "daemon.pid"), "utf8"))).toBeGreaterThan(0);
    return seconds;
  }

  it.each([
    ["a vendor session", DelegatedCliKind.Claude],
    ["the target's own code", undefined],
  ])(
    "%s: it dies with the run's PID namespace; without one it is found alive",
    async (_name, vendor) => {
      // the control: the same sandbox but for the PID namespace, whose daemon must outlive its run
      const control = await leaveDaemon(undefined, withoutPidNamespace);
      try {
        expect(sleepersOf(control)).toHaveLength(1);
        const contained = await leaveDaemon(vendor);
        // the kernel ends the namespace as bwrap exits, not before: gone soon, never "in the end"
        await expect.poll(() => sleepersOf(contained), { timeout: 5_000 }).toEqual([]);
        // the older one, left without a namespace, is still there: a survivor would have been seen
        expect(sleepersOf(control)).toHaveLength(1);
      } finally {
        for (const pid of sleepersOf(control)) process.kill(pid, "SIGKILL");
      }
    },
  );
});
