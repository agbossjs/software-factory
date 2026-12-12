import { ExecutionContext } from "@agboss/core";
import { Bool, List, Text } from "@agboss/core/dto";

/**
 * What every tool of an execution needs to find its worktree and its jail: identity and paths,
 * never a secret. `subPath` is "." or a relative subdirectory; `allowedPaths` are globs relative to
 * it; `allowCiWorkflowEdits` opens `.github/workflows` for Day-0 scaffolding only. The worktree itself is `<worktreeRoot>/<root execution id>`.
 */
export class FactoryExecutionContext extends ExecutionContext {
  @Text({ minLength: 1 })
  subPath!: string;

  @List(Text)
  allowedPaths!: string[];

  @Bool()
  allowCiWorkflowEdits!: boolean;
}
