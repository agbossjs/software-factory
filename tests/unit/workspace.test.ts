import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BoundaryViolationError,
  EditNotApplicableError,
  FileTooLargeError,
  InvalidTargetError,
  PathOutsideJailError,
} from "../../src/errors/factory-errors.js";
import { WorkspaceService } from "../../src/services/workspace/workspace.service.js";
import type { WorkspaceRef } from "../../src/services/workspace/workspace.ports.js";
import { monorepo, put, scratchDir } from "../support/git-fixture.js";

function setup(
  subPath = "app-a",
  allowedPaths: readonly string[] = ["**"],
): { ref: WorkspaceRef; root: string; service: WorkspaceService } {
  const root = scratchDir("sf-ws-");
  put(root, {
    "app-a/src/a.ts": "const a = 1;\nconst b = 2;\n",
    "app-a/gates.yaml": "gates: {}\n",
    "app-b/secret.txt": "secret\n",
    "outside.txt": "outside\n",
  });
  return {
    ref: { worktreePath: root, policy: { subPath, allowedPaths, allowCiWorkflowEdits: false } },
    root,
    service: new WorkspaceService(),
  };
}

describe("WorkspaceService: reading", () => {
  it("reads a file of the target and searches the target only", async () => {
    const { ref, service } = setup();
    expect(await service.readFile(ref, "src/a.ts")).toContain("const a");
    expect(await service.search(ref, "const")).toEqual([
      { path: "src/a.ts", line: 1, text: "const a = 1;" },
      { path: "src/a.ts", line: 2, text: "const b = 2;" },
    ]);
    expect(await service.search(ref, "secret")).toEqual([]);
    expect(await service.search(ref, "const", "**/*.md")).toEqual([]);
  });

  it.each(["../app-b/secret.txt", "../outside.txt", "/etc/passwd", "src/../../app-b/secret.txt"])(
    "refuses to read %s",
    async (path) => {
      const { ref, service } = setup();
      await expect(service.readFile(ref, path)).rejects.toBeInstanceOf(PathOutsideJailError);
    },
  );

  it("refuses a symlink that leaves the target, for a read, a write and an edit", async () => {
    const { ref, root, service } = setup();
    symlinkSync(join(root, "app-b"), join(root, "app-a/link"));
    symlinkSync(join(root, "outside.txt"), join(root, "app-a/file-link"));
    await expect(service.readFile(ref, "link/secret.txt")).rejects.toBeInstanceOf(
      PathOutsideJailError,
    );
    await expect(service.readFile(ref, "file-link")).rejects.toBeInstanceOf(PathOutsideJailError);
    await expect(service.writeFile(ref, "link/new.txt", "x")).rejects.toBeInstanceOf(
      PathOutsideJailError,
    );
    await expect(service.writeFile(ref, "link/deeper/new.txt", "x")).rejects.toBeInstanceOf(
      PathOutsideJailError,
    );
    await expect(service.editFile(ref, "file-link", "outside", "changed")).rejects.toBeInstanceOf(
      PathOutsideJailError,
    );
    expect(readFileSync(join(root, "outside.txt"), "utf8")).toBe("outside\n");
    expect(() => readFileSync(join(root, "app-b/new.txt"))).toThrow();
  });

  it("refuses a file larger than a read takes", async () => {
    const { ref, root, service } = setup();
    writeFileSync(join(root, "app-a/big.txt"), "x".repeat(1024 * 1024 + 1));
    await expect(service.readFile(ref, "big.txt")).rejects.toBeInstanceOf(FileTooLargeError);
  });
});

describe("WorkspaceService: writing", () => {
  it("writes and edits inside the target, creating directories", async () => {
    const { ref, root, service } = setup();
    await service.writeFile(ref, "src/deep/new.ts", "export {};\n");
    expect(readFileSync(join(root, "app-a/src/deep/new.ts"), "utf8")).toBe("export {};\n");
    await service.editFile(ref, "src/a.ts", "const b = 2;", "const b = 3;");
    expect(readFileSync(join(root, "app-a/src/a.ts"), "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  it("a write is idempotent: the same write twice leaves the same file", async () => {
    const { ref, root, service } = setup();
    await service.writeFile(ref, "x.ts", "one\n");
    await service.writeFile(ref, "x.ts", "one\n");
    expect(readFileSync(join(root, "app-a/x.ts"), "utf8")).toBe("one\n");
  });

  it.each(["gates.yaml", "GATES.yaml", "signers.jsonl", "eval/approvals.jsonl"])(
    "refuses to write %s: a boundary violation, not a file",
    async (path) => {
      const { ref, service } = setup();
      await expect(service.writeFile(ref, path, "x")).rejects.toBeInstanceOf(
        BoundaryViolationError,
      );
    },
  );

  it("refuses to edit a protected file and a file outside allowedPaths", async () => {
    const { ref, service } = setup("app-a", ["src/**"]);
    await expect(service.editFile(ref, "gates.yaml", "gates", "weak")).rejects.toBeInstanceOf(
      BoundaryViolationError,
    );
    await expect(service.writeFile(ref, "docs/x.md", "x")).rejects.toBeInstanceOf(
      BoundaryViolationError,
    );
    await service.writeFile(ref, "src/ok.ts", "x");
  });

  it("refuses an edit whose text is missing or not unique", async () => {
    const { ref, service } = setup();
    await expect(service.editFile(ref, "src/a.ts", "nope", "x")).rejects.toBeInstanceOf(
      EditNotApplicableError,
    );
    await expect(service.editFile(ref, "src/a.ts", "const", "let")).rejects.toBeInstanceOf(
      EditNotApplicableError,
    );
    await expect(service.editFile(ref, "src/a.ts", "", "x")).rejects.toBeInstanceOf(
      EditNotApplicableError,
    );
  });

  it("refuses content larger than a write takes", async () => {
    const { ref, service } = setup();
    await expect(
      service.writeFile(ref, "big.txt", "x".repeat(2 * 1024 * 1024 + 1)),
    ).rejects.toBeInstanceOf(FileTooLargeError);
  });
});

describe("WorkspaceService: the target", () => {
  it("accepts a directory of the repository, standalone and in a monorepo", async () => {
    const repo = monorepo();
    const service = new WorkspaceService();
    await service.checkTarget(repo.root, ".");
    await service.checkTarget(repo.root, "app-a");
    await service.checkTarget(repo.root, "packages/app-a");
  });

  it("refuses a missing directory, a file, a .. and a symlink that leaves the repository", async () => {
    const repo = monorepo();
    const service = new WorkspaceService();
    mkdirSync(join(scratchDir("sf-out-"), "x"));
    symlinkSync(scratchDir("sf-out-"), join(repo.root, "escape"));
    await expect(service.checkTarget(repo.root, "nope")).rejects.toBeInstanceOf(InvalidTargetError);
    await expect(service.checkTarget(repo.root, "package.json")).rejects.toBeInstanceOf(
      InvalidTargetError,
    );
    await expect(service.checkTarget(repo.root, "../x")).rejects.toBeInstanceOf(InvalidTargetError);
    await expect(service.checkTarget(repo.root, "escape")).rejects.toBeInstanceOf(
      InvalidTargetError,
    );
  });
});
