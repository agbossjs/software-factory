import { AllowAmbientEffects, Clock, Injectable, Logger, LogLevel } from "@agboss/core";
import { IsolationMode } from "../../config/factory-config.js";
import { VENDOR_TERMS_URLS, usesSubscriptionCli } from "../../config/validate-profile.js";
import { UNISOLATED_HOST_MODE } from "../delegated-cli/sandbox/host-post-check-sandbox.js";
import { sandboxFor } from "../delegated-cli/sandbox/sandbox-for.js";
import { GitWorktreeWritePort } from "../git/git-worktree.ports.js";
import { FactoryProfileService } from "./factory-profile.service.js";
import { refuseUnfrontedVendors } from "./sandbox-vendors.js";

/**
 * The profile is read and checked when the application starts, not at the first call: an invalid
 * profile, a subscription CLI without `acknowledgeVendorTermsRisk: true`, a controlled-cli role on
 * `agy`, or an isolation that cannot be had on this machine (`FactorySandboxUnavailableError`)
 * stops the start. A profile that opts out of isolation
 * (`isolation: host-post-check`) is said out loud, and the vendors' terms pages of every
 * subscription CLI in use are logged.
 */
@Injectable({
  deps: [FactoryProfileService, Logger, Clock, GitWorktreeWritePort],
  effect: "writes-idempotent",
  reason:
    "removes the quarantines earlier removals of worktrees kept: removing what is already gone does nothing",
})
@AllowAmbientEffects({
  reason: "asks the sandbox program (docker / podman, bwrap, sandbox-exec) whether it works here",
})
export class FactoryStartupService {
  constructor(
    private readonly profiles: FactoryProfileService,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly worktrees: GitWorktreeWritePort,
  ) {}

  async onStart(): Promise<void> {
    // what earlier removals had to keep goes now, unless its run may be live: those are named
    const kept = await this.worktrees.sweepQuarantines();
    if (kept.length > 0) {
      this.logger.write({
        level: LogLevel.Warn,
        code: "factory.kept-quarantine",
        message: `kept, not removed (a run there was not proven over, or the removal failed): ${kept.join(", ")}`,
        time: this.clock.now(),
      });
    }
    const profile = await this.profiles.current();
    // every run of the target's code (a session, agboss check, npm test) goes through the sandbox
    await sandboxFor(profile, { clock: this.clock, source: process.env }).ensureAvailable();
    refuseUnfrontedVendors(profile, process.env);
    if (profile.isolation === IsolationMode.HostPostCheck) {
      this.logger.write({
        level: LogLevel.Warn,
        code: UNISOLATED_HOST_MODE,
        message: `[${UNISOLATED_HOST_MODE}] profile "${profile.name}" runs delegated CLI sessions and the target's code (agboss check, npm test) on the host with no sandbox (isolation: host-post-check): they can read what this user can read, and only the post-run check guards the worktree — for local development only`,
        time: this.clock.now(),
      });
    }
    if (!usesSubscriptionCli(profile)) return;
    this.logger.write({
      level: LogLevel.Warn,
      code: "factory.vendor-terms",
      message: `profile "${profile.name}" runs vendor CLIs on a subscription (personal local use only, the risk is yours); terms: ${Object.values(VENDOR_TERMS_URLS).join(" · ")}`,
      time: this.clock.now(),
    });
  }
}
