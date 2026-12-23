import { describe, expect, it } from "vitest";
import {
  ContainerEgress,
  DEFAULT_PROXY_IMAGE,
  IsolationMode,
  NodeAutonomyMode,
  FACTORY_ROLES,
  DelegatedCliKind,
  type FactoryProfile,
  type RoleConfig,
} from "../../../src/config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../src/errors/factory-errors.js";
import { refuseUnfrontedVendors } from "../../../src/services/profile/sandbox-vendors.js";

const role: RoleConfig = {
  mode: NodeAutonomyMode.ControlledApi,
  model: "m",
  maxUsd: 1,
  maxTokens: 10,
  timeoutSeconds: 10,
};
const profile = (
  cli: DelegatedCliKind,
  egress = ContainerEgress.Proxy,
): Pick<FactoryProfile, "isolation" | "container" | "roles"> => ({
  isolation: IsolationMode.Container,
  container: { image: "x", egress, proxyImage: DEFAULT_PROXY_IMAGE },
  roles: {
    ...(Object.fromEntries(FACTORY_ROLES.map((name) => [name, role])) as FactoryProfile["roles"]),
    implementer: { ...role, mode: NodeAutonomyMode.DelegatedCli, delegatedCli: cli },
  },
});

describe("in a sandbox the vendor CLI never holds its credential", () => {
  it("agy, which cannot be fronted by the model proxy, stops the start", () => {
    expect(() => {
      refuseUnfrontedVendors(profile(DelegatedCliKind.Agy), { GEMINI_API_KEY: "k" });
    }).toThrow(FactorySandboxUnavailableError);
  });

  it("a vendor whose credential the factory does not hold stops the start", () => {
    expect(() => {
      refuseUnfrontedVendors(profile(DelegatedCliKind.Claude), {});
    }).toThrow(/no credential for claude/u);
    expect(() => {
      refuseUnfrontedVendors(profile(DelegatedCliKind.Codex), { CODEX_HOME: "/x" });
    }).toThrow(/OPENAI_API_KEY/u);
  });

  it("claude with a key or a token, and anything offline, start", () => {
    refuseUnfrontedVendors(profile(DelegatedCliKind.Claude), { ANTHROPIC_API_KEY: "k" });
    refuseUnfrontedVendors(profile(DelegatedCliKind.Claude), { CLAUDE_CODE_OAUTH_TOKEN: "t" });
    refuseUnfrontedVendors(profile(DelegatedCliKind.Agy, ContainerEgress.None), {});
  });
});
