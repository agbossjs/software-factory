import type { BoundaryPolicy } from "../workspace/boundary-policy.js";
import { effectiveAllowedGlobs } from "../workspace/boundary-policy.js";
import { EXIT_REPORT_INSTRUCTIONS } from "./exit-report.js";

/** The prompt of one delegated session: the task, the jail, what is never touched, how to report. */
export function buildSessionPrompt(task: string, policy: BoundaryPolicy): string {
  return [
    "You are working inside one git worktree of a project. Work only inside the current directory.",
    `Change only files matching: ${effectiveAllowedGlobs(policy).join(", ")}.`,
    "Never create, edit or delete gates.yaml, signers.jsonl, eval/approvals.jsonl, anything under .git or .github. Never run agboss eval approve, agboss eval deprecate, agboss signers or anything about a holdout.",
    "Do not commit and do not push. Leave your changes in the working tree.",
    "",
    "Task:",
    task,
    "",
    EXIT_REPORT_INSTRUCTIONS,
  ].join("\n");
}
