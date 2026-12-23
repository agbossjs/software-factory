import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { IsolationMode } from "../../src/config/factory-config.js";

const ROLE = "maxUsd: 5, maxTokens: 100000, timeoutSeconds: 60";

/** The profile text: a delegated `claude` implementer under `isolation`. */
export const harnessProfileText = (isolation: IsolationMode): string =>
  [
    "name: harness",
    "acknowledgeVendorTermsRisk: true",
    `isolation: ${isolation}`,
    // podman, never present where the tests run locally: a container run fails closed there
    ...(isolation === IsolationMode.Container
      ? ["container: { image: factory-cli:test, runtime: podman }"]
      : []),
    "roles:",
    `  planner: { mode: controlled-api, model: a, ${ROLE} }`,
    `  implementer: { mode: delegated-cli, delegatedCli: claude, model: sonnet, ${ROLE} }`,
    `  testAuthor: { mode: controlled-api, model: a, ${ROLE} }`,
    `  traceInvestigator: { mode: controlled-api, model: a, ${ROLE} }`,
    `  acceptanceReviewer: { mode: controlled-api, model: b, ${ROLE} }`,
    "",
  ].join("\n");

/**
 * Writes the profile `harness` into `dir` and gives the settings that select it. The tests' fake
 * CLIs run on the host, so the default is `host-post-check`.
 */
export function harnessProfile(
  dir: string,
  isolation: IsolationMode = IsolationMode.HostPostCheck,
): { profile: string; profilesDir: string } {
  writeFileSync(join(dir, "harness.profile.yaml"), harnessProfileText(isolation));
  return { profile: "harness", profilesDir: dir };
}
