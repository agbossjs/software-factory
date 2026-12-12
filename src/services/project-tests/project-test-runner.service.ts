import { AllowAmbientEffects, Clock, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { childEnvOf, runBounded } from "../process/run-bounded.js";
import { ProjectTestPort, type ProjectTestRun } from "./project-tests.port.js";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const OUTPUT_CHARS = 8000;

/**
 * `npm test` in the worktree's target, no shell, an allowlisted environment (no key or secret of
 * the factory), killed with its whole process group on a timeout or an abort. The project's own
 * test script decides what runs: the worktree is isolated, the machine is not.
 */
@Injectable({ deps: [factoryEnv, Clock], effect: "writes-external", injectAs: [ProjectTestPort] })
@AllowAmbientEffects({ reason: "runs the project's test command as a child process" })
export class ProjectTestRunnerService implements ProjectTestPort {
  constructor(
    private readonly settings: InferEnv<typeof factoryEnv>,
    private readonly clock: Clock,
  ) {}

  async run(cwd: string, signal: AbortSignal): Promise<ProjectTestRun> {
    const run = await runBounded(this.settings.npmBinary, ["test"], {
      cwd,
      env: childEnvOf(process.env),
      timeoutMs: FIFTEEN_MINUTES,
      signal,
      clock: this.clock,
    });
    const output = `${run.stdout}\n${run.stderr}`.trim().slice(-OUTPUT_CHARS);
    return { exitCode: run.timedOut ? 124 : run.exitCode, output };
  }
}
