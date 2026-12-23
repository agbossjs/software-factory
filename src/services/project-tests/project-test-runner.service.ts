import { AllowAmbientEffects, Clock, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { runProjectCode } from "../delegated-cli/sandbox/run-sandboxed.js";
import { FactoryProfileService } from "../profile/factory-profile.service.js";
import type { ProjectDir } from "../agboss-cli/agboss-cli.ports.js";
import { ProjectTestPort, type ProjectTestRun } from "./project-tests.port.js";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const OUTPUT_CHARS = 8000;

/**
 * `npm test` in the worktree's target, no shell, an allowlisted environment (no key or secret of
 * the factory), killed with its whole process group on a timeout or an abort. The project's own
 * test script decides what runs, so it runs in the profile's sandbox with no network and no
 * credential (on the host only under `isolation: host-post-check`).
 */
@Injectable({
  deps: [factoryEnv, FactoryProfileService, Clock],
  effect: "writes-external",
  injectAs: [ProjectTestPort],
})
@AllowAmbientEffects({
  reason: "runs the project's test command as a child process, inside the profile's sandbox",
})
export class ProjectTestRunnerService implements ProjectTestPort {
  constructor(
    private readonly settings: InferEnv<typeof factoryEnv>,
    private readonly profiles: FactoryProfileService,
    private readonly clock: Clock,
  ) {}

  async run(dir: ProjectDir, signal: AbortSignal): Promise<ProjectTestRun> {
    const run = await runProjectCode(
      await this.profiles.current(),
      {
        command: this.settings.npmBinary,
        args: ["test"],
        imageCommand: ["npm"],
        dir,
        timeoutMs: FIFTEEN_MINUTES,
        signal,
      },
      this.clock,
    );
    const output = `${run.stdout}\n${run.stderr}`.trim().slice(-OUTPUT_CHARS);
    return { exitCode: run.timedOut ? 124 : run.exitCode, output };
  }
}
