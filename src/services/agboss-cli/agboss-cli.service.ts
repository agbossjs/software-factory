import { AllowAmbientEffects, Clock, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { ForbiddenCliCommandError } from "../../errors/factory-errors.js";
import { AgbossCliReadPort, AgbossCliWritePort, type AgbossRun } from "./agboss-cli.ports.js";
import { classifyCommand, type CliAccess } from "./command-policy.js";
import { runAgboss } from "./run-agboss.js";

/**
 * Runs the `agboss` CLI on a target. Each port only runs the commands of its own access and the
 * list refuses the rest, so no tool can reach `eval approve`, `signers` or a holdout through it.
 */
@Injectable({
  deps: [factoryEnv, Clock],
  effect: "writes-external",
  injectAs: [AgbossCliReadPort, AgbossCliWritePort],
})
@AllowAmbientEffects({ reason: "spawns the agboss CLI as a child process in a worktree" })
export class AgbossCliService implements AgbossCliReadPort, AgbossCliWritePort {
  constructor(
    private readonly settings: InferEnv<typeof factoryEnv>,
    private readonly clock: Clock,
  ) {}

  checkJson(cwd: string): Promise<AgbossRun> {
    return this.#run("read", cwd, ["check", "--json"]);
  }

  read(cwd: string, argv: readonly string[]): Promise<AgbossRun> {
    return this.#run("read", cwd, argv);
  }

  write(cwd: string, argv: readonly string[]): Promise<AgbossRun> {
    return this.#run("write", cwd, argv);
  }

  async #run(access: CliAccess, cwd: string, argv: readonly string[]): Promise<AgbossRun> {
    if (classifyCommand(argv) !== access) throw new ForbiddenCliCommandError(argv.join(" "));
    return runAgboss(this.settings.agbossBinary, cwd, argv, this.clock);
  }
}
