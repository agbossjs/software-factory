import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  DelegatedCliKind,
  FACTORY_ROLES,
  ContainerEgress,
  DEFAULT_PROXY_IMAGE,
  DEFAULT_PROXY_MEMORY,
  IsolationMode,
  NodeAutonomyMode,
} from "../../src/config/factory-config.js";
import { profileFromYaml } from "../../src/config/profile-file.js";
import { usesSubscriptionCli, validateProfile } from "../../src/config/validate-profile.js";
import {
  InvalidProfileError,
  VendorTermsNotAcknowledgedError,
} from "../../src/errors/factory-errors.js";

const ROOT = join(import.meta.dirname, "../..");
const PROFILES = [
  "claude-cli",
  "codex-cli",
  "agy-cli",
  "anthropic-api",
  "gemini-api",
  "openrouter-api",
] as const;
const textOf = (name: string): string =>
  readFileSync(join(ROOT, "profiles", `${name}.profile.yaml`), "utf8");

const role = { mode: "controlled-api", model: "m", maxUsd: 1, maxTokens: 100, timeoutSeconds: 60 };
const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "p",
  container: { image: "factory-cli:1" },
  roles: Object.fromEntries(FACTORY_ROLES.map((r) => [r, { ...role, model: `${r}-model` }])),
  ...over,
});
const withRole = (name: string, patch: Record<string, unknown>): Record<string, unknown> => {
  const profile = base();
  return { ...profile, roles: { ...(profile["roles"] as object), [name]: { ...role, ...patch } } };
};
const issuesOf = (raw: unknown): readonly string[] => {
  try {
    validateProfile(raw);
  } catch (error) {
    if (error instanceof InvalidProfileError) return error.issues;
    throw error;
  }
  return [];
};

describe("the shipped profiles", () => {
  it("are exactly the six of the epic, each valid under its own name", () => {
    expect(readdirSync(join(ROOT, "profiles")).sort()).toEqual(
      PROFILES.map((name) => `${name}.profile.yaml`).sort(),
    );
    for (const name of PROFILES) {
      const raw = parse(textOf(name)) as Record<string, unknown>;
      // a subscription profile ships with the flag off: the user turns it on, knowing why
      const profile = profileFromYaml(
        name,
        textOf(name).replace(
          "acknowledgeVendorTermsRisk: false",
          "acknowledgeVendorTermsRisk: true",
        ),
      );
      expect(profile.name).toBe(raw["name"]);
      expect(Object.keys(profile.roles)).toEqual([...FACTORY_ROLES]);
    }
  });

  it.each(["claude-cli", "agy-cli"])(
    "%s does not start until the vendor terms are acknowledged",
    (name) => {
      expect(() => profileFromYaml(name, textOf(name))).toThrow(VendorTermsNotAcknowledgedError);
    },
  );

  it("the API profiles need no acknowledgement and use no subscription CLI", () => {
    for (const name of ["anthropic-api", "gemini-api", "openrouter-api"]) {
      const profile = profileFromYaml(name, textOf(name));
      expect(usesSubscriptionCli(profile)).toBe(false);
      expect(
        Object.values(profile.roles).every((r) => r.mode === NodeAutonomyMode.ControlledApi),
      ).toBe(true);
    }
  });

  it("agy runs only as a delegated session", () => {
    const profile = profileFromYaml(
      "agy-cli",
      textOf("agy-cli").replace(
        "acknowledgeVendorTermsRisk: false",
        "acknowledgeVendorTermsRisk: true",
      ),
    );
    expect(
      Object.values(profile.roles).every(
        (r) => r.mode === NodeAutonomyMode.DelegatedCli && r.delegatedCli === DelegatedCliKind.Agy,
      ),
    ).toBe(true);
  });

  it("the AGBoss overlay of a profile gives the implementer agent the model its factory profile gives the role, when that role is controlled", () => {
    for (const name of PROFILES) {
      const overlayPath = join(ROOT, "src/config", `${name}.config.yaml`);
      const overlay = parse(readFileSync(overlayPath, "utf8")) as {
        workflows?: {
          "coding-task-workflow": { agents: { "implementer-agent": { model: string } } };
        };
      };
      const profile = profileFromYaml(
        name,
        textOf(name).replace(
          "acknowledgeVendorTermsRisk: false",
          "acknowledgeVendorTermsRisk: true",
        ),
      );
      if (profile.roles.implementer.mode === NodeAutonomyMode.DelegatedCli) continue;
      expect(
        overlay.workflows?.["coding-task-workflow"].agents["implementer-agent"].model,
        name,
      ).toBe(profile.roles.implementer.model);
    }
  });

  it("the roles of one profile never share an identity between the implementer and the acceptance reviewer", () => {
    for (const name of PROFILES) {
      const profile = profileFromYaml(
        name,
        textOf(name).replace(
          "acknowledgeVendorTermsRisk: false",
          "acknowledgeVendorTermsRisk: true",
        ),
      );
      const { implementer, acceptanceReviewer } = profile.roles;
      expect([implementer.mode, implementer.delegatedCli, implementer.model]).not.toEqual([
        acceptanceReviewer.mode,
        acceptanceReviewer.delegatedCli,
        acceptanceReviewer.model,
      ]);
    }
  });
});

describe("the container settings of a profile", () => {
  const delegated = (over: Record<string, unknown>): Record<string, unknown> => ({
    ...withRole("implementer", { mode: "delegated-cli", delegatedCli: "claude", model: "sonnet" }),
    acknowledgeVendorTermsRisk: true,
    ...over,
  });

  it("are required under the default isolation (the target's code runs there), and defaulted strictly", () => {
    expect(issuesOf(delegated({ container: undefined }))).toContain(
      "container must be a mapping with at least an image",
    );
    expect(issuesOf(base({ container: undefined }))).toContain(
      "container must be a mapping with at least an image",
    );
    const profile = validateProfile(delegated({ container: { image: "factory-cli:1" } }));
    expect(profile.isolation).toBe(IsolationMode.Container);
    expect(profile.container).toEqual({
      image: "factory-cli:1",
      egress: ContainerEgress.Proxy,
      proxyImage: DEFAULT_PROXY_IMAGE,
      proxyMemory: DEFAULT_PROXY_MEMORY,
    });
    expect(DEFAULT_PROXY_MEMORY).toBe("512m");
    expect(
      validateProfile(delegated({ container: { image: "factory-cli:1", proxyMemory: "1g" } }))
        .container?.proxyMemory,
    ).toBe("1g");
    expect(
      issuesOf(delegated({ container: { image: "factory-cli:1", proxyMemory: "lots" } })),
    ).toContain('container.proxyMemory must be a size like "512m" or "1g"');
  });

  it("take the offline mode as written", () => {
    const profile = validateProfile(
      delegated({
        container: {
          image: "factory-cli:1",
          runtime: "podman",
          egress: "none",
        },
      }),
    );
    expect(profile.container).toMatchObject({
      runtime: "podman",
      egress: ContainerEgress.None,
    });
  });

  it.each([
    [
      { image: "--privileged" },
      "container.image must be an image reference (the image that holds the vendor CLI)",
    ],
    [
      { image: "a b" },
      "container.image must be an image reference (the image that holds the vendor CLI)",
    ],
    [{ image: "x", egress: "open" }, "container.egress must be one of proxy, none"],
    [{ image: "x", runtime: "lxc" }, "container.runtime must be one of docker, podman"],
    [{ image: "x", mounts: ["/"] }, "container.mounts is not a container setting"],
    [{ image: "x", allowHosts: ["a.test"] }, "container.allowHosts is not a container setting"],
  ])("refuse %j", (container, issue) => {
    expect(issuesOf(delegated({ container }))).toContain(issue);
  });

  it("are refused under another isolation", () => {
    expect(
      issuesOf(delegated({ isolation: "host-post-check", container: { image: "x" } })),
    ).toContain("container is only for isolation: container");
  });
});

describe("a CLI that cannot be held to a list of tools", () => {
  it.each(["codex", "agy"])("%s is refused on the host, taken in a sandbox", (cli) => {
    const profile = {
      ...withRole("implementer", { mode: "delegated-cli", delegatedCli: cli, model: "default" }),
      acknowledgeVendorTermsRisk: true,
    };
    expect(issuesOf({ ...profile, isolation: "host-post-check", container: undefined })).toContain(
      `roles.implementer: ${cli} cannot be held to a list of tools on the host; isolation: host-post-check refuses it (use container or os-sandbox)`,
    );
    expect(issuesOf({ ...profile, isolation: "os-sandbox", container: undefined })).toEqual([]);
    expect(issuesOf(profile)).toEqual([]);
  });

  it("claude is taken on the host", () => {
    const profile = {
      ...withRole("implementer", {
        mode: "delegated-cli",
        delegatedCli: "claude",
        model: "sonnet",
      }),
      acknowledgeVendorTermsRisk: true,
      isolation: "host-post-check",
      container: undefined,
    };
    expect(issuesOf(profile)).toEqual([]);
  });
});

describe("the OS sandbox settings of a profile", () => {
  const os = (osSandbox: unknown, isolation = "os-sandbox"): Record<string, unknown> =>
    base({ isolation, container: undefined, osSandbox });

  it("take the macOS untracked-spawn acknowledgement, off unless said", () => {
    expect(validateProfile(os({ acceptUntrackedSpawnRisk: true })).osSandbox).toEqual({
      acceptUntrackedSpawnRisk: true,
    });
    expect(validateProfile(os({})).osSandbox).toEqual({ acceptUntrackedSpawnRisk: false });
    expect(validateProfile(os(undefined)).osSandbox).toBeUndefined();
  });

  it.each([
    [
      { acceptUntrackedSpawnRisk: "yes" },
      "os-sandbox",
      "osSandbox.acceptUntrackedSpawnRisk must be true or false",
    ],
    [{ trackHarder: true }, "os-sandbox", "osSandbox.trackHarder is not an OS sandbox setting"],
    ["on", "os-sandbox", "osSandbox must be a mapping"],
    [
      { acceptUntrackedSpawnRisk: true },
      "host-post-check",
      "osSandbox is only for isolation: os-sandbox",
    ],
  ])("refuse %j under %s", (osSandbox, isolation, issue) => {
    expect(issuesOf(os(osSandbox, isolation))).toContain(issue);
  });
});

describe("validateProfile", () => {
  it.each(Object.values(IsolationMode))("takes the isolation %s as written", (isolation) => {
    const container = isolation === IsolationMode.Container ? { image: "x" } : undefined;
    expect(validateProfile(base({ isolation, container })).isolation).toBe(isolation);
  });

  it("takes a complete profile and defaults only the concurrency and the isolation", () => {
    const profile = validateProfile(base());
    expect(profile.concurrency).toBe("serial-per-repo");
    // a profile that says nothing gets the strongest cage, never the host
    expect(profile.isolation).toBe(IsolationMode.Container);
    expect(profile.acknowledgeVendorTermsRisk).toBe(false);
    expect(profile.roles.planner.model).toBe("planner-model");
  });

  it.each([
    ["not a mapping", "text", "the profile is not a mapping"],
    ["an empty name", base({ name: " " }), "name is empty"],
    ["a role missing", { name: "p", roles: { planner: role } }, "roles.implementer is missing"],
    ["no roles", { name: "p" }, "roles is missing"],
    [
      "an unknown role",
      { ...base(), roles: { ...(base()["roles"] as object), janitor: role } },
      "roles.janitor is not a role",
    ],
    [
      "an unknown mode",
      withRole("planner", { mode: "autopilot" }),
      "roles.planner.mode is not a node mode",
    ],
    ["no model", withRole("planner", { model: "" }), "roles.planner.model is empty"],
    [
      "an unknown isolation",
      base({ isolation: "none" }),
      "isolation must be one of container, os-sandbox, host-post-check",
    ],
    [
      "an isolation of the wrong case",
      base({ isolation: "Container" }),
      "isolation must be one of container, os-sandbox, host-post-check",
    ],
    [
      "a zero USD ceiling",
      withRole("planner", { maxUsd: 0 }),
      "roles.planner.maxUsd must be a positive number",
    ],
    [
      "a fractional token ceiling",
      withRole("planner", { maxTokens: 1.5 }),
      "roles.planner.maxTokens must be a positive integer",
    ],
    [
      "a negative timeout",
      withRole("planner", { timeoutSeconds: -1 }),
      "roles.planner.timeoutSeconds must be a positive number",
    ],
    [
      "a delegated node without its CLI",
      withRole("planner", { mode: "delegated-cli" }),
      "roles.planner.delegatedCli is required for mode delegated-cli",
    ],
    [
      "a CLI on a controlled node",
      withRole("planner", { delegatedCli: "codex" }),
      "roles.planner.delegatedCli is only for mode delegated-cli",
    ],
    [
      "an unknown CLI",
      withRole("planner", { mode: "delegated-cli", delegatedCli: "vim" }),
      "roles.planner.delegatedCli is not a known CLI",
    ],
    [
      "agy as a controlled-cli model",
      withRole("planner", { mode: "controlled-cli", model: "agy-cli/default" }),
      "roles.planner: agy has no tools-off flag, controlled-cli refuses it (use delegated-cli)",
    ],
    ["an unknown strategy", base({ concurrency: "yolo" }), "concurrency is not a known strategy"],
    [
      "a flag that is no boolean",
      base({ acknowledgeVendorTermsRisk: "yes" }),
      "acknowledgeVendorTermsRisk must be true or false",
    ],
    [
      "a stall that is no number",
      withRole("planner", { stallSeconds: "soon" }),
      "roles.planner.stallSeconds must be a positive number",
    ],
  ])("refuses %s", (_name, raw, issue) => {
    expect(issuesOf(raw)).toContain(issue);
  });

  it("refuses an acceptance reviewer that is the implementer's identity, and accepts a different one", () => {
    const same = {
      ...base(),
      roles: {
        ...(base()["roles"] as object),
        implementer: { ...role, model: "x" },
        acceptanceReviewer: { ...role, model: "x" },
      },
    };
    expect(issuesOf(same)).toContain(
      "acceptanceReviewer runs as the same session identity as implementer (separation of duties)",
    );
    const differentModel = {
      ...same,
      roles: { ...(same["roles"] as object), acceptanceReviewer: { ...role, model: "y" } },
    };
    expect(issuesOf(differentModel)).toEqual([]);
    const differentMode = {
      ...same,
      roles: {
        ...(same["roles"] as object),
        acceptanceReviewer: { ...role, model: "x", mode: "controlled-cli" },
      },
    };
    expect(issuesOf(differentMode)).toEqual([]);
  });

  it("tells every problem at once", () => {
    expect(issuesOf({ name: "", roles: {} }).length).toBeGreaterThan(5);
  });

  it.each([
    [{ mode: "delegated-cli", delegatedCli: "claude" }],
    [{ mode: "delegated-cli", delegatedCli: "agy" }],
    [{ mode: "controlled-cli", model: "claude-cli/sonnet" }],
    [{ mode: "controlled-cli", model: "gemini-cli/x" }],
  ])("fails fast without acknowledgeVendorTermsRisk for %j, and starts with it", (patch) => {
    expect(() => validateProfile(withRole("planner", patch))).toThrow(
      VendorTermsNotAcknowledgedError,
    );
    expect(
      validateProfile({ ...withRole("planner", patch), acknowledgeVendorTermsRisk: true })
        .acknowledgeVendorTermsRisk,
    ).toBe(true);
  });

  it("needs no acknowledgement for codex", () => {
    expect(() =>
      validateProfile(withRole("planner", { mode: "delegated-cli", delegatedCli: "codex" })),
    ).not.toThrow();
  });
});

describe("profileFromYaml", () => {
  it("refuses a file that is not YAML and a file whose name is not its name", () => {
    expect(() => profileFromYaml("p", "a: [")).toThrow(InvalidProfileError);
    expect(() => profileFromYaml("other", textOf("anthropic-api"))).toThrow(
      /says its name is "anthropic-api"/u,
    );
  });
});
