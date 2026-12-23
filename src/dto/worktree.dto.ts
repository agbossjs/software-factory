import { Text } from "@agboss/core/dto";

/** The isolated worktree of one execution. */
export class WorktreeDto {
  @Text({ prompt: "the worktree's absolute path" })
  worktreePath!: string;

  @Text({ prompt: "the gitdir git registered for it: every git command of the factory names it" })
  gitDir!: string;

  @Text({
    prompt: "the digest of its git metadata when it was made: checked before any later git command",
  })
  metadataDigest!: string;

  @Text({ prompt: "the branch it lives on" })
  branch!: string;

  @Text({ prompt: "the ref it started from" })
  baseRef!: string;

  @Text({ prompt: "the commit it started at" })
  headSha!: string;
}
