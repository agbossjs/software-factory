import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configureEnv } from "@agboss/core";
import { testWith } from "@agboss/core/testing";
import { describe, expect } from "vitest";
import { factoryEnv } from "../../src/environments/factory.env.js";
import { SoftwareFactoryApplication } from "../../src/software-factory.application.js";
import { scratchDir } from "../support/git-fixture.js";

const profile = (extra: string, reviewer = "controlled-api"): string => `name: p
${extra}
roles:
  planner: { mode: controlled-api, model: a, maxUsd: 1, maxTokens: 10, timeoutSeconds: 10 }
  implementer: { mode: delegated-cli, delegatedCli: claude, model: sonnet, maxUsd: 1, maxTokens: 10, timeoutSeconds: 10 }
  testAuthor: { mode: controlled-api, model: a, maxUsd: 1, maxTokens: 10, timeoutSeconds: 10 }
  traceInvestigator: { mode: controlled-api, model: a, maxUsd: 1, maxTokens: 10, timeoutSeconds: 10 }
  acceptanceReviewer: { mode: ${reviewer}, model: b, maxUsd: 1, maxTokens: 10, timeoutSeconds: 10 }
`;

function envWith(text: string) {
  const dir = scratchDir("sf-profile-");
  writeFileSync(join(dir, "p.profile.yaml"), text);
  return configureEnv(factoryEnv, { profile: "p", profilesDir: dir });
}

describe("the factory refuses to start on a bad profile", () => {
  const unacknowledged = testWith(SoftwareFactoryApplication, {
    env: envWith(profile("acknowledgeVendorTermsRisk: false\nisolation: host-post-check")),
  });
  unacknowledged("a subscription CLI without acknowledgeVendorTermsRisk: true", async ({ app }) => {
    await expect(app.ready()).rejects.toThrow(/acknowledgeVendorTermsRisk/u);
  });

  const missingFlag = testWith(SoftwareFactoryApplication, {
    env: envWith(profile("isolation: host-post-check")),
  });
  missingFlag("a subscription CLI with the flag left out", async ({ app }) => {
    await expect(app.ready()).rejects.toThrow(/acknowledgeVendorTermsRisk/u);
  });

  const sameIdentity = testWith(SoftwareFactoryApplication, {
    env: envWith(
      profile("acknowledgeVendorTermsRisk: true").replace(
        "mode: controlled-api, model: b",
        "mode: delegated-cli, delegatedCli: claude, model: sonnet",
      ),
    ),
  });
  sameIdentity("an acceptance reviewer with the implementer's identity", async ({ app }) => {
    await expect(app.ready()).rejects.toThrow(/separation of duties/u);
  });

  const fine = testWith(SoftwareFactoryApplication, {
    env: envWith(profile("acknowledgeVendorTermsRisk: true\nisolation: host-post-check")),
  });
  fine("a profile that holds together starts", async ({ app }) => {
    await app.ready();
  });
});

describe("the factory refuses to start without the isolation its profile asks for", () => {
  const unknownMode = testWith(SoftwareFactoryApplication, {
    env: envWith(profile("acknowledgeVendorTermsRisk: true\nisolation: none")),
  });
  unknownMode("an isolation mode that does not exist", async ({ app }) => {
    await expect(app.ready()).rejects.toThrow(/isolation must be one of/u);
  });

  // a profile that says nothing gets the default, Container: without an image it does not start
  const defaulted = testWith(SoftwareFactoryApplication, {
    env: envWith(profile("acknowledgeVendorTermsRisk: true")),
  });
  defaulted("the default container isolation needs its image", async ({ app }) => {
    await expect(app.ready()).rejects.toThrow(
      /container must be a mapping with at least an image/u,
    );
  });

  // podman (never asked here: the refusal comes first) cannot isolate the proxy's network gateway
  const unsupported = testWith(SoftwareFactoryApplication, {
    env: envWith(
      profile(
        "acknowledgeVendorTermsRisk: true\ncontainer: { image: factory-cli:test, runtime: podman }",
      ),
    ),
  });
  unsupported(
    "a container engine that cannot isolate the egress is refused, never downgraded",
    async ({ app }) => {
      await expect(app.ready()).rejects.toThrow(/isolation "container" is not available/u);
    },
  );
});
