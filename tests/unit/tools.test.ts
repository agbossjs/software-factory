import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryExecutionContext } from "../../src/contexts/factory-execution.context.js";
import { ForbiddenCliCommandError } from "../../src/errors/factory-errors.js";
import { AgbossCliService } from "../../src/services/agboss-cli/agboss-cli.service.js";
import { GitWorktreeService } from "../../src/services/git/git-worktree.service.js";
import { ScaffoldOrSeedAgbossTool } from "../../src/tools/scaffold-or-seed-agboss.tool.js";
import { InspectAgbossProjectTool } from "../../src/tools/inspect-agboss-project.tool.js";
import { FactoryProfileService } from "../../src/services/profile/factory-profile.service.js";
import { fakeCli } from "../support/fake-cli.js";
import { harnessProfile } from "../support/harness-profile.js";
import { monorepo, scratchDir } from "../support/git-fixture.js";
import { RealClock, testSettings } from "../support/settings.js";

async function setup() {
  const repo = monorepo();
  const bin = scratchDir("sf-bin-");
  const log = join(bin, "agboss.log");
  const agboss = fakeCli(bin, "fake-agboss", { steps: [{ emit: "printed" }], log });
  const settings = testSettings({
    worktreeRoot: repo.worktreeRoot,
    agbossBinary: agboss,
    ...harnessProfile(bin),
  });
  const git = new GitWorktreeService(settings);
  const cli = new AgbossCliService(settings, new FactoryProfileService(settings), new RealClock());
  await git.addWorktree({ repoPath: repo.root, baseBranch: "main", executionId: "exec-9" });
  const context = {
    subPath: "app-a",
    root: { executionId: "exec-9" },
    signal: new AbortController().signal,
  } as unknown as FactoryExecutionContext;
  const calls = (): { args: string[]; cwd: string }[] =>
    !existsSync(log)
      ? []
      : readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { args: string[]; cwd: string });
  return {
    scaffold: new ScaffoldOrSeedAgbossTool(cli, git, context),
    inspect: new InspectAgbossProjectTool(cli, git, context),
    calls,
    git,
  };
}

describe("ScaffoldOrSeedAgbossTool", () => {
  it("runs in the target directory of the worktree and adds --yes to create", async () => {
    const { scaffold, calls, git } = await setup();
    const out = await scaffold.execute({ command: "create", args: ["my-app"] });
    expect(out).toEqual({ exitCode: 0, output: "printed\n" });
    expect(calls()[0]).toMatchObject({
      args: ["create", "my-app", "--yes"],
      cwd: join(git.worktreePathOf("exec-9"), "app-a"),
    });
  });

  it.each([
    [["signers"]],
    [["holdout"]],
    [["--application", "../../other/src/x.application.ts"]],
    [["--out=/etc/x"]],
    [["/abs/path"]],
  ])("refuses the arguments %j and runs nothing", async (args) => {
    const { scaffold, calls } = await setup();
    await expect(scaffold.execute({ command: "generate", args })).rejects.toBeInstanceOf(
      ForbiddenCliCommandError,
    );
    expect(calls()).toEqual([]);
  });

  it.each(["eval approve", "eval deprecate", "signers", "holdout", "gate run", "publish"])(
    "refuses the command %s even past the DTO",
    async (command) => {
      const { scaffold, calls } = await setup();
      await expect(scaffold.execute({ command, args: [] } as never)).rejects.toBeInstanceOf(
        ForbiddenCliCommandError,
      );
      expect(calls()).toEqual([]);
    },
  );
});

describe("InspectAgbossProjectTool", () => {
  it("runs a read command, and never a write one", async () => {
    const { inspect, calls } = await setup();
    await inspect.execute({ command: "eval review --list" });
    expect(calls()[0]?.args).toEqual(["eval", "review", "--list"]);
    await expect(
      inspect.execute({ command: "generate", args: [] } as never),
    ).rejects.toBeInstanceOf(ForbiddenCliCommandError);
    await expect(inspect.execute({ command: "eval run" } as never)).rejects.toBeInstanceOf(
      ForbiddenCliCommandError,
    );
  });
});
