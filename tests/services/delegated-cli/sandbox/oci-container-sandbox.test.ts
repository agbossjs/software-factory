import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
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
  OWNER_LABEL,
  proxyRunArgs,
  sessionNamesOf,
  workerRunArgs,
} from "../../../../src/services/delegated-cli/sandbox/container-args.js";
import {
  caseSensitiveAt,
  OciContainerSandbox,
  versionAtLeast,
} from "../../../../src/services/delegated-cli/sandbox/oci-container-sandbox.js";
import type {
  RunSandboxCommand,
  SandboxCommandResult,
  StartSandboxProcess,
} from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";
import { scratchDir } from "../../../support/git-fixture.js";
import { RealClock } from "../../../support/settings.js";

const SETTINGS: ContainerSettings = {
  image: "factory-cli:test",
  egress: ContainerEgress.Proxy,
  proxyImage: DEFAULT_PROXY_IMAGE,
};
const TOKEN = "f".repeat(64);
const CLI_ID = `sha256:${"a".repeat(64)}`;
const PROXY_ID = `sha256:${"b".repeat(64)}`;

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
    if (args[0] === "image") {
      return Promise.resolve(ok(`${args.at(-1) === DEFAULT_PROXY_IMAGE ? PROXY_ID : CLI_ID}\n`));
    }
    if (args[0] === "inspect") return Promise.resolve(ok("172.30.0.2\n"));
    return Promise.resolve(ok());
  };
  const started: Call[] = [];
  let stops = 0;
  const start: StartSandboxProcess = (command, args, env) => {
    started.push({ command, args, env });
    return {
      firstLine: Promise.resolve('{"ready":true,"listening":3128}'),
      stop: () => {
        stops += 1;
      },
    };
  };
  return { calls, run, start, started, stops: () => stops };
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
  fake: ReturnType<typeof fakeRunner>,
  source: NodeJS.ProcessEnv,
  settings: ContainerSettings = SETTINGS,
): OciContainerSandbox =>
  new OciContainerSandbox(settings, {
    run: fake.run,
    start: fake.start,
    clock: new RealClock(),
    source,
    newId: () => "s1",
    newToken: () => TOKEN,
    owner: "host:1:start",
    caseSensitive: () => Promise.resolve(true),
  });

const claude = (wt: string) => ({
  worktreePath: wt,
  vendor: DelegatedCliKind.Claude,
  imageCommand: ["claude"],
});

describe("the session container's command line", () => {
  const names = sessionNamesOf("s1");
  const base = {
    names,
    owner: "host:1",
    image: CLI_ID,
    imageCommand: ["claude"],
    args: ["-p"],
    worktreePath: "/w/exec-1",
    dotGit: "/w/exec-1/.git",
    cwd: "/w/exec-1/app",
    user: { uid: 501, gid: 20 },
  };
  const model = {
    proxyAddress: "172.30.0.2",
    baseUrlVariable: "ANTHROPIC_BASE_URL",
    baseUrlPath: "",
    tokenVariable: "ANTHROPIC_API_KEY",
    env: { DISABLE_TELEMETRY: "1" },
  };

  it("mounts only the worktree and its .git read-only, drops every privilege, bounds its resources", () => {
    const args = workerRunArgs({ ...base, model });
    for (const flag of [
      "--rm",
      "--init",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pull=never",
      "--pids-limit=256",
      "--memory=4g",
      "--cpus=2",
      "--user=501:20",
      `--label=${OWNER_LABEL}=host:1`,
      "--network=sf-s1-net",
      "--dns=127.0.0.1",
      "--mount=type=bind,src=/w/exec-1,dst=/w/exec-1",
      "--mount=type=bind,src=/w/exec-1/.git,dst=/w/exec-1/.git,readonly",
      "--workdir=/w/exec-1/app",
      "--env=HOME=/tmp/home",
      "--env=HTTPS_PROXY=",
      "--env=NO_PROXY=*",
      "--env=ANTHROPIC_BASE_URL=http://172.30.0.2:3128",
      "--env=ANTHROPIC_API_KEY",
      "--env=DISABLE_TELEMETRY=1",
    ]) {
      expect(args).toContain(flag);
    }
    expect(
      args.filter((arg) => arg.startsWith("--mount=") || arg.startsWith("--volume")),
    ).toHaveLength(2);
    expect(args.some((arg) => /PROXY=http|--privileged|--cap-add/u.test(arg))).toBe(false);
    // the image (by id) and the CLI come after "--": nothing of the CLI's is read as a runtime option
    expect(args.slice(args.indexOf("--") + 1)).toEqual([CLI_ID, "claude", "-p"]);
  });

  it("with no model access has no network", () => {
    const args = workerRunArgs({ ...base, model: undefined });
    expect(args).toContain("--network=none");
    expect(args.some((arg) => arg.includes("BASE_URL") || arg.includes("API_KEY"))).toBe(false);
  });

  it("refuses a path a --mount cannot carry", () => {
    expect(() =>
      workerRunArgs({ ...base, worktreePath: "/w/a,dst=/etc", model: undefined }),
    ).toThrow();
  });

  it("runs the proxy hardened and attached, the token and the credential by name only", () => {
    const args = proxyRunArgs({
      names,
      owner: "host:1",
      image: PROXY_ID,
      scriptPaths: ["/src/model-proxy.ts", "/src/model-request-policy.ts"],
      flavor: "anthropic",
      model: "claude-sonnet-4-5",
      upstream: "https://api.anthropic.com",
      routes: ["POST /v1/messages"],
      auth: "x-api-key",
      memory: "768m",
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--memory=768m",
        "--interactive",
        "--rm",
        "--read-only",
        "--cap-drop=ALL",
        "--pull=never",
        "--user=65534:65534",
        "--mount=type=bind,src=/src/model-proxy.ts,dst=/proxy/model-proxy.ts,readonly",
        "--mount=type=bind,src=/src/model-request-policy.ts,dst=/proxy/model-request-policy.ts,readonly",
        "--env=MODEL_PROXY_FLAVOR=anthropic",
        "--env=MODEL_PROXY_MODEL=claude-sonnet-4-5",
        "--env=MODEL_PROXY_UPSTREAM=https://api.anthropic.com",
        "--env=MODEL_PROXY_ROUTES=POST /v1/messages",
        "--env=MODEL_PROXY_RUN_TOKEN",
        "--env=MODEL_PROXY_CREDENTIAL",
        "--env=MODEL_PROXY_EXIT_ON_STDIN_END=1",
      ]),
    );
    expect(args).not.toContain("--detach");
  });
});

describe("OciContainerSandbox fails closed", () => {
  it("without docker or podman on an absolute PATH entry", async () => {
    const fake = fakeRunner();
    await expect(sandbox(fake, { PATH: binWith() }).ensureAvailable()).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
    await expect(sandbox(fake, { PATH: "bin:." }).ensureAvailable()).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
    expect(fake.calls).toEqual([]);
  });

  it("when the engine does not answer, or an image is missing (never pulled)", async () => {
    const bin = binWith("docker");
    const down = fakeRunner((args) => (args[0] === "version" ? failed("Cannot connect") : DEFAULT));
    await expect(sandbox(down, { PATH: bin }).ensureAvailable()).rejects.toThrow(/engine/u);
    const noImage = fakeRunner((args) =>
      args[0] === "image" && args.at(-1) === DEFAULT_PROXY_IMAGE
        ? failed("No such image")
        : DEFAULT,
    );
    await expect(sandbox(noImage, { PATH: bin }).ensureAvailable()).rejects.toThrow(/not present/u);
    expect(noImage.calls.some((call) => call.args[0] === "pull")).toBe(false);
  });

  it("with the proxy on podman, or docker older than 28.0 (no isolated gateway)", async () => {
    const fake = fakeRunner();
    await expect(sandbox(fake, { PATH: binWith("podman") }).ensureAvailable()).rejects.toThrow(
      /podman is not supported for it/u,
    );
    expect(fake.calls).toEqual([]);
    const old = fakeRunner((args) => (args[0] === "version" ? ok("27.5.1\n") : DEFAULT));
    await expect(sandbox(old, { PATH: binWith("docker") }).ensureAvailable()).rejects.toThrow(
      /docker >= 28\.0.*27\.5\.1/u,
    );
  });

  it("reads engine versions strictly", () => {
    expect(versionAtLeast("28.0.0", [28, 0])).toBe(true);
    expect(versionAtLeast("28.1.1-rc.2", [28, 0])).toBe(true);
    expect(versionAtLeast("27.99.0", [28, 0])).toBe(false);
    expect(versionAtLeast("dev", [28, 0])).toBe(false);
  });

  it("when the worktree's .git is a link (a mount would follow it to any host path), or missing", async () => {
    const fake = fakeRunner();
    const linked = scratchDir("sf-wt-");
    symlinkSync(scratchDir("sf-home-"), join(linked, ".git"));
    await expect(
      sandbox(fake, { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" }).prepare(
        LAUNCH(linked),
        claude(linked),
      ),
    ).rejects.toThrow(/not a plain file or directory/u);
    const bare = scratchDir("sf-wt-");
    await expect(
      sandbox(fake, { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" }).prepare(
        LAUNCH(bare),
        claude(bare),
      ),
    ).rejects.toThrow(/no \.git/u);
    expect(fake.started).toEqual([]);
  });

  it("for a vendor that cannot be fronted, or with no credential to hold", async () => {
    const fake = fakeRunner();
    const wt = worktree();
    await expect(
      sandbox(fake, { PATH: binWith("docker"), GEMINI_API_KEY: "k" }).prepare(LAUNCH(wt), {
        worktreePath: wt,
        vendor: DelegatedCliKind.Agy,
        imageCommand: ["agy"],
      }),
    ).rejects.toThrow(/agy cannot be pointed at a proxy/u);
    await expect(
      sandbox(fake, { PATH: binWith("docker") }).prepare(LAUNCH(wt), claude(wt)),
    ).rejects.toThrow(/no credential for claude/u);
    expect(fake.started).toEqual([]);
  });

  it("when the proxy does not start: what was created is removed", async () => {
    const fake = fakeRunner();
    const start: StartSandboxProcess = () => ({
      firstLine: Promise.reject(new Error("exited (1) before it was ready")),
      stop: () => undefined,
    });
    const wt = worktree();
    const box = new OciContainerSandbox(SETTINGS, {
      run: fake.run,
      start,
      clock: new RealClock(),
      source: { PATH: binWith("docker"), ANTHROPIC_API_KEY: "sk-real" },
      newId: () => "s1",
      owner: "host:1:start",
      caseSensitive: () => Promise.resolve(true),
    });
    await expect(box.prepare(LAUNCH(join(wt, "app")), claude(wt))).rejects.toBeInstanceOf(
      FactorySandboxUnavailableError,
    );
    expect(fake.calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual(
      expect.arrayContaining([
        "network create",
        "rm --force",
        "network rm",
        "ps --all",
        "network ls",
      ]),
    );
  });

  it("when a container is still listed after its removal, or the listing fails", async () => {
    const wt = worktree();
    const still = fakeRunner((args) => (args[0] === "ps" ? ok("other\nsf-s1-cli\n") : DEFAULT));
    const prepared = await sandbox(still, {
      PATH: binWith("docker"),
      ANTHROPIC_API_KEY: "k",
    }).prepare(LAUNCH(join(wt, "app")), claude(wt));
    await expect(prepared.teardown()).rejects.toBeInstanceOf(ContainmentError);
    const blind = fakeRunner((args) =>
      args[0] === "network" && args[1] === "ls" ? failed("Cannot connect") : DEFAULT,
    );
    const again = await sandbox(blind, { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" }).prepare(
      LAUNCH(join(wt, "app")),
      claude(wt),
    );
    await expect(again.teardown()).rejects.toThrow(/cannot list/u);
  });
});

describe("OciContainerSandbox runs the session in the container", () => {
  it("never puts the credential in the session container: the proxy holds it, the session a token", async () => {
    const fake = fakeRunner();
    const bin = binWith("docker");
    const wt = worktree();
    const source = {
      PATH: `${bin}:relative`,
      HOME: "/Users/me",
      ANTHROPIC_API_KEY: "sk-real-key",
      OPENAI_API_KEY: "not-for-claude",
      AWS_SECRET_ACCESS_KEY: "aws-secret-value",
    };
    const prepared = await sandbox(fake, source).prepare(LAUNCH(join(wt, "app")), claude(wt));
    expect(fake.calls.find((call) => call.args[1] === "create")?.args).toEqual(
      expect.arrayContaining([
        "--internal",
        "com.docker.network.bridge.gateway_mode_ipv4=isolated",
        "com.docker.network.bridge.gateway_mode_ipv6=isolated",
      ]),
    );
    // the proxy: the real credential and the token by name, in its client's environment only
    expect(fake.started).toHaveLength(1);
    const proxy = fake.started[0];
    expect(proxy?.args.join(" ")).not.toContain("sk-real-key");
    expect(proxy?.env).toMatchObject({
      MODEL_PROXY_CREDENTIAL: "sk-real-key",
      MODEL_PROXY_RUN_TOKEN: TOKEN,
    });
    expect(proxy?.args).toContain(PROXY_ID);
    // the session: the proxy's address and the token, nothing else
    const { launch } = prepared;
    expect(launch.command).toBe(join(bin, "docker"));
    expect(launch.args).toContain("--env=ANTHROPIC_BASE_URL=http://172.30.0.2:3128");
    expect(launch.args.join(" ")).not.toMatch(/sk-real-key|aws-secret-value|not-for-claude/u);
    expect(launch.env).toEqual({ PATH: bin, HOME: "/Users/me", ANTHROPIC_API_KEY: TOKEN });
    expect(launch.args.slice(launch.args.indexOf("--") + 1)).toEqual([
      CLI_ID,
      "claude",
      "-p",
      "--output-format",
      "stream-json",
    ]);

    await prepared.teardown();
    await prepared.teardown();
    expect(fake.stops()).toBe(1);
    const removals = fake.calls.map((call) => call.args.slice(0, 3).join(" ")).slice(-5);
    expect(removals).toEqual([
      "rm --force sf-s1-cli",
      "rm --force sf-s1-proxy",
      "network rm sf-s1-net",
      "ps --all --no-trunc",
      "network ls --no-trunc",
    ]);
  });

  it("pins the proxy to the session's exact model, and not to an alias", async () => {
    const fake = fakeRunner();
    const wt = worktree();
    const env = { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" };
    await sandbox(fake, env).prepare(LAUNCH(join(wt, "app")), {
      ...claude(wt),
      model: "claude-sonnet-4-5",
    });
    expect(fake.started[0]?.args).toContain("--env=MODEL_PROXY_MODEL=claude-sonnet-4-5");
    const alias = fakeRunner();
    await sandbox(alias, env).prepare(LAUNCH(join(wt, "app")), { ...claude(wt), model: "sonnet" });
    expect(alias.started[0]?.args.some((arg) => arg.startsWith("--env=MODEL_PROXY_MODEL"))).toBe(
      false,
    );
  });

  it("runs the target's own code with no network and no credential", async () => {
    const fake = fakeRunner();
    const wt = worktree();
    const prepared = await sandbox(fake, {
      PATH: binWith("docker"),
      ANTHROPIC_API_KEY: "sk-real",
    }).prepare(
      { ...LAUNCH(join(wt, "app")), command: "/usr/local/bin/agboss", args: ["check", "--json"] },
      { worktreePath: wt, imageCommand: ["npx", "--no-install", "agboss"] },
    );
    expect(fake.started).toEqual([]);
    const { args, env } = prepared.launch;
    expect(args).toContain("--network=none");
    expect(args.some((arg) => arg.includes("API_KEY") || arg.includes("BASE_URL"))).toBe(false);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      CLI_ID,
      "npx",
      "--no-install",
      "agboss",
      "check",
      "--json",
    ]);
  });

  it("with egress none starts no proxy and gives the session no network", async () => {
    const fake = fakeRunner();
    const wt = worktree();
    const prepared = await sandbox(
      fake,
      { PATH: binWith("docker") },
      { ...SETTINGS, egress: ContainerEgress.None },
    ).prepare(LAUNCH(wt), {
      worktreePath: wt,
      vendor: DelegatedCliKind.Codex,
      imageCommand: ["codex"],
    });
    expect(fake.started).toEqual([]);
    expect(prepared.launch.args).toContain("--network=none");
  });
});

describe("leftovers of a factory that is gone", () => {
  const MY_START = "Mon_Dec_23_16-00-00_2026";
  /** `ps -o lstart= -p <pid>`: this process started at MY_START, pid 4242 at another time, others gone. */
  const lstart = (args: readonly string[]): SandboxCommandResult | undefined => {
    if (args[0] !== "-o" || args[1] !== "lstart=") return undefined;
    const pid = Number(args[3]);
    if (pid === process.pid) return ok("Mon Dec 23 16:00:00 2026\n");
    if (pid === 4242) return ok("Tue Dec 24 09:00:00 2026\n");
    return failed("");
  };

  it("are removed before a run: a gone pid, a pid another process now holds; this factory's own and other hosts' stay", async () => {
    const me = `${hostname()}:${String(process.pid)}:${MY_START}`;
    const gone = `${hostname()}:999999:${MY_START}`;
    const reused = `${hostname()}:4242:${MY_START}`;
    const fake = fakeRunner((args) => {
      const asked = lstart(args);
      if (asked !== undefined) return asked;
      if (args[0] === "ps" && args.includes("--filter")) {
        return ok(
          `sf-old-cli\t${gone}\nsf-mine-cli\t${me}\nsf-reused-cli\t${reused}\nsf-far-cli\tother-host:1:x\n`,
        );
      }
      if (args[0] === "network" && args[1] === "ls" && args.includes("--filter")) {
        return ok(`sf-old-net\t${gone}\n`);
      }
      return DEFAULT;
    });
    await sandbox(fake, { PATH: binWith("docker") }).ensureAvailable();
    const removed = fake.calls
      .filter((call) => call.args[0] === "rm" || call.args[1] === "rm")
      .map((call) => call.args.join(" "));
    expect(removed).toEqual([
      "rm --force sf-old-cli",
      "rm --force sf-reused-cli",
      "network rm sf-old-net",
    ]);
  });

  it("a label whose start time was unknown is never taken for a gone factory", async () => {
    const fake = fakeRunner((args) => {
      const asked = lstart(args);
      if (asked !== undefined) return asked;
      if (args[0] === "ps" && args.includes("--filter")) {
        return ok(`sf-unknown-cli\t${hostname()}:${String(process.pid)}:unknown\n`);
      }
      return DEFAULT;
    });
    await sandbox(fake, { PATH: binWith("docker") }).ensureAvailable();
    expect(fake.calls.filter((call) => call.args[0] === "rm")).toEqual([]);
  });

  it("no container starts when this factory's own start time cannot be read", async () => {
    const fake = fakeRunner((args) =>
      args[0] === "-o" && args[1] === "lstart=" ? failed("") : DEFAULT,
    );
    const wt = worktree();
    const box = new OciContainerSandbox(SETTINGS, {
      run: fake.run,
      start: fake.start,
      clock: new RealClock(),
      source: { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" },
      caseSensitive: () => Promise.resolve(true),
    });
    const refused = await box.prepare(LAUNCH(join(wt, "app")), claude(wt)).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(FactorySandboxUnavailableError);
    expect(String(refused)).toContain("start time");
    expect(fake.started).toEqual([]);
  });

  it("one that cannot be removed refuses the run", async () => {
    const fake = fakeRunner((args) => {
      const asked = lstart(args);
      if (asked !== undefined) return asked;
      if (args[0] === "ps" && args.includes("--filter")) {
        return ok(`sf-old-cli\t${hostname()}:999999:${MY_START}\n`);
      }
      if (args[0] === "rm") return failed("permission denied");
      return DEFAULT;
    });
    await expect(
      sandbox(fake, { PATH: binWith("docker") }).ensureAvailable(),
    ).rejects.toBeInstanceOf(ContainmentError);
  });
});

describe("a worktree on a file system that folds case", () => {
  it("is refused: .GIT would reach the read-only .git through the writable worktree", async () => {
    const fake = fakeRunner();
    const wt = worktree();
    const box = new OciContainerSandbox(SETTINGS, {
      run: fake.run,
      start: fake.start,
      clock: new RealClock(),
      source: { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" },
      caseSensitive: () => Promise.resolve(false),
    });
    await expect(box.prepare(LAUNCH(join(wt, "app")), claude(wt))).rejects.toThrow(/letter case/u);
    expect(fake.started).toEqual([]);
  });

  it("is found by a probe on disk", async () => {
    const dir = scratchDir("sf-case-");
    const sensitive = await caseSensitiveAt(dir);
    writeFileSync(join(dir, "A"), "");
    expect(sensitive).toBe(!existsSync(join(dir, "a")));
  });
});

describe("the credential-holding proxy never outlives a run that did not start", () => {
  it("a worker image that is missing refuses the run before the proxy starts", async () => {
    const fake = fakeRunner((args) =>
      args[0] === "image" && args.at(-1) === "factory-cli:test" ? failed("No such image") : DEFAULT,
    );
    const wt = worktree();
    await expect(
      sandbox(fake, { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" }).prepare(
        LAUNCH(join(wt, "app")),
        claude(wt),
      ),
    ).rejects.toThrow(/not present/u);
    expect(fake.started).toEqual([]);
  });

  it("a failure after the proxy started stops it and removes everything before the error surfaces", async () => {
    const fake = fakeRunner((args) =>
      args[0] === "network" && args[1] === "connect" ? failed("boom") : DEFAULT,
    );
    const wt = worktree();
    await expect(
      sandbox(fake, { PATH: binWith("docker"), ANTHROPIC_API_KEY: "k" }).prepare(
        LAUNCH(join(wt, "app")),
        claude(wt),
      ),
    ).rejects.toThrow(/cannot attach the model proxy/u);
    expect(fake.started).toHaveLength(1);
    expect(fake.stops()).toBe(1);
    const after = fake.calls.map((call) => call.args.slice(0, 2).join(" "));
    expect(after.slice(after.indexOf("network connect") + 1)).toEqual([
      "rm --force",
      "rm --force",
      "network rm",
      "ps --all",
      "network ls",
    ]);
  });
});
