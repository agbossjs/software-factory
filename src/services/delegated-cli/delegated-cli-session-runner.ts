import { join } from "node:path";
import {
  AllowAmbientEffects,
  Clock,
  Injectable,
  Logger,
  LogLevel,
  type InferEnv,
} from "@agboss/core";
import { ms } from "@agboss/core/units";
import {
  DelegatedCliKind,
  IsolationMode,
  SUPPORTS_HOST_TOOL_RESTRICTION,
} from "../../config/factory-config.js";
import type { ExitReportDto } from "../../dto/exit-report.dto.js";
import type { SessionDigestDto, TerminatedReason } from "../../dto/session-digest.dto.js";
import { factoryEnv } from "../../environments/factory.env.js";
import {
  BoundaryViolationError,
  ContainmentError,
  FactorySandboxUnavailableError,
  SessionTerminatedError,
  UnsupportedModeError,
} from "../../errors/factory-errors.js";
import { AgbossCliReadPort } from "../agboss-cli/agboss-cli.ports.js";
import { GitWorktreeReadPort, GitWorktreeWritePort } from "../git/git-worktree.ports.js";
import { HeavySlotService } from "../heavy-slot/heavy-slot.service.js";
import { FactoryProfileService } from "../profile/factory-profile.service.js";
import type { BoundaryPolicy } from "../workspace/boundary-policy.js";
import { openHolders } from "../process/open-holders.js";
import { launchOf } from "./cli-launch.js";
import { extractExitReport } from "./exit-report.js";
import { buildSessionPrompt } from "./prompt.js";
import type { SessionLimits } from "./session-meter.js";
import { UNISOLATED_HOST_MODE } from "./sandbox/host-post-check-sandbox.js";
import { sandboxFor } from "./sandbox/sandbox-for.js";
import { runSession, type SessionOutcome } from "./spawn-session.js";
import { parserFor } from "./stream-parsers/index.js";
import { withLiveMarker } from "../git/remove-tree.js";
import {
  insideOf,
  WorkspaceBoundaryGuard,
  writesOutside,
  type WorkspaceSnapshot,
} from "./workspace-boundary-guard.js";

export interface DelegatedSessionRequest {
  readonly cli: DelegatedCliKind;
  readonly model: string | undefined;
  /** Where the session runs; a mode that cannot be had here refuses the session, never downgrades. */
  readonly isolation: IsolationMode;
  readonly task: string;
  readonly worktreePath: string;
  /** The gitdir the factory recorded for the worktree: every git command names it. */
  readonly gitDir: string;
  /** The worktree's git metadata digest recorded when it was made: the snapshot must match it. */
  readonly metadataDigest: string;
  readonly policy: BoundaryPolicy;
  readonly limits: SessionLimits;
  readonly signal: AbortSignal;
}

/** What a session that kept inside its cage hands back. */
export interface DelegatedSessionResult {
  readonly digest: SessionDigestDto;
  readonly report: ExitReportDto;
  /** Layer 4: `agboss check --json` inside the target after the session. */
  readonly postCheck: { readonly exitCode: number; readonly ok: boolean };
}

function digestOf(
  cli: DelegatedCliKind,
  outcome: SessionOutcome,
  limits: SessionLimits,
  touched: readonly string[],
  reason: TerminatedReason,
): SessionDigestDto {
  const { meter } = outcome;
  return {
    cli,
    toolCallCount: meter.toolCallCount,
    subagentCount: meter.subagentCount,
    inputTokens: meter.inputTokens,
    outputTokens: meter.outputTokens,
    costUsd: meter.costUsd(limits),
    durationMs: outcome.durationMs,
    touchedFiles: [...touched],
    terminatedReason: reason,
  };
}

/**
 * A whole coding session of a vendor CLI inside the 4-layer cage: (1) a git snapshot before and a
 * path check after, reverting any violation; (2) the CLI's JSON stream read live, its process
 * group killed on a token, USD, silence or time breach; (3) a validated `ExitReportDto`; (4)
 * `agboss check --json` inside the target, under a heavy-check slot, before control returns.
 * Every end, a kill included, writes a `SessionDigestDto` to the log.
 */
@Injectable({
  deps: [
    GitWorktreeReadPort,
    GitWorktreeWritePort,
    AgbossCliReadPort,
    HeavySlotService,
    FactoryProfileService,
    Clock,
    Logger,
    factoryEnv,
  ],
  effect: "writes-external",
})
@AllowAmbientEffects({
  reason:
    "spawns the vendor CLI (inside its sandbox: a container or the OS sandbox) as a child process group and reads its stdout",
})
export class DelegatedCliSessionRunner {
  constructor(
    private readonly gitReads: GitWorktreeReadPort,
    private readonly gitWrites: GitWorktreeWritePort,
    private readonly agboss: AgbossCliReadPort,
    private readonly slots: HeavySlotService,
    private readonly profiles: FactoryProfileService,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly settings: InferEnv<typeof factoryEnv>,
  ) {}

  async run(request: DelegatedSessionRequest): Promise<DelegatedSessionResult> {
    // before anything is touched: no sandbox, no session
    const profile = await this.profiles.current();
    if (profile.isolation !== request.isolation) {
      throw new FactorySandboxUnavailableError(
        request.isolation,
        `the profile now says isolation "${profile.isolation}": the execution was resolved under another one`,
      );
    }
    if (
      request.isolation === IsolationMode.HostPostCheck &&
      !SUPPORTS_HOST_TOOL_RESTRICTION[request.cli]
    ) {
      throw new UnsupportedModeError(
        `${request.cli} cannot be held to a list of tools by its own flags: it runs only inside isolation container or os-sandbox, never on the host`,
      );
    }
    const sandbox = sandboxFor(profile, { clock: this.clock, source: process.env });
    await sandbox.ensureAvailable();
    if (sandbox.mode === IsolationMode.HostPostCheck) {
      this.logger.write({
        level: LogLevel.Warn,
        code: UNISOLATED_HOST_MODE,
        message: `[${UNISOLATED_HOST_MODE}] the ${request.cli} session runs on the host with no sandbox: it can read what this user can read; only the post-run check guards the worktree`,
        time: this.clock.now(),
      });
    }
    const guard = new WorkspaceBoundaryGuard(
      this.gitReads,
      this.gitWrites,
      request.policy,
      process.platform === "darwin" && sandbox.mode === IsolationMode.OsSandbox,
    );
    const snapshot = await guard.snapshot(
      { worktreePath: request.worktreePath, gitDir: request.gitDir },
      request.metadataDigest,
    );
    const launch = launchOf(
      {
        cli: request.cli,
        model: request.model,
        prompt: buildSessionPrompt(request.task, request.policy),
        isolation: request.isolation,
        cwd: join(request.worktreePath, request.policy.subPath),
        binaries: {
          [DelegatedCliKind.Claude]: this.settings.claudeBinary,
          [DelegatedCliKind.Codex]: this.settings.codexBinary,
          [DelegatedCliKind.Agy]: this.settings.agyBinary,
        },
      },
      process.env,
    );
    // marked live until the sandbox proved the run over (teardown confirmed, nothing left holding
    // the worktree): until then no removal touches the tree
    const outcome = await withLiveMarker(request.worktreePath, async () => {
      const sandboxed = await sandbox.prepare(launch, {
        worktreePath: request.worktreePath,
        vendor: request.cli,
        imageCommand: [request.cli],
        ...(request.model === undefined ? {} : { model: request.model }),
      });
      let ran: SessionOutcome;
      try {
        ran = await runSession(
          sandboxed.launch,
          parserFor(request.cli),
          request.limits,
          this.clock,
          request.signal,
        );
      } finally {
        await sandboxed.teardown();
      }
      await this.#contain(request.worktreePath);
      return ran;
    });
    const inspection = await guard.inspect(snapshot);
    const outside = writesOutside(request.worktreePath, outcome.meter.touched);
    const touched = [
      ...new Set([
        ...inspection.changed,
        ...[...outcome.meter.touched].flatMap((file) => insideOf(request.worktreePath, file) ?? []),
      ]),
    ].sort();
    const finish = (reason: TerminatedReason): SessionDigestDto => {
      const digest = digestOf(request.cli, outcome, request.limits, touched, reason);
      this.logger.write({
        level: LogLevel.Info,
        code: "factory.session-digest",
        message: `delegated ${request.cli} session ended: ${JSON.stringify(digest)}`,
        time: this.clock.now(),
      });
      return digest;
    };

    const bad = [...inspection.violations, ...outside];
    if (bad.length > 0) {
      // tampered git metadata cannot be reverted with git: the worktree is discarded without git
      const refusal = new BoundaryViolationError(bad, finish("boundary-violation"));
      await this.#undo(guard, snapshot, inspection.tampered, refusal);
      throw refusal;
    }
    if (outcome.cancelled) {
      await guard.revert(snapshot);
      request.signal.throwIfAborted();
    }
    if (outcome.terminated !== "completed") {
      await guard.revert(snapshot);
      throw new SessionTerminatedError(outcome.terminated, finish(outcome.terminated));
    }
    let report: ExitReportDto;
    try {
      report = extractExitReport(outcome.meter.finalText);
    } catch (error) {
      await guard.revert(snapshot);
      finish("completed");
      throw error;
    }
    const digest = finish("completed");
    const check = await this.slots.withSlot(request.signal, () =>
      this.agboss.checkJson({
        worktreePath: request.worktreePath,
        cwd: join(request.worktreePath, request.policy.subPath),
      }),
    );
    // the check ran the project's code, and a process the session left may still be writing: look again
    await this.#contain(request.worktreePath);
    const after = await guard.inspect(snapshot);
    if (after.violations.length > 0) {
      const refusal = new BoundaryViolationError(after.violations, finish("boundary-violation"));
      await this.#undo(guard, snapshot, after.tampered, refusal);
      throw refusal;
    }
    return { digest, report, postCheck: { exitCode: check.exitCode, ok: check.exitCode === 0 } };
  }

  /** Reverts a worktree, or discards one whose git metadata cannot be trusted; a failure is the refusal's cause. */
  async #undo(
    guard: WorkspaceBoundaryGuard,
    snapshot: WorkspaceSnapshot,
    tampered: boolean,
    refusal: BoundaryViolationError,
  ): Promise<void> {
    try {
      if (tampered) await guard.discard(snapshot);
      else await guard.revert(snapshot);
    } catch (cleanup) {
      Object.assign(refusal, { cause: cleanup });
    }
  }

  /**
   * Killing the session's process group does not contain a child that left it (`setsid`, a
   * daemon). Whatever still holds the worktree open or works in it is killed, and the worktree
   * must then be free: otherwise, or when this cannot be checked at all, the run fails closed.
   * A process that holds nothing right now is not found: this is a check, not a sandbox.
   */
  async #contain(worktreePath: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let holders: readonly number[];
      try {
        holders = await openHolders(worktreePath, this.clock);
      } catch (error) {
        throw new ContainmentError(
          `cannot tell whether a process still holds it (${error instanceof Error ? error.message : "lsof failed"})`,
        );
      }
      if (holders.length === 0) return;
      for (const pid of holders) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await this.clock.sleep(ms(200));
    }
    throw new ContainmentError("a process keeps holding it after being killed");
  }
}
