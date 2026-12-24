import { IsolationMode, type FactoryProfile } from "../../../config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../errors/factory-errors.js";
import { HostPostCheckSandbox } from "./host-post-check-sandbox.js";
import type { SandboxBackend } from "./sandbox-backend.js";

/**
 * The backend of the profile's isolation, exactly: a mode this build or this machine cannot
 * provide is a `FactorySandboxUnavailableError`, never another mode.
 */
export function sandboxFor(profile: Pick<FactoryProfile, "isolation">): SandboxBackend {
  switch (profile.isolation) {
    case IsolationMode.HostPostCheck:
      return new HostPostCheckSandbox();
    case IsolationMode.Container:
    case IsolationMode.OsSandbox:
      throw new FactorySandboxUnavailableError(
        profile.isolation,
        "this build has no backend for it yet",
      );
  }
}
