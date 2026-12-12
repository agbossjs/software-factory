import { Text } from "@agboss/core/dto";

/** Where the factory works: a standalone repository (`subPath: "."`) or a directory of a monorepo. */
export class ProjectTargetDto {
  @Text({ prompt: "the local clone's root path, or the root of a cloned mirror", minLength: 1 })
  repoPath!: string;

  @Text({ prompt: "owner/repo on GitHub", optional: true })
  remoteSlug?: string;

  @Text({ prompt: "the branch worktrees start from", minLength: 1 })
  baseBranch!: string;

  @Text({
    prompt:
      '"." for a standalone repository, else a relative subdirectory such as "03-support-refund-desk"',
    minLength: 1,
  })
  subPath!: string;
}
