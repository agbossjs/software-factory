/** Why a factory operation failed; every variant has a stable `code` a test or a log can match. */
export abstract class FactoryErrorBase extends Error {
  abstract readonly code: string;
}

/** A profile file or a node configuration that does not hold together. */
export class InvalidProfileError extends FactoryErrorBase {
  readonly code = "factory.invalid-profile";
  constructor(readonly issues: readonly string[]) {
    super(`invalid factory profile: ${issues.join("; ")}`);
  }
}

/** A subscription-CLI profile without `acknowledgeVendorTermsRisk: true`. */
export class VendorTermsNotAcknowledgedError extends FactoryErrorBase {
  readonly code = "factory.vendor-terms-not-acknowledged";
  constructor(readonly profile: string) {
    super(
      `profile "${profile}" runs a vendor CLI on a subscription: set acknowledgeVendorTermsRisk: true to say you read the vendor's terms`,
    );
  }
}

/** A project target the factory refuses before it touches anything. */
export class InvalidTargetError extends FactoryErrorBase {
  readonly code = "factory.invalid-target";
  constructor(readonly reason: string) {
    super(`invalid project target: ${reason}`);
  }
}

/** The execution's worktree is gone: a step that needed it (a retry after its removal) cannot run. */
export class WorktreeGoneError extends FactoryErrorBase {
  readonly code = "factory.worktree-gone";
  constructor(readonly worktreePath: string) {
    super(
      `the worktree ${worktreePath} is gone: it was removed after its result was made — if that result was not recorded, the session's work is lost`,
    );
  }
}

/** A path outside what a node may touch. */
export class PathOutsideJailError extends FactoryErrorBase {
  readonly code = "factory.path-outside-jail";
  constructor(readonly path: string) {
    super(`path "${path}" is outside the worktree's allowed area`);
  }
}

/** A delegated session changed something it may not; the worktree was reverted. */
export class BoundaryViolationError extends FactoryErrorBase {
  readonly code = "factory.boundary-violation";
  constructor(
    readonly paths: readonly string[],
    readonly digest?: unknown,
  ) {
    super(`delegated session touched forbidden paths: ${paths.join(", ")}`);
  }
}

/** An edit whose text is missing or ambiguous. */
export class EditNotApplicableError extends FactoryErrorBase {
  readonly code = "factory.edit-not-applicable";
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`cannot edit "${path}": ${reason}`);
  }
}

/** A file bigger than a node may read or write in one call. */
export class FileTooLargeError extends FactoryErrorBase {
  readonly code = "factory.file-too-large";
  constructor(
    readonly path: string,
    readonly limitBytes: number,
  ) {
    super(`"${path}" is larger than ${String(limitBytes)} bytes`);
  }
}

/** The CLI could not be started at all. */
export class CliSpawnFailedError extends FactoryErrorBase {
  readonly code = "factory.cli-spawn-failed";
  constructor(
    readonly command: string,
    readonly reason: string,
  ) {
    super(`could not start "${command}": ${reason}`);
  }
}

/** A delegated session started in a worktree that already had changes: nothing could be told apart. */
export class DirtyWorktreeError extends FactoryErrorBase {
  readonly code = "factory.dirty-worktree";
  constructor(readonly paths: readonly string[]) {
    super(`the worktree is not clean before the session: ${paths.join(", ")}`);
  }
}

/** The cage ended a session before it finished: killed on a ceiling, a stall or a non-zero exit. */
export class SessionTerminatedError extends FactoryErrorBase {
  readonly code = "factory.session-terminated";
  constructor(
    readonly reason: string,
    readonly digest: unknown,
  ) {
    super(`delegated session ended: ${reason}`);
  }
}

/** A process still holds the worktree after the session was killed, or the check that none does could not run. */
export class ContainmentError extends FactoryErrorBase {
  readonly code = "factory.containment";
  constructor(readonly reason: string) {
    super(`the session's worktree is not contained: ${reason}`);
  }
}

/** The session ended without a valid `ExitReportDto`. */
export class MalformedCliReportError extends FactoryErrorBase {
  readonly code = "factory.malformed-cli-report";
  constructor(readonly reason: string) {
    super(`the CLI session's exit report is malformed: ${reason}`);
  }
}

/** A `agboss` subcommand the factory never runs. */
export class ForbiddenCliCommandError extends FactoryErrorBase {
  readonly code = "factory.forbidden-cli-command";
  constructor(readonly command: string) {
    super(`agboss command is not allowed for the factory: ${command}`);
  }
}

/** A mode, CLI or role combination that cannot run safely. */
export class UnsupportedModeError extends FactoryErrorBase {
  readonly code = "factory.unsupported-mode";
  constructor(readonly reason: string) {
    super(`unsupported node mode: ${reason}`);
  }
}

/**
 * The isolation the profile asks for cannot be had on this machine: its sandbox program
 * (`docker` / `podman`, `bwrap`, `sandbox-exec`) is missing or does not work. The factory never
 * runs the session with less isolation instead.
 */
export class FactorySandboxUnavailableError extends FactoryErrorBase {
  readonly code = "factory.sandbox-unavailable";
  constructor(
    readonly mode: string,
    readonly reason: string,
  ) {
    super(
      `isolation "${mode}" is not available: ${reason} (the factory does not fall back to less isolation)`,
    );
  }
}

/** A git command that failed. */
export class GitCommandError extends FactoryErrorBase {
  readonly code = "factory.git-command-failed";
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  }
}

/** No heavy-check slot became free in time. */
export class HeavySlotTimeoutError extends FactoryErrorBase {
  readonly code = "factory.heavy-slot-timeout";
  constructor(readonly key: string) {
    super(`no heavy-check slot under "${key}" became free in time`);
  }
}

/** The family, addressed the way the epic names it: `FactoryError.BoundaryViolation`. */
export const FactoryError = {
  InvalidProfile: InvalidProfileError,
  VendorTermsNotAcknowledged: VendorTermsNotAcknowledgedError,
  InvalidTarget: InvalidTargetError,
  PathOutsideJail: PathOutsideJailError,
  BoundaryViolation: BoundaryViolationError,
  EditNotApplicable: EditNotApplicableError,
  FileTooLarge: FileTooLargeError,
  CliSpawnFailed: CliSpawnFailedError,
  Containment: ContainmentError,
  SessionTerminated: SessionTerminatedError,
  DirtyWorktree: DirtyWorktreeError,
  MalformedCliReport: MalformedCliReportError,
  ForbiddenCliCommand: ForbiddenCliCommandError,
  UnsupportedMode: UnsupportedModeError,
  GitCommandFailed: GitCommandError,
  HeavySlotTimeout: HeavySlotTimeoutError,
  SandboxUnavailable: FactorySandboxUnavailableError,
} as const;
