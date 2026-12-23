import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ContainerEgress,
  DelegatedCliKind,
  DEFAULT_PROXY_IMAGE,
  type ContainerSettings,
} from "../../../../src/config/factory-config.js";
import {
  ContainmentError,
  FactorySandboxUnavailableError,
} from "../../../../src/errors/factory-errors.js";
import {
  proxyRunArgs,
  sessionNamesOf,
  workerRunArgs,
} from "../../../../src/services/delegated-cli/sandbox/container-args.js";
import {
  OciContainerSandbox,
  versionAtLeast,
} from "../../../../src/services/delegated-cli/sandbox/oci-container-sandbox.js";
import type {
  RunSandboxCommand,
  SandboxCommandResult,
} from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";
import { scratchDir } from "../../../support/git-fixture.js";
import { RealClock } from "../../../support/settings.js";

const SETTINGS: ContainerSettings = {
  image: "factory-cli:test",
  egress: ContainerEgress.Proxy,
  allowHosts: ["extra.example.com"],
  allowPrivateAddresses: false,
  proxyImage: DEFAULT_PROXY_IMAGE,
};

const ok = (stdout = ""): SandboxCommandResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});
const failed = (stderr: string): SandboxCommandResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
  timedOut: false,
});

/** A bin directory holding a `docker` (never run: the fake runner answers for it). */
function binWith(...names: string[]): string {
  const bin = scratchDir("sf-rt-");
  for (const name of names) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 99\n");
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** "Answer as a working engine would." */
const DEFAULT = ok("<default>");

function fakeRunner(answer: (args: readonly string[]) => SandboxCommandResult = () => DEFAULT) {
  const calls: Call[] = [];
  const run: RunSandboxCommand = (command, args, env) => {
    calls.push({ command, args, env });
    const answered = answer(args);
    if (answered !== DEFAULT) return Promise.resolve(answered);
    if (args[0] === "version") return Promise.resolve(ok("28.1.1\n"));
    if (args[0] === "logs") return Promise.resolve(ok('{"ready":true,"listening":3128}\n'));
    if (args[0] === "inspect") return Promise.resolve(ok("172.30.0.2\n"));
    return Promise.resolve(ok());
  };
  return { calls, run };
}

function worktree(): string {
  const dir = scratchDir("sf-wt-");
  writeFileSync(join(dir, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
  mkdirSync(join(dir, "app"));
  return dir;
}

const LAUNCH = (cwd: string) => ({
  command: "/host/bin/claude",
  args: ["-p", "--output-format", "stream-json"],
  stdin: "the prompt",
  cwd,
  env: { HOME: "/Users/me", PATH: "/usr/bin" },
});

const sandbox = (
  run: RunSandboxCommand,
  source: NodeJS.ProcessEnv,
  settings: ContainerSettings = SETTINGS,
): OciContainerSandbox =>
  new OciContainerSandbox(settings, { run, clock: new RealClock(), source, newId: () => "s1" });

describe("the session container's command line", () => {
  const names = sessionNamesOf("s1");
  const base = {
    names,
    image: "factory-cli:test",
    imageCommand: ["claude"],
    args: ["-p"],
    worktreePath: "/w/exec-1",
    cwd: "/w/exec-1/app",
    passedVariables: ["ANTHROPIC_API_KEY"],
    user: { uid: 501, gid: 20 },
  };

  it("mounts only the worktree, its .git read-only, drops every privilege, hides HOME", () => {
    const args = workerRunArgs({ ...base, proxyAddress: "172.30.0.2" });
    for (const flag of [
      "--rm",
      "--init",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=256",
      "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=512m",
      "--user=501:20",
      "--network=sf-s1-net",
      "--dns=127.0.0.1",
      "--volume=/w/exec-1:/w/exec-1:rw",
      "--volume=/w/exec-1/.git:/w/exec-1/.git:ro",
      "--workdir=/w/exec-1/app",
      "--env=HOME=/tmp/home",
      "--env=HTTPS_PROXY=http://172.30.0.2:3128",
      "--env=ANTHROPIC_API_KEY",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.filter((arg) => arg.startsWith("--volume="))).toHaveLength(2);
    expect(args.some((arg) => arg.startsWith("--privileged") || arg.startsWith("--cap-add"))).toBe(
      false,
    );
    // the image and the CLI come after "--": nothing of the CLI's can be read as a runtime option
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["factory-cli:test", "claude", "-p"]);
  });

  it("with no egress has no network and no proxy", () => {
    const args = workerRunArgs({ ...base, proxyAddress: undefined });
    expect(args).toContain("--network=none");
    expect(args.some((arg) => arg.includes("PROXY=http"))).toBe(false);
  });

  it("runs the proxy hardened, with the allowlist and nothing private unless asked", () => {
    const args = proxyRunArgs({
      names,
      image: DEFAULT_PROXY_IMAGE,
      scriptPath: "/src/egress-proxy.ts",
      allowHosts: ["api.anthropic.com", "extra.example.com"],
      allowPrivate: false,
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--volume=/src/egress-proxy.ts:/egress-proxy.ts:ro",
        "--env=EGRESS_ALLOW_HOSTS=api.anthropic.com,extra.example.com",
        "--env=EGRESS_ALLOW_PORTS=443",
      ]),
    );
    expect(args.some((arg) => arg.startsWith("--env=EGRESS_ALLOW_PRIVATE"))).toBe(false);
  });
});

describe("OciContainerSandbox fails closed", () => {
  it("without docker or podman on PATH", async () => {
    const { run, calls } = fakeRunner();
    await expect(sandbox(run, { PATH: binWith() }).ensureAvailable()).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
    expect(calls).toEqual([]);
  });

  it("ignores a relative PATH entry (a docker planted in the worktree)", async () => {
    const { run } = fakeRunner();
    await expect(sandbox(run, { PATH: "bin:." }).ensureAvailable()).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
  });

  it("when the engine does not answer, or an image is missing (never pulled)", async () => {
    const bin = binWith("docker");
    const down = fakeRunner((args) => (args[0] === "version" ? failed("Cannot connect") : DEFAULT));
    await expect(sandbox(down.run, { PATH: bin }).ensureAvailable()).rejects.toThrow(/engine/u);
    const noImage = fakeRunner((args) =>
      args[0] === "image" && args.at(-1) === DEFAULT_PROXY_IMAGE
        ? failed("No such image")
        : DEFAULT,
    );
    await expect(sandbox(noImage.run, { PATH: bin }).ensureAvailable()).rejects.toThrow(
      /node:24-alpine.*not present/u,
    );
    expect(noImage.calls.some((call) => call.args[0] === "pull")).toBe(false);
  });

  it("when the proxy does not start: what was created is removed", async () => {
    const { run, calls } = fakeRunner((args) =>
      args[0] === "run" ? failed("port is already allocated") : DEFAULT,
    );
    const wt = worktree();
    await expect(
      sandbox(run, { PATH: binWith("docker") }).prepare(LAUNCH(join(wt, "app")), {
        worktreePath: wt,
        vendor: DelegatedCliKind.Claude,
        imageCommand: ["claude"],
      }),
    ).rejects.toBeInstanceOf(FactorySandboxUnavailableError);
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      "network create",
      "run --detach",
      "rm --force",
      "rm --force",
      "network rm",
      "ps --all",
      "network ls",
    ]);
  });

  it("when the worktree has no .git to mount (the runtime would create one)", async () => {
    const { run } = fakeRunner();
    const wt = scratchDir("sf-wt-");
    await expect(
      sandbox(run, { PATH: binWith("docker") }).prepare(LAUNCH(wt), {
        worktreePath: wt,
        vendor: DelegatedCliKind.Claude,
        imageCommand: ["claude"],
      }),
    ).rejects.toBeInstanceOf(FactorySandboxUnavailableError);
  });

  it("when a container is still listed after its removal, whatever the removal said", async () => {
    const { run } = fakeRunner((args) =>
      args[0] === "ps" ? ok("other\nsf-s1-cli\n") : args[0] === "rm" ? ok() : DEFAULT,
    );
    const wt = worktree();
    const prepared = await sandbox(run, { PATH: binWith("docker") }).prepare(
      LAUNCH(join(wt, "app")),
      {
        worktreePath: wt,
        vendor: DelegatedCliKind.Claude,
        imageCommand: ["claude"],
      },
    );
    await expect(prepared.teardown()).rejects.toBeInstanceOf(ContainmentError);
  });

  it("when the removal cannot be confirmed (the listing fails)", async () => {
    // a removal that "succeeds" proves nothing: "No such container" for another name, a timeout
    const { run } = fakeRunner((args) =>
      args[0] === "network" && args[1] === "ls"
        ? failed("Cannot connect to the Docker daemon")
        : args[0] === "rm"
          ? failed("Error: No such container: something-else")
          : DEFAULT,
    );
    const wt = worktree();
    const prepared = await sandbox(run, { PATH: binWith("docker") }).prepare(
      LAUNCH(join(wt, "app")),
      {
        worktreePath: wt,
        vendor: DelegatedCliKind.Claude,
        imageCommand: ["claude"],
      },
    );
    await expect(prepared.teardown()).rejects.toThrow(/cannot list/u);
  });

  it("egress through the proxy on podman (no isolated gateway to rely on)", async () => {
    const { run, calls } = fakeRunner();
    await expect(sandbox(run, { PATH: binWith("podman") }).ensureAvailable()).rejects.toThrow(
      /podman is not supported for it/u,
    );
    expect(calls).toEqual([]);
  });

  it("egress through the proxy on docker older than 28.0 (no isolated gateway)", async () => {
    const { run } = fakeRunner((args) => (args[0] === "version" ? ok("27.5.1\n") : DEFAULT));
    await expect(sandbox(run, { PATH: binWith("docker") }).ensureAvailable()).rejects.toThrow(
      /docker >= 28\.0.*27\.5\.1/u,
    );
  });

  it("reads engine versions strictly", () => {
    expect(versionAtLeast("28.0.0", [28, 0])).toBe(true);
    expect(versionAtLeast("28.1.1-rc.2", [28, 0])).toBe(true);
    expect(versionAtLeast("29.0.0", [28, 0])).toBe(true);
    expect(versionAtLeast("27.99.0", [28, 0])).toBe(false);
    expect(versionAtLeast("", [28, 0])).toBe(false);
    expect(versionAtLeast("dev", [28, 0])).toBe(false);
  });
});

describe("OciContainerSandbox runs the session in the container", () => {
  it("starts the proxy on an internal network, then runs the CLI through the runtime", async () => {
    const { run, calls } = fakeRunner();
    const bin = binWith("docker");
    const wt = worktree();
    const source = {
      PATH: `${bin}:relative`,
      HOME: "/Users/me",
      ANTHROPIC_API_KEY: "sk-secret",
      OPENAI_API_KEY: "not-for-claude",
      AWS_SECRET_ACCESS_KEY: "never",
    };
    const prepared = await sandbox(run, source).prepare(LAUNCH(join(wt, "app")), {
      worktreePath: wt,
      vendor: DelegatedCliKind.Claude,
      imageCommand: ["claude"],
    });
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      "network create",
      "run --detach",
      "network connect",
      "logs sf-s1-proxy",
      "inspect --format",
    ]);
    expect(calls[0]?.args).toEqual(
      expect.arrayContaining([
        "--internal",
        "com.docker.network.bridge.gateway_mode_ipv4=isolated",
        "com.docker.network.bridge.gateway_mode_ipv6=isolated",
      ]),
    );
    expect(calls[1]?.args).toContain(
      "--env=EGRESS_ALLOW_HOSTS=api.anthropic.com,extra.example.com",
    );
    const { launch } = prepared;
    expect(launch.command).toBe(join(bin, "docker"));
    expect(launch.stdin).toBe("the prompt");
    expect(launch.args).toContain("--env=HTTPS_PROXY=http://172.30.0.2:3128");
    expect(launch.args).toContain(`--volume=${wt}:${wt}:rw`);
    expect(launch.args.slice(launch.args.indexOf("--") + 1)).toEqual([
      "factory-cli:test",
      "claude",
      "-p",
      "--output-format",
      "stream-json",
    ]);
    // the credential reaches the runtime client by its name only, and only the vendor's own
    expect(launch.args.join(" ")).not.toContain("sk-secret");
    expect(launch.env).toEqual({ PATH: bin, HOME: "/Users/me", ANTHROPIC_API_KEY: "sk-secret" });

    await prepared.teardown();
    await prepared.teardown();
    const removals = calls.slice(5).map((call) => call.args.slice(0, 3).join(" "));
    expect(removals).toEqual([
      "rm --force sf-s1-cli",
      "rm --force sf-s1-proxy",
      "network rm sf-s1-net",
      "ps --all --no-trunc",
      "network ls --no-trunc",
    ]);
  });

  it("runs the target's own code with no network and no credential, even under egress: proxy", async () => {
    const { run, calls } = fakeRunner();
    const wt = worktree();
    const prepared = await sandbox(run, {
      PATH: binWith("docker"),
      ANTHROPIC_API_KEY: "sk-secret",
    }).prepare(
      { ...LAUNCH(join(wt, "app")), command: "/usr/local/bin/agboss", args: ["check", "--json"] },
      { worktreePath: wt, imageCommand: ["npx", "--no-install", "agboss"] },
    );
    expect(calls).toEqual([]);
    const { args, env } = prepared.launch;
    expect(args).toContain("--network=none");
    expect(args.some((arg) => arg.includes("API_KEY") || arg.includes("PROXY=http"))).toBe(false);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "factory-cli:test",
      "npx",
      "--no-install",
      "agboss",
      "check",
      "--json",
    ]);
    await prepared.teardown();
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      "rm --force",
      "ps --all",
    ]);
  });

  it("with egress none starts no proxy and gives the container no network", async () => {
    const { run, calls } = fakeRunner();
    const wt = worktree();
    const prepared = await sandbox(
      run,
      { PATH: binWith("docker") },
      {
        ...SETTINGS,
        egress: ContainerEgress.None,
      },
    ).prepare(LAUNCH(wt), {
      worktreePath: wt,
      vendor: DelegatedCliKind.Codex,
      imageCommand: ["codex"],
    });
    expect(calls).toEqual([]);
    expect(prepared.launch.args).toContain("--network=none");
    expect(prepared.launch.args).toContain("--env=OPENAI_API_KEY");
  });
});
