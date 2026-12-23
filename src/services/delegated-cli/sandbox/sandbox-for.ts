import type { Clock } from "@agboss/core";
import { IsolationMode, type FactoryProfile } from "../../../config/factory-config.js";
import { FactorySandboxUnavailableError } from "../../../errors/factory-errors.js";
import { HostPostCheckSandbox } from "./host-post-check-sandbox.js";
import { OciContainerSandbox } from "./oci-container-sandbox.js";
import { OsNativeSandbox } from "./os-native-sandbox.js";
import type { SandboxBackend } from "./sandbox-backend.js";
import { hostSandboxCommand, type RunSandboxCommand } from "./sandbox-command.js";

export interface SandboxDeps {
  readonly clock: Clock;
  /** The factory's own environment: `PATH` to find the sandbox program, credentials to pass on. */
  readonly source: NodeJS.ProcessEnv;
  /** Runs the sandbox programs; default the real one (a test passes a fake). */
  readonly run?: RunSandboxCommand;
}

/**
 * The backend of the profile's isolation, exactly: a mode this build or this machine cannot
 * provide is a `FactorySandboxUnavailableError`, never another mode.
 */
export function sandboxFor(
  profile: Pick<FactoryProfile, "isolation" | "container" | "osSandbox">,
  deps: SandboxDeps,
): SandboxBackend {
  const run = deps.run ?? hostSandboxCommand(deps.clock);
  switch (profile.isolation) {
    case IsolationMode.HostPostCheck:
      return new HostPostCheckSandbox();
    case IsolationMode.Container:
      if (profile.container === undefined) {
        throw new FactorySandboxUnavailableError(
          profile.isolation,
          "the profile names no container image",
        );
      }
      return new OciContainerSandbox(profile.container, {
        run,
        clock: deps.clock,
        source: deps.source,
      });
    case IsolationMode.OsSandbox:
      return new OsNativeSandbox({
        run,
        clock: deps.clock,
        source: deps.source,
        acceptUntrackedSpawnRisk: profile.osSandbox?.acceptUntrackedSpawnRisk === true,
      });
  }
}
