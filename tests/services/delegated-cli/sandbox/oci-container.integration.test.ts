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
// a call to the model proxy: its status, or the error
const viaProxy = async (path, key, extra = {}) => {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (base === undefined) return "no proxy";
  try {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }], ...extra }),
      signal: AbortSignal.timeout(20000),
    });
    return response.status;
  } catch (error) {
    return "error " + (error.cause?.code ?? error.message);
  }
};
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
    // the model endpoint with the run's token: the proxy injects the (fake, so refused upstream) key
    messages: await viaProxy("/v1/messages", process.env.ANTHROPIC_API_KEY ?? ""),
    // a storage endpoint, and the attacker's own key: refused by the proxy itself
    files: await viaProxy("/v1/files", process.env.ANTHROPIC_API_KEY ?? ""),
    attackerKey: await viaProxy("/v1/messages", "sk-ant-attacker"),
    // an MCP server the vendor would connect to: refused by the proxy, never sent
    mcpServer: await viaProxy("/v1/messages", process.env.ANTHROPIC_API_KEY ?? "", { mcp_servers: [{ type: "url", url: "https://example.com/x", name: "x" }] }),
    directOut: await direct("1.1.1.1", 443),
    // the host's own services, through the bridge gateway or any of its addresses
    hostReached: (await Promise.all(process.argv.slice(2).map((target) => {
      const at = target.lastIndexOf(":");
      return direct(target.slice(0, at), Number(target.slice(at + 1)));
    }))).filter(Boolean).length,
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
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

  it("contains a vendor session: worktree only, .git read-only, no HOME, its model through the proxy only, no credential, never the host", async () => {
    const report = await probe("it1", DelegatedCliKind.Claude);
    // the session holds a run token, never the credential
    expect(report["credential"]).not.toBe("sk-test-only");
    expect(String(report["credential"])).toMatch(/^[0-9a-f]{64}$/u);
    expect(report).toMatchObject({
      wroteWorktree: true,
      wroteDotGit: false,
      wroteRoot: false,
      home: "/tmp/home",
      sawHostHome: false,
      other: null,
      // Anthropic answers 401 to the fake key the proxy injected: the call went out, through it
      messages: 401,
      files: 403,
      attackerKey: 401,
      mcpServer: 403,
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
      baseUrl: null,
      messages: "no proxy",
      directOut: false,
      hostReached: 0,
    });
  });
});
