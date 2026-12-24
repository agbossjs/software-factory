import { dirname, join } from "node:path";
import { DelegatedCliKind, IsolationMode } from "../../src/config/factory-config.js";
import { AgbossCliService } from "../../src/services/agboss-cli/agboss-cli.service.js";
import {
  DelegatedCliSessionRunner,
  type DelegatedSessionRequest,
} from "../../src/services/delegated-cli/delegated-cli-session-runner.js";
import { GitWorktreeService } from "../../src/services/git/git-worktree.service.js";
import { FileHeavySlotStore } from "../../src/services/heavy-slot/file-heavy-slot.store.js";
import { HeavySlotService } from "../../src/services/heavy-slot/heavy-slot.service.js";
import { FactoryProfileService } from "../../src/services/profile/factory-profile.service.js";
import { fakeCli, type FakeStep } from "./fake-cli.js";
import { harnessProfile } from "./harness-profile.js";
import { scratchDir, type RepoFixture } from "./git-fixture.js";
import { MemoryLogger, RealClock, testSettings } from "./settings.js";

export const LIMITS = {
  maxUsd: 5,
  maxTokens: 100_000,
  stallSeconds: 10,
  timeoutSeconds: 60,
} as const;

export interface CageHarness {
  readonly git: GitWorktreeService;
  readonly logger: MemoryLogger;
  readonly worktreePath: string;
  readonly gitDir: string;
  readonly cliLog: string;
  readonly pidFile: string;
  run(over?: Partial<DelegatedSessionRequest>): ReturnType<DelegatedCliSessionRunner["run"]>;
}

/** A worktree of `repo` and a runner whose `claude` (or another CLI) plays `steps`. */
export async function cageHarness(
  repo: RepoFixture,
  steps: readonly FakeStep[],
  options: {
    readonly cli?: DelegatedCliKind;
    readonly subPath?: string;
    readonly checkExit?: number;
    /** The profile's isolation; default host-post-check (the fake CLI runs on the host). */
    readonly isolation?: IsolationMode;
  } = {},
): Promise<CageHarness> {
  const cli = options.cli ?? DelegatedCliKind.Claude;
  const bin = scratchDir("sf-bin-");
  const cliLog = join(bin, "cli.log");
  const pidFile = join(bin, "child.pid");
  const settings0 = testSettings({ worktreeRoot: repo.worktreeRoot });
  const git = new GitWorktreeService(settings0);
  const handle = await git.addWorktree({
    repoPath: repo.root,
    baseBranch: "main",
    executionId: "exec-1",
  });
  const cliBinary = fakeCli(bin, "fake-cli", {
    steps,
    log: cliLog,
    pidFile,
    worktree: handle.worktreePath,
  });
  const agbossBinary = fakeCli(bin, "fake-agboss", {
    steps: [
      { emit: { ok: options.checkExit === undefined || options.checkExit === 0 } },
      { exit: options.checkExit ?? 0 },
    ],
  });
  const isolation = options.isolation ?? IsolationMode.HostPostCheck;
  const settings = testSettings({
    ...harnessProfile(bin, isolation),
    worktreeRoot: repo.worktreeRoot,
    slotsDir: join(dirname(repo.worktreeRoot), "slots"),
    agbossBinary,
    claudeBinary: cliBinary,
    codexBinary: cliBinary,
    agyBinary: cliBinary,
  });
  const clock = new RealClock();
  const logger = new MemoryLogger();
  const slots = new HeavySlotService(new FileHeavySlotStore(clock, settings), clock, settings);
  const runner = new DelegatedCliSessionRunner(
    git,
    git,
    new AgbossCliService(settings, new FactoryProfileService(settings), clock),
    slots,
    new FactoryProfileService(settings),
    clock,
    logger,
    settings,
  );
  const subPath = options.subPath ?? ".";
  return {
    git,
    logger,
    worktreePath: handle.worktreePath,
    gitDir: handle.gitDir,
    cliLog,
    pidFile,
    run: (over = {}) =>
      runner.run({
        cli,
        model: "sonnet",
        isolation,
        task: "Add a feature.",
        worktreePath: handle.worktreePath,
        gitDir: handle.gitDir,
        metadataDigest: handle.metadataDigest,
        policy: { subPath, allowedPaths: ["**"], allowCiWorkflowEdits: false },
        limits: LIMITS,
        signal: new AbortController().signal,
        ...over,
      }),
  };
}
