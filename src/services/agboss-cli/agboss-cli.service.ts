import { AllowAmbientEffects, Clock, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { ForbiddenCliCommandError } from "../../errors/factory-errors.js";
import {
  AgbossCliReadPort,
  AgbossCliWritePort,
  type AgbossRun,
  type ProjectDir,
} from "./agboss-cli.ports.js";
import { FactoryProfileService } from "../profile/factory-profile.service.js";
import { classifyCommand, type CliAccess } from "./command-policy.js";
import { runAgboss } from "./run-agboss.js";

/**
 * Runs the `agboss` CLI on a target. Each port only runs the commands of its own access and the
 * list refuses the rest, so no tool can reach `eval approve`, `signers` or a holdout through it.
 * `agboss` loads the target's code, which a session may have written: it runs in the profile's
 * sandbox, with no network and no credential.
 */
@Injectable({
  deps: [factoryEnv, FactoryProfileService, Clock],
  effect: "writes-external",
  injectAs: [AgbossCliReadPort, AgbossCliWritePort],
})
@AllowAmbientEffects({
  reason:
    "spawns the agboss CLI in a worktree, inside the profile's sandbox (it loads the target's code)",
})
export class AgbossCliService implements AgbossCliReadPort, AgbossCliWritePort {
  constructor(
    private readonly settings: InferEnv<typeof factoryEnv>,
    private readonly profiles: FactoryProfileService,
    private readonly clock: Clock,
  ) {}

  checkJson(dir: ProjectDir): Promise<AgbossRun> {
    return this.#run("read", dir, ["check", "--json"]);
  }

  read(dir: ProjectDir, argv: readonly string[]): Promise<AgbossRun> {
    return this.#run("read", dir, argv);
  }

  write(dir: ProjectDir, argv: readonly string[]): Promise<AgbossRun> {
    return this.#run("write", dir, argv);
  }

  async #run(access: CliAccess, dir: ProjectDir, argv: readonly string[]): Promise<AgbossRun> {
    if (classifyCommand(argv) !== access) throw new ForbiddenCliCommandError(argv.join(" "));
    return runAgboss(
      await this.profiles.current(),
      this.settings.agbossBinary,
      dir,
      argv,
      this.clock,
    );
  }
}
