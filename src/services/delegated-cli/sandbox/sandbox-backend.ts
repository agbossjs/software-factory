import type { DelegatedCliKind, IsolationMode } from "../../../config/factory-config.js";
import type { CliLaunch } from "../cli-launch.js";

/**
 * What one sandboxed run may reach. Two kinds of run go through a sandbox: the vendor CLI's
 * session (`vendor` set: it may reach that vendor's model API with that vendor's credential), and
 * every later run of the project's own code — `agboss check`, `npm test` — which the session may
 * have written (`vendor` unset: no network, no credential at all).
 */
export interface SandboxScope {
  /** The execution's worktree: the only path the run may write. */
  readonly worktreePath: string;
  /** The vendor whose model API the run may reach; unset: no network and no credential. */
  readonly vendor?: DelegatedCliKind;
  /** The session's model as the profile names it: an exact id pins the model proxy to it. */
  readonly model?: string;
  /**
   * The command line, by name, inside a container image (the host's executable path means
   * nothing there): `["claude"]`, `["npx", "--no-install", "agboss"]`, `["npm"]`. The launch's
   * arguments follow it.
   */
  readonly imageCommand: readonly string[];
}

/** A launch ready to run inside a sandbox, and how to end whatever the sandbox started. */
export interface SandboxedLaunch {
  readonly launch: CliLaunch;
  /**
   * Ends everything the sandbox started for the session (a container, a process tree outside the
   * session's group). Called once the session ended, whatever way; safe to call again.
   */
  readonly teardown: () => Promise<void>;
}

/**
 * One way to run a delegated session (`IsolationMode`). A backend never weakens itself: when its
 * program is missing or does not work, `ensureAvailable` throws `FactorySandboxUnavailableError`
 * and the session does not start — there is no fallback to a weaker mode.
 */
export interface SandboxBackend {
  readonly mode: IsolationMode;
  /** Throws `FactorySandboxUnavailableError` when this backend cannot run here. */
  ensureAvailable(): Promise<void>;
  /** The vendor CLI's launch, wrapped to run inside this backend's sandbox. */
  prepare(launch: CliLaunch, scope: SandboxScope): Promise<SandboxedLaunch>;
}
