import { IsolationMode } from "../../../config/factory-config.js";
import type { CliLaunch } from "../cli-launch.js";
import type { SandboxBackend, SandboxedLaunch } from "./sandbox-backend.js";

/** The log code of every start and session that runs without a sandbox. */
export const UNISOLATED_HOST_MODE = "factory.unisolated-host-mode";

/**
 * `IsolationMode.HostPostCheck`: no sandbox. The CLI runs on the host as the factory's user and
 * can read whatever that user can read while it runs; the cage only checks the worktree, the git
 * metadata and the processes left behind afterwards (and reverts or fails closed). An explicit
 * opt-out for local development: the profile must say `isolation: host-post-check`.
 */
export class HostPostCheckSandbox implements SandboxBackend {
  readonly mode = IsolationMode.HostPostCheck;

  ensureAvailable(): Promise<void> {
    return Promise.resolve();
  }

  prepare(launch: CliLaunch): Promise<SandboxedLaunch> {
    return Promise.resolve({ launch, teardown: () => Promise.resolve() });
  }
}
