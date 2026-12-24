import { describe, expect, it } from "vitest";
import { hostSandboxProcess } from "../../../../src/services/delegated-cli/sandbox/sandbox-command.js";

describe("the first line of a sandbox program", () => {
  it("is read, and nothing after it is kept", async () => {
    const process_ = hostSandboxProcess(
      process.execPath,
      ["-e", "process.stdout.write('ready\\n' + 'x'.repeat(1 << 20)); setTimeout(() => {}, 5000)"],
      { PATH: "/usr/bin:/bin" },
    );
    expect(await process_.firstLine).toBe("ready");
    process_.stop();
  });

  it("is given up on past its cap, however long the program talks without a newline", async () => {
    const process_ = hostSandboxProcess(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(1 << 20)); setTimeout(() => {}, 5000)"],
      { PATH: "/usr/bin:/bin" },
    );
    await expect(process_.firstLine).rejects.toThrow(/no line within 4096/u);
    process_.stop();
  });

  it("is a rejection when the program ends first", async () => {
    const process_ = hostSandboxProcess(process.execPath, ["-e", "process.exit(3)"], {
      PATH: "/usr/bin:/bin",
    });
    await expect(process_.firstLine).rejects.toThrow(/exited \(3\)/u);
  });
});
