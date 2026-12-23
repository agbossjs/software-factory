import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configureEnv } from "@agboss/core";
import { factoryEnv } from "../../src/environments/factory.env.js";
import { fakeCli, type FakeStep } from "./fake-cli.js";
import { scratchDir, type RepoFixture } from "./git-fixture.js";

const ROLE = { maxUsd: 5, maxTokens: 100000, timeoutSeconds: 60 };

const roles = (implementer: string, reviewer: string): string =>
  ["planner", "implementer", "testAuthor", "traceInvestigator", "acceptanceReviewer"]
    .map((name) => `  ${name}: ${name === "implementer" ? implementer : reviewer}`)
    .join("\n");

const entry = (fields: Record<string, string>): string =>
  `{ ${Object.entries({ ...fields, ...ROLE })
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ")} }`;

/** A profiles directory with three test profiles, one per node mode. */
export function testProfiles(): string {
  const dir = scratchDir("sf-profiles-");
  const reviewer = entry({ mode: "controlled-api", model: "reviewer-model" });
  const files: Record<string, string> = {
    "t-api": roles(entry({ mode: "controlled-api", model: "impl-model" }), reviewer),
    "t-cli": roles(entry({ mode: "controlled-cli", model: "claude-cli/sonnet" }), reviewer),
    "t-delegated": roles(
      entry({ mode: "delegated-cli", delegatedCli: "claude", model: "sonnet" }),
      reviewer,
    ),
  };
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(
      join(dir, `${name}.profile.yaml`),
      // the fake CLI runs on the host: the tests opt out of isolation, as a developer's profile would
      `name: ${name}\nacknowledgeVendorTermsRisk: true\nisolation: host-post-check\nroles:\n${body}\n`,
    );
  }
  return dir;
}

/** The environment of a test application: its own worktrees, slots, a fake agboss, a fake claude. */
export function foundationEnv(
  repo: RepoFixture,
  profile: string,
  cliSteps: readonly FakeStep[] = [],
  checkExit = 0,
) {
  const bin = scratchDir("sf-bin-");
  const agboss = fakeCli(bin, "fake-agboss", {
    steps: [{ emit: { ok: checkExit === 0 } }, { exit: checkExit }],
  });
  const claude = fakeCli(bin, "fake-claude", { steps: cliSteps });
  return {
    claude,
    env: configureEnv(factoryEnv, {
      profile,
      profilesDir: testProfiles(),
      worktreeRoot: repo.worktreeRoot,
      slotsDir: join(dirname(repo.worktreeRoot), "slots"),
      agbossBinary: agboss,
      claudeBinary: claude,
    }),
  };
}
