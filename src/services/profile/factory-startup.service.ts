import { Clock, Injectable, Logger, LogLevel } from "@agboss/core";
import { VENDOR_TERMS_URLS, usesSubscriptionCli } from "../../config/validate-profile.js";
import { FactoryProfileService } from "./factory-profile.service.js";

/**
 * The profile is read and checked when the application starts, not at the first call: an invalid
 * profile, a subscription CLI without `acknowledgeVendorTermsRisk: true`, or a controlled-cli
 * role on `agy` stops the start. The vendors' terms pages of every subscription CLI in use are logged.
 */
@Injectable({ deps: [FactoryProfileService, Logger, Clock], effect: "reads" })
export class FactoryStartupService {
  constructor(
    private readonly profiles: FactoryProfileService,
    private readonly logger: Logger,
    private readonly clock: Clock,
  ) {}

  async onStart(): Promise<void> {
    const profile = await this.profiles.current();
    if (!usesSubscriptionCli(profile)) return;
    this.logger.write({
      level: LogLevel.Warn,
      code: "factory.vendor-terms",
      message: `profile "${profile.name}" runs vendor CLIs on a subscription (personal local use only, the risk is yours); terms: ${Object.values(VENDOR_TERMS_URLS).join(" · ")}`,
      time: this.clock.now(),
    });
  }
}
