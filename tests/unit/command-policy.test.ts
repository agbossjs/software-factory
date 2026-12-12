import { describe, expect, it } from "vitest";
import { ForbiddenCliCommandError } from "../../src/errors/factory-errors.js";
import { classifyCommand } from "../../src/services/agboss-cli/command-policy.js";

describe("the agboss command list", () => {
  it.each([
    [["check", "--json"], "read"],
    [["describe"], "read"],
    [["explain", "effect.ambient-io"], "read"],
    [["gate", "check", "pull-request"], "read"],
    [["eval", "surfaces"], "read"],
    [["eval", "plan"], "read"],
    [["eval", "review", "--list"], "read"],
    [["eval", "calibrate", "--report"], "read"],
    [["eval", "diff"], "read"],
    [["eval", "mine-traces", "--export-judge-labels"], "read"],
    [["eval", "shadow-replay"], "read"],
    [["create", "x", "--yes"], "write"],
    [["generate", "agent", "x"], "write"],
    [["eval", "seed"], "write"],
    [["eval", "seed-judge"], "write"],
    [["eval", "migrate-cases"], "write"],
    [["eval", "run", "--metamorphic"], "write"],
    [["eval", "matrix"], "write"],
    [["eval", "score-traces"], "write"],
    [["executions", "export"], "write"],
  ])("%j is a %s command", (argv, access) => {
    expect(classifyCommand(argv)).toBe(access);
  });

  it.each([
    ["eval", "approve", "--item", "project-policy"],
    ["eval", "deprecate", "x"],
    ["signers", "add"],
    ["holdout", "reveal"],
    ["eval", "holdout"],
    ["--json", "signers"],
    ["eval", "--suite", "x", "approve"],
    ["eval", "review"], // review without --list approves nothing but is not on the list
    ["create", "x"], // create asks for --yes: never an interactive prompt
    ["gate", "run"],
    ["publish"],
    [],
  ])("refuses %j", (...argv) => {
    expect(() => classifyCommand(argv)).toThrow(ForbiddenCliCommandError);
  });
});
