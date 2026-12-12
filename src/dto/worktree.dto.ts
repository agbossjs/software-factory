import { Text } from "@agboss/core/dto";

/** The isolated worktree of one execution. */
export class WorktreeDto {
  @Text({ prompt: "the worktree's absolute path" })
  worktreePath!: string;

  @Text({ prompt: "the branch it lives on" })
  branch!: string;

  @Text({ prompt: "the ref it started from" })
  baseRef!: string;

  @Text({ prompt: "the commit it started at" })
  headSha!: string;
}
