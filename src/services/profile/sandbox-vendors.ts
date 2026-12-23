import {
  ContainerEgress,
  IsolationMode,
  NodeAutonomyMode,
  type FactoryProfile,
} from "../../config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../errors/factory-errors.js";
import { credentialOf, VENDOR_FRONTING } from "../delegated-cli/sandbox/vendor-access.js";

/** Whether the profile's delegated sessions reach their model through the credential-holding proxy. */
const frontedSessions = (profile: Pick<FactoryProfile, "isolation" | "container">): boolean =>
  profile.isolation === IsolationMode.OsSandbox ||
  (profile.isolation === IsolationMode.Container &&
    profile.container?.egress === ContainerEgress.Proxy);

/**
 * At start: in a sandbox the vendor CLI never holds its credential, the model proxy does. A
 * delegated role on a vendor that cannot be fronted that way (agy), or whose credential the
 * factory does not hold, stops the start (`FactorySandboxUnavailableError`).
 */
export function refuseUnfrontedVendors(
  profile: Pick<FactoryProfile, "isolation" | "container" | "roles">,
  source: NodeJS.ProcessEnv,
): void {
  if (!frontedSessions(profile)) return;
  for (const [role, config] of Object.entries(profile.roles)) {
    if (config.mode !== NodeAutonomyMode.DelegatedCli || config.delegatedCli === undefined)
      continue;
    const fronting = VENDOR_FRONTING[config.delegatedCli];
    if (fronting === undefined) {
      throw new FactorySandboxUnavailableError(
        profile.isolation,
        `roles.${role}: ${config.delegatedCli} cannot be pointed at a proxy that holds its credential, so it does not run in a sandbox (and on the host its tools cannot be restricted)`,
      );
    }
    if (credentialOf(fronting, source) === undefined) {
      throw new FactorySandboxUnavailableError(
        profile.isolation,
        `roles.${role}: no credential for ${config.delegatedCli} in the factory's environment (one of ${fronting.credentials.map((entry) => entry.variable).join(", ")}); the model proxy holds it, the sandbox never does`,
      );
    }
  }
}
