import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openHolders } from "../../../src/services/process/open-holders.js";
import { scratchDir } from "../../support/git-fixture.js";
import { RealClock } from "../../support/settings.js";

describe("lsof's answer is checked, not trusted", () => {
  it("an lsof that prints something else (BusyBox: every open file, exit 0) is refused", async () => {
    const bin = scratchDir("sf-lsof-");
    writeFileSync(
      join(bin, "lsof"),
      "#!/bin/sh\nprintf '1\\t/sbin/init\\t/dev/null\\n42\\t/bin/sh\\t/tmp/x\\n'\n",
    );
    chmodSync(join(bin, "lsof"), 0o755);
    await expect(
      openHolders(scratchDir("sf-dir-"), new RealClock(), join(bin, "lsof")),
    ).rejects.toThrow(/not understood/u);
  });
});
