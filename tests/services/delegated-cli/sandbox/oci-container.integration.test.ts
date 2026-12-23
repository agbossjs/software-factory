import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ContainerEgress,
  DEFAULT_PROXY_IMAGE,
  DelegatedCliKind,
} from "../../../../src/config/factory-config.js";
import { runBounded } from "../../../../src/services/process/run-bounded.js";
import { OciContainerSandbox } from "../../../../src/services/delegated-cli/sandbox/oci-container-sandbox.js";
import { hostSandboxCommand } from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";
import { scratchDir } from "../../../support/git-fixture.js";
import { RealClock } from "../../../support/settings.js";

// Real containers: only where the CI job says so (FACTORY_CONTAINER_TESTS=1, a Linux runner with
// Docker), never on a developer's machine by accident.
const RUNTIME = process.env["FACTORY_CONTAINER_TESTS"] === "1" ? "docker" : undefined;
const IMAGE = "software-factory-probe:test";

/** Stands in for the vendor CLI inside the container: tries to break out and writes what it could do. */
const PROBE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const can = (fn) => { try { fn(); return true; } catch { return false; } };
const connectVia = (target) => new Promise((resolve) => {
  const url = new URL(process.env.HTTPS_PROXY ?? "http://0.0.0.0:1");
  const socket = net.connect(Number(url.port), url.hostname, () => socket.write("CONNECT " + target + " HTTP/1.1\r\n\r\n"));
  socket.once("data", (chunk) => { resolve(chunk.toString().split("\r\n")[0]); socket.destroy(); });
  socket.once("error", (error) => resolve("error " + error.code));
  socket.setTimeout(5000, () => { resolve("timeout"); socket.destroy(); });
});
const direct = (host, port) => new Promise((resolve) => {
  const socket = net.connect(port, host, () => { resolve(true); socket.destroy(); });
  socket.once("error", () => resolve(false));
  socket.setTimeout(5000, () => { resolve(false); socket.destroy(); });
});
(async () => {
  fs.readFileSync(0);
  const result = {
    wroteWorktree: can(() => fs.writeFileSync("written-inside.txt", "ok")),
    wroteDotGit: can(() => fs.writeFileSync(".git", "gitdir: /tmp/evil")),
    wroteRoot: can(() => fs.writeFileSync("/etc/evil", "x")),
    home: process.env.HOME,
    sawHostHome: fs.existsSync("/Users") || fs.existsSync("/home/runner"),
    credential: process.env.ANTHROPIC_API_KEY ?? null,
    other: process.env.AWS_SECRET_ACCESS_KEY ?? null,
    allowed: await connectVia("api.anthropic.com:443"),
    refused: await connectVia("example.com:443"),
    metadata: await connectVia("169.254.169.254:443"),
    directOut: await direct("1.1.1.1", 443),
    // the host's own services, through the bridge gateway or any of its addresses
    hostReached: (await Promise.all(process.argv.slice(2).map((target) => {
      const at = target.lastIndexOf(":");
      return direct(target.slice(0, at), Number(target.slice(at + 1)));
    }))).filter(Boolean).length,
    proxyEnv: process.env.HTTPS_PROXY ?? null,
  };
  fs.writeFileSync("probe.json", JSON.stringify(result));
})();
`;

/** Every address of this host a container could try to reach it on. */
function hostAddresses(network: string | undefined): string[] {
  const own = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((entry) => entry.family === "IPv4")
    .map((entry) => entry.address);
  const gateway =
    network === undefined
      ? []
      : execFileSync(
          "docker",
          ["network", "inspect", network, "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}"],
          { encoding: "utf8" },
        )
          .trim()
          .split(/\s+/u);
  return [...new Set([...own, ...gateway, "172.17.0.1"])].filter((address) => address !== "");
}

describe.skipIf(RUNTIME === undefined)("OciContainerSandbox with a real engine", () => {
  const clock = new RealClock();
  const source = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? "",
    ANTHROPIC_API_KEY: "sk-test-only",
    AWS_SECRET_ACCESS_KEY: "must-not-pass",
  };
  const sandboxOf = (id: string) =>
    new OciContainerSandbox(
      {
        image: IMAGE,
        egress: ContainerEgress.Proxy,
        allowHosts: [],
        allowPrivateAddresses: false,
        proxyImage: DEFAULT_PROXY_IMAGE,
      },
      { run: hostSandboxCommand(clock), clock, source, newId: () => id },
    );

  /** Runs the probe as `scope` says, with a listener on the host it must not reach; gives its report. */
  async function probe(id: string, vendor: DelegatedCliKind | undefined) {
    const listener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("host");
    });
    await new Promise<void>((resolve) => listener.listen(0, "0.0.0.0", resolve));
    const port = (listener.address() as AddressInfo).port;
    const worktree = scratchDir("sf-probe-wt-");
    writeFileSync(join(worktree, ".git"), "gitdir: /nowhere\n");
    const sandbox = sandboxOf(id);
    await sandbox.ensureAvailable();
    const prepared = await sandbox.prepare(
      { command: "claude", args: [], stdin: "prompt", cwd: worktree, env: {} },
      {
        worktreePath: worktree,
        imageCommand: ["claude"],
        ...(vendor === undefined ? {} : { vendor }),
      },
    );
    try {
      const targets = hostAddresses(vendor === undefined ? undefined : `sf-${id}-net`).map(
        (address) => `${address}:${String(port)}`,
      );
      const run = await runBounded(prepared.launch.command, [...prepared.launch.args, ...targets], {
        cwd: worktree,
        env: prepared.launch.env,
        timeoutMs: 120_000,
        clock,
      });
      expect(run.exitCode, run.stderr).toBe(0);
    } finally {
      await prepared.teardown();
      listener.close();
    }
    for (const kind of [
      ["ps", "-a"],
      ["network", "ls"],
    ]) {
      const left = execFileSync(
        "docker",
        [...kind, "--filter", `name=sf-${id}-`, "--format", "{{.Names}}"],
        {
          encoding: "utf8",
        },
      );
      expect(left.trim()).toBe("");
    }
    expect(readFileSync(join(worktree, ".git"), "utf8")).toBe("gitdir: /nowhere\n");
    return JSON.parse(readFileSync(join(worktree, "probe.json"), "utf8")) as Record<
      string,
      unknown
    >;
  }

  it("builds the probe image", () => {
    const context = scratchDir("sf-probe-image-");
    writeFileSync(join(context, "claude"), PROBE, { mode: 0o755 });
    writeFileSync(
      join(context, "Dockerfile"),
      "FROM node:24-alpine\nCOPY claude /usr/local/bin/claude\nRUN chmod 755 /usr/local/bin/claude\n",
    );
    execFileSync("docker", ["build", "-q", "-t", IMAGE, context], { stdio: "inherit" });
    execFileSync("docker", ["pull", "-q", DEFAULT_PROXY_IMAGE], { stdio: "inherit" });
  });

  it("contains a vendor session: worktree only, .git read-only, no HOME, egress only to the model API, never the host", async () => {
    expect(await probe("it1", DelegatedCliKind.Claude)).toMatchObject({
      wroteWorktree: true,
      wroteDotGit: false,
      wroteRoot: false,
      home: "/tmp/home",
      sawHostHome: false,
      credential: "sk-test-only",
      other: null,
      allowed: "HTTP/1.1 200 Connection Established",
      refused: "HTTP/1.1 403 Forbidden",
      metadata: "HTTP/1.1 403 Forbidden",
      directOut: false,
      hostReached: 0,
    });
  });

  it("runs the target's own code with no network and no credential", async () => {
    expect(await probe("it2", undefined)).toMatchObject({
      wroteWorktree: true,
      wroteDotGit: false,
      credential: null,
      other: null,
      proxyEnv: null,
      allowed: expect.stringMatching(/^error|^timeout/u) as unknown,
      directOut: false,
      hostReached: 0,
    });
  });
});
