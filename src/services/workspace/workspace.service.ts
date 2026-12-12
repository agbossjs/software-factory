import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { AllowAmbientEffects, Injectable } from "@agboss/core";
import {
  BoundaryViolationError,
  EditNotApplicableError,
  FileTooLargeError,
  InvalidTargetError,
  PathOutsideJailError,
} from "../../errors/factory-errors.js";
import { violationOf } from "./boundary-policy.js";
import { matchesGlob } from "./globs.js";
import { jailedPath, normalizeSubPath } from "./paths.js";
import {
  WorkspaceReadPort,
  WorkspaceWritePort,
  type SearchHit,
  type WorkspaceRef,
} from "./workspace.ports.js";

const MAX_READ_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_HITS = 50;
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".factory",
]);

/** The deepest existing ancestor of `path` (itself when it exists), resolved through symlinks. */
async function realExisting(path: string): Promise<string> {
  let probe = path;
  for (;;) {
    try {
      return await realpath(probe);
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return probe;
      probe = parent;
    }
  }
}

/** Refuses a path whose real location (symlinks followed) is outside the target directory. */
async function assertInside(ref: WorkspaceRef, absolute: string, requested: string): Promise<void> {
  const root = await realpath(join(ref.worktreePath, ref.policy.subPath));
  const real = await realExisting(absolute);
  if (real !== root && !real.startsWith(root + sep)) throw new PathOutsideJailError(requested);
}

async function locate(
  ref: WorkspaceRef,
  requested: string,
): Promise<{ absolute: string; relative: string }> {
  const relative = jailedPath(ref.policy.subPath, requested);
  const absolute = resolve(ref.worktreePath, relative);
  await assertInside(ref, absolute, requested);
  return { absolute, relative };
}

function assertWritable(ref: WorkspaceRef, relative: string): void {
  if (violationOf(relative, ref.policy) !== undefined) throw new BoundaryViolationError([relative]);
}

async function* walk(
  directory: string,
  prefix: string,
): AsyncGenerator<{ absolute: string; relative: string }> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name))
        yield* walk(join(directory, entry.name), `${prefix}${entry.name}/`);
    } else if (entry.isFile()) {
      yield { absolute: join(directory, entry.name), relative: `${prefix}${entry.name}` };
    }
  }
}

/**
 * Files of an execution's worktree, as a reading and a writing port. It does file I/O itself
 * (`@AllowAmbientEffects`); every path is jailed to the target directory twice, by its name and
 * by where it really is, and a write goes through the boundary policy.
 */
@Injectable({
  effect: "writes-idempotent",
  reason:
    "a write names one file of the execution's own worktree: repeating it leaves the same file",
  injectAs: [WorkspaceReadPort, WorkspaceWritePort],
})
@AllowAmbientEffects({ reason: "reads and writes files inside the execution's git worktree" })
export class WorkspaceService implements WorkspaceReadPort, WorkspaceWritePort {
  async checkTarget(worktreePath: string, subPath: string): Promise<void> {
    const normalized = normalizeSubPath(subPath);
    const root = await realpath(worktreePath);
    let real: string;
    try {
      real = await realpath(join(worktreePath, normalized));
    } catch {
      throw new InvalidTargetError(
        `the target directory "${normalized}" does not exist in the repository`,
      );
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new InvalidTargetError(
        `the target directory "${normalized}" leaves the repository through a symlink`,
      );
    }
    if (!(await stat(real)).isDirectory())
      throw new InvalidTargetError(`"${normalized}" is not a directory`);
  }

  async readFile(ref: WorkspaceRef, path: string): Promise<string> {
    const { absolute } = await locate(ref, path);
    const { size } = await stat(absolute);
    if (size > MAX_READ_BYTES) throw new FileTooLargeError(path, MAX_READ_BYTES);
    return readFile(absolute, "utf8");
  }

  async search(ref: WorkspaceRef, query: string, glob?: string): Promise<readonly SearchHit[]> {
    const root = join(ref.worktreePath, ref.policy.subPath);
    await assertInside(ref, root, ".");
    const hits: SearchHit[] = [];
    for await (const file of walk(root, "")) {
      if (glob !== undefined && !matchesGlob(file.relative, glob)) continue;
      if ((await stat(file.absolute)).size > MAX_READ_BYTES) continue;
      const text = await readFile(file.absolute, "utf8");
      const lines = text.split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.includes(query))
          hits.push({ path: file.relative, line: index + 1, text: line.slice(0, 300) });
        if (hits.length >= MAX_HITS) return hits;
      }
    }
    return hits;
  }

  async writeFile(ref: WorkspaceRef, path: string, content: string): Promise<void> {
    if (Buffer.byteLength(content) > MAX_WRITE_BYTES)
      throw new FileTooLargeError(path, MAX_WRITE_BYTES);
    const { absolute, relative } = await locate(ref, path);
    assertWritable(ref, relative);
    await mkdir(dirname(absolute), { recursive: true });
    await assertInside(ref, absolute, path);
    await writeFile(absolute, content, "utf8");
  }

  async editFile(ref: WorkspaceRef, path: string, oldText: string, newText: string): Promise<void> {
    const { absolute, relative } = await locate(ref, path);
    assertWritable(ref, relative);
    const current = await readFile(absolute, "utf8");
    const first = current.indexOf(oldText);
    if (oldText === "" || first === -1)
      throw new EditNotApplicableError(path, "the text to replace is not in the file");
    if (current.indexOf(oldText, first + 1) !== -1) {
      throw new EditNotApplicableError(path, "the text to replace is not unique");
    }
    await writeFile(
      absolute,
      current.slice(0, first) + newText + current.slice(first + oldText.length),
      "utf8",
    );
  }
}
