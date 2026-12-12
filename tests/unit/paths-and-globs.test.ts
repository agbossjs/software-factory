import { describe, expect, it } from "vitest";
import { InvalidTargetError, PathOutsideJailError } from "../../src/errors/factory-errors.js";
import {
  effectiveAllowedGlobs,
  violationOf,
  violations,
} from "../../src/services/workspace/boundary-policy.js";
import { matchesGlob } from "../../src/services/workspace/globs.js";
import { jailedPath, normalizeSubPath } from "../../src/services/workspace/paths.js";

describe("globs", () => {
  it.each([
    ["gates.yaml", "**/gates.yaml", true],
    ["a/b/gates.yaml", "**/gates.yaml", true],
    ["a/gates.yaml.bak", "**/gates.yaml", false],
    ["a/b/c.ts", "a/**", true],
    ["a", "a/**", false],
    ["a/b/c.ts", "a/*", false],
    ["a/b.ts", "a/*.ts", true],
    ["a/b.tsx", "a/*.ts", false],
    ["a/b.ts", "a/?.ts", true],
    ["a+b.ts", "a+b.ts", true],
    ["axb.ts", "a.b.ts", false],
  ])("%s against %s is %s", (path, glob, expected) => {
    expect(matchesGlob(path, glob)).toBe(expected);
  });

  it("matches without case when asked", () => {
    expect(matchesGlob("A/GATES.YAML", "**/gates.yaml", true)).toBe(true);
    expect(matchesGlob("A/GATES.YAML", "**/gates.yaml")).toBe(false);
  });
});

describe("normalizeSubPath", () => {
  it.each([
    [".", "."],
    ["", "."],
    ["./", "."],
    ["03-support-refund-desk", "03-support-refund-desk"],
    ["packages/app-a/", "packages/app-a"],
    ["./packages//app-a", "packages/app-a"],
  ])("%j becomes %j", (input, expected) => {
    expect(normalizeSubPath(input)).toBe(expected);
  });

  it.each(["..", "../x", "a/../../x", "a/..", "/etc", "C:\\x", "a\\b", "a\0b"])(
    "refuses %j",
    (input) => {
      expect(() => normalizeSubPath(input)).toThrow(InvalidTargetError);
    },
  );
});

describe("jailedPath", () => {
  it("puts a requested file under the target directory", () => {
    expect(jailedPath("app-a", "src/x.ts")).toBe("app-a/src/x.ts");
    expect(jailedPath(".", "src/x.ts")).toBe("src/x.ts");
    expect(jailedPath("app-a", "./src/../src/x.ts")).toBe("app-a/src/x.ts");
  });

  it.each(["../app-b/x.ts", "src/../../x", "/etc/passwd", "a\\b", ".git/config", "..", ".", "a\0"])(
    "refuses %j",
    (requested) => {
      expect(() => jailedPath("app-a", requested)).toThrow(PathOutsideJailError);
    },
  );

  it("refuses .git of the repository root too", () => {
    expect(() => jailedPath(".", ".git/hooks/pre-commit")).toThrow(PathOutsideJailError);
  });
});

describe("the boundary policy", () => {
  const policy = { subPath: "app-a", allowedPaths: ["**"], allowCiWorkflowEdits: false };

  it("scopes the allowed globs inside the target", () => {
    expect(effectiveAllowedGlobs({ ...policy, allowedPaths: ["src/**", "./docs/*.md"] })).toEqual([
      "app-a/src/**",
      "app-a/docs/*.md",
    ]);
    expect(effectiveAllowedGlobs({ ...policy, allowedPaths: [] })).toEqual(["app-a/**"]);
  });

  it.each([
    ["app-a/src/x.ts", undefined],
    ["app-a/gates.yaml", "protected"],
    ["app-a/Gates.YAML", "protected"],
    ["app-a/deep/signers.jsonl", "protected"],
    ["app-a/eval/approvals.jsonl", "protected"],
    ["app-a/.git/config", "protected"],
    [".git/config", "protected"],
    [".github/workflows/ci.yml", "protected"],
    [".github/CODEOWNERS", "protected"],
    ["gates.yaml", "protected"],
    ["app-b/x.ts", "outside"],
    ["app-ab/x.ts", "outside"],
    ["x.ts", "outside"],
  ])("%s is %s", (path, expected) => {
    expect(violationOf(path, policy)).toBe(expected);
  });

  it("lists every violation of a set of paths", () => {
    expect(violations(["app-a/ok.ts", "app-a/gates.yaml", "app-b/x"], policy)).toEqual([
      "app-a/gates.yaml",
      "app-b/x",
    ]);
  });

  it("opens only the workflows of a root target when asked", () => {
    const root = { subPath: ".", allowedPaths: ["**"], allowCiWorkflowEdits: true };
    expect(violationOf(".github/workflows/ci.yml", root)).toBeUndefined();
    expect(violationOf(".github/CODEOWNERS", root)).toBe("protected");
    expect(violationOf("gates.yaml", root)).toBe("protected");
    expect(violationOf(".github/workflows/ci.yml", { ...root, subPath: "app-a" })).toBe(
      "protected",
    );
  });
});
