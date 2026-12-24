import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ContainerEgress,
  DEFAULT_PROXY_IMAGE,
  DelegatedCliKind,
  IsolationMode,
} from "../../../../src/config/factory-config.js";
import { OciContainerSandbox } from "../../../../src/services/delegated-cli/sandbox/oci-container-sandbox.js";
import { OsNativeSandbox } from "../../../../src/services/delegated-cli/sandbox/os-native-sandbox.js";
import { FactorySandboxUnavailableError } from "../../../../src/errors/factory-errors.js";
import {
  HostPostCheckSandbox,
  UNISOLATED_HOST_MODE,
} from "../../../../src/services/delegated-cli/sandbox/host-post-check-sandbox.js";
import { sandboxFor } from "../../../../src/services/delegated-cli/sandbox/sandbox-for.js";
import { AgbossCliService } from "../../../../src/services/agboss-cli/agboss-cli.service.js";
import { FactoryProfileService } from "../../../../src/services/profile/factory-profile.service.js";
import { ProjectTestRunnerService } from "../../../../src/services/project-tests/project-test-runner.service.js";
import { cageHarness } from "../../../support/cage-harness.js";
import { claudeStream, exitReportText, fakeCli } from "../../../support/fake-cli.js";
import { git, scratchDir, standaloneRepo } from "../../../support/git-fixture.js";
import { harnessProfile } from "../../../support/harness-profile.js";
import { RealClock, testSettings } from "../../../support/settings.js";

const finished = claudeStream(exitReportText("done"));
const DEPS = { clock: new RealClock(), source: { PATH: "/usr/bin:/bin" } };

describe("the sandbox of a mode is that mode's, or none", () => {
  it("host-post-check runs the launch as it is and has nothing to tear down", async () => {
    const backend = sandboxFor({ isolation: IsolationMode.HostPostCheck }, DEPS);
    expect(backend).toBeInstanceOf(HostPostCheckSandbox);
    await backend.ensureAvailable();
    const launch = {
      command: "claude",
      args: ["-p"],
      stdin: "x",
      cwd: "/w",
      env: { PATH: "/bin" },
    };
    const sandboxed = await backend.prepare(launch, {
      worktreePath: "/w",
      vendor: DelegatedCliKind.Claude,
      imageCommand: ["claude"],
    });
    expect(sandboxed.launch).toBe(launch);
    await sandboxed.teardown();
  });

  it("container with its settings is the OCI container backend", () => {
    expect(
      sandboxFor(
        {
          isolation: IsolationMode.Container,
          container: {
            image: "x",
            egress: ContainerEgress.None,
            proxyImage: DEFAULT_PROXY_IMAGE,
          },
        },
        DEPS,
      ),
    ).toBeInstanceOf(OciContainerSandbox);
  });

  it("os-sandbox is the OS's own sandbox backend", () => {
    expect(sandboxFor({ isolation: IsolationMode.OsSandbox }, DEPS)).toBeInstanceOf(
      OsNativeSandbox,
    );
  });

  it("container without its settings fails closed, never another mode", () => {
    expect(() => sandboxFor({ isolation: IsolationMode.Container }, DEPS)).toThrow(
      FactorySandboxUnavailableError,
    );
  });
});

describe("the runner refuses a session whose isolation cannot be had", () => {
  it.each([IsolationMode.Container])(
    "%s: the CLI never starts and the worktree is untouched",
    async (isolation) => {
      const harness = await cageHarness(
        standaloneRepo(),
        [{ write: "src/x.ts", content: "export const x = 1;\n" }, ...finished],
        { isolation },
      );
      const error = await harness.run({ isolation }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(FactorySandboxUnavailableError);
      expect((error as FactorySandboxUnavailableError).mode).toBe(isolation);
      expect(existsSync(harness.cliLog)).toBe(false);
      expect(git(harness.worktreePath, "status", "--porcelain")).toBe("");
    },
  );

  it("a session resolved under another isolation than the profile's now is refused", async () => {
    const harness = await cageHarness(standaloneRepo(), finished, {
      isolation: IsolationMode.HostPostCheck,
    });
    const error = await harness
      .run({ isolation: IsolationMode.Container })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FactorySandboxUnavailableError);
    expect(existsSync(harness.cliLog)).toBe(false);
  });

  it("host-post-check runs the session and says out loud that nothing sandboxed it", async () => {
    const harness = await cageHarness(standaloneRepo(), finished);
    const result = await harness.run({ isolation: IsolationMode.HostPostCheck });
    expect(result.digest.terminatedReason).toBe("completed");
    expect(harness.logger.entries.some((entry) => entry.code === UNISOLATED_HOST_MODE)).toBe(true);
  });
});

describe("the target's own code runs in the profile's sandbox, never on the host instead", () => {
  const setup = (isolation: IsolationMode) => {
    const bin = scratchDir("sf-bin-");
    const log = join(bin, "calls.log");
    const settings = testSettings({
      ...harnessProfile(bin, isolation),
      agbossBinary: fakeCli(bin, "fake-agboss", { steps: [{ emit: { ok: true } }], log }),
      npmBinary: fakeCli(bin, "fake-npm", { steps: [{ emit: "tests passed" }], log }),
    });
    const profiles = new FactoryProfileService(settings);
    const clock = new RealClock();
    return {
      log,
      agboss: new AgbossCliService(settings, profiles, clock),
      tests: new ProjectTestRunnerService(settings, profiles, clock),
    };
  };

  it.each([IsolationMode.Container])(
    "%s unavailable: agboss check and npm test refuse, and nothing runs",
    async (isolation) => {
      const repo = standaloneRepo();
      const { agboss, tests, log } = setup(isolation);
      await expect(
        agboss.checkJson({ worktreePath: repo.root, cwd: repo.root }),
      ).rejects.toBeInstanceOf(FactorySandboxUnavailableError);
      await expect(
        tests.run({ worktreePath: repo.root, cwd: repo.root }, new AbortController().signal),
      ).rejects.toBeInstanceOf(FactorySandboxUnavailableError);
      expect(existsSync(log)).toBe(false);
    },
  );

  it("host-post-check runs them on the host, as that mode says", async () => {
    const repo = standaloneRepo();
    const { agboss, tests, log } = setup(IsolationMode.HostPostCheck);
    expect((await agboss.checkJson({ worktreePath: repo.root, cwd: repo.root })).exitCode).toBe(0);
    expect(
      (await tests.run({ worktreePath: repo.root, cwd: repo.root }, new AbortController().signal))
        .exitCode,
    ).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  });
});
