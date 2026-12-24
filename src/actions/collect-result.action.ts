import {
  Action,
  Idempotency,
  optional,
  type ActionHandler,
  type InputOf,
  type OutputOf,
} from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { FactoryExecutionContext } from "../contexts/factory-execution.context.js";
import { CodingTaskResultDto, DelegatedSessionOutputDto } from "../dto/coding-task-result.dto.js";
import { CodingTaskDto } from "../dto/coding-task.dto.js";
import { ExitReportDto } from "../dto/exit-report.dto.js";
import { WorktreeDto } from "../dto/worktree.dto.js";
import { AgbossCliReadPort } from "../services/agboss-cli/agboss-cli.ports.js";
import {
  GitWorktreeReadPort,
  GitWorktreeWritePort,
  type WorktreeRef,
} from "../services/git/git-worktree.ports.js";
import { HeavySlotService } from "../services/heavy-slot/heavy-slot.service.js";
import { join } from "node:path";
import { BoundaryViolationError, InvalidTargetError } from "../errors/factory-errors.js";
import { violations } from "../services/workspace/boundary-policy.js";
import { metadataChangeOf, metadataUnchanged } from "../services/git/git-integrity.js";
import { policyOf } from "../tools/execution-workspace.js";

const MAX_PATCH_CHARS = 200_000;

/**
 * The end of a coding node, whatever mode it ran in: the changes of the worktree (paths and a
 * diff), a fresh `$0` `agboss check --json` of the target under a heavy-check slot, and then the
 * worktree is removed: the result travels as a value.
 */
@Action({
  name: "collect-result-action",
  description:
    "Collects the node's exit report, the worktree's changes and the project check of the target",
  effect: "at-least-once",
  reason:
    "A repeat re-reads the worktree and re-runs the project check; it holds an expiring heavy-check slot",
  timeout: minutes(20),
  input: {
    task: CodingTaskDto,
    worktree: WorktreeDto,
    report: optional(ExitReportDto),
    session: optional(DelegatedSessionOutputDto),
  },
  output: CodingTaskResultDto,
  deps: [
    GitWorktreeReadPort,
    GitWorktreeWritePort,
    AgbossCliReadPort,
    HeavySlotService,
    FactoryExecutionContext,
    Idempotency,
  ],
})
export class CollectResultAction implements ActionHandler<CollectResultAction> {
  constructor(
    private readonly gitReads: GitWorktreeReadPort,
    private readonly gitWrites: GitWorktreeWritePort,
    private readonly agboss: AgbossCliReadPort,
    private readonly slots: HeavySlotService,
    private readonly context: FactoryExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute(input: InputOf<CollectResultAction>): Promise<OutputOf<CollectResultAction>> {
    const { worktreePath, headSha } = input.worktree;
    const worktree = { worktreePath, gitDir: input.worktree.gitDir };
    const report = input.session?.report ?? input.report;
    if (report === undefined) throw new Error("a coding node ended without an exit report");
    // the target's code may have run in the worktree since it was made (a session, npm test,
    // agboss check): before git is asked anything, its metadata must be as made and no .git may
    // stand below the root — else no git command runs here, and the worktree goes
    await this.#refuseTampered(worktree, input.worktree.metadataDigest);
    const status = (await this.gitReads.status(worktree)).map((entry) => entry.path);
    const committed = await this.gitReads.diffNames(worktree, headSha);
    const changed = [...new Set([...status, ...committed])].sort();
    // whatever ran in the worktree since the node ended is not trusted: the boundary is checked again here
    const named = violations(changed, policyOf(this.context));
    // a link is never the node's to make, whatever ran it (a session, or the target's code after
    // it: npm test, agboss check) — on disk, in the index or in a commit since the worktree was made
    const links = (await this.gitReads.linksAmong(worktree, changed, [headSha, "HEAD"]))
      .filter((path) => !named.includes(path))
      .map((path) => `${path} (a symbolic or hard link made or changed)`);
    if (named.length + links.length > 0) throw new BoundaryViolationError([...named, ...links]);
    const patch = (await this.gitWrites.preparePatch(worktree, headSha)).slice(0, MAX_PATCH_CHARS);
    const check = await this.slots.withSlot(this.context.signal, () =>
      this.agboss.checkJson({ worktreePath, cwd: join(worktreePath, this.context.subPath) }),
    );
    // the result is a value now: the worktree has done its job
    await this.idempotency.fenced("remove-worktree", () =>
      this.gitWrites.removeWorktree({
        repoPath: input.task.target.repoPath,
        executionId: this.context.root.executionId,
        gitDir: input.worktree.gitDir,
      }),
    );
    return {
      report,
      ...(input.session === undefined ? {} : { digest: input.session.digest }),
      changedFiles: changed,
      patch,
      checkExitCode: check.exitCode,
    };
  }

  async #refuseTampered(worktree: WorktreeRef, made: string): Promise<void> {
    const nested = await this.gitReads.nestedGitEntries(worktree);
    const digest = await this.gitReads.metadataDigest(worktree).catch((error: unknown) => {
      if (error instanceof InvalidTargetError) return error;
      throw error;
    });
    const unchanged = typeof digest === "string" && metadataUnchanged(made, digest);
    if (nested.length === 0 && unchanged) return;
    const what =
      typeof digest === "string" ? metadataChangeOf(made, digest, worktree.gitDir) : digest.message;
    const refusal = new BoundaryViolationError([
      ...(unchanged ? [] : [`.git (the worktree's git metadata changed: ${what})`]),
      ...nested.map((entry) =>
        entry.unreadable === true
          ? `${entry.path} (a directory that cannot be read)`
          : `${entry.path} (a .git entry inside the worktree)`,
      ),
    ]);
    try {
      // no git command in a tampered tree: the files go by file-system operations only
      await this.idempotency.fenced("discard-tampered-worktree", () =>
        this.gitWrites.discardTampered(worktree),
      );
    } catch (cleanup) {
      Object.assign(refusal, { cause: cleanup });
    }
    throw refusal;
  }
}
