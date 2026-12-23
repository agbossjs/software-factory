import { describe, expect, it } from "vitest";
import { RealClock } from "../../../support/settings.js";
import { startLocalModelProxy } from "../../../../src/services/delegated-cli/sandbox/local-model-proxy.js";

const SETTINGS = {
  upstream: "https://api.anthropic.com",
  routes: ["POST /v1/messages"],
  runToken: "t".repeat(64),
  auth: "x-api-key" as const,
  credential: "sk-real-key",
  flavor: "anthropic" as const,
};

describe("the os-sandbox model proxy", () => {
  it("runs in a child process with a heap of its own: running out of memory kills it, not the factory", async () => {
    const proxy = await startLocalModelProxy(SETTINGS, { port: 0 }, new RealClock());
    try {
      expect(proxy.pid).toBeGreaterThan(0);
      expect(proxy.pid).not.toBe(process.pid);
      expect(proxy.execArgv.some((arg) => arg.startsWith("--max-old-space-size="))).toBe(true);
      const refused = await fetch(`http://127.0.0.1:${String(proxy.port)}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "wrong", "content-type": "application/json" },
        body: "{}",
      });
      expect(refused.status).toBe(401);
    } finally {
      await proxy.close();
    }
    expect(() => process.kill(proxy.pid, 0)).toThrow();
  });
});
