import { Integer, List, Nested, Text } from "@agboss/core/dto";
import { ExitReportDto } from "./exit-report.dto.js";
import { SessionDigestDto } from "./session-digest.dto.js";

/** What a delegated session handed back, the cage's findings with it. */
export class DelegatedSessionOutputDto {
  @Nested(ExitReportDto, { prompt: "the validated exit report" })
  report!: ExitReportDto;

  @Nested(SessionDigestDto, { prompt: "what the session did, from its stream" })
  digest!: SessionDigestDto;

  @Integer({ prompt: "the exit code of the layer-4 agboss check", min: 0 })
  postCheckExitCode!: number;
}

/** What a coding task leaves: the report, the changes, the project check. */
export class CodingTaskResultDto {
  @Nested(ExitReportDto, { prompt: "the node's exit report" })
  report!: ExitReportDto;

  @Nested(SessionDigestDto, {
    prompt: "the session's digest (a delegated node only)",
    optional: true,
  })
  digest?: SessionDigestDto;

  @List(Text, { prompt: "the files changed in the worktree" })
  changedFiles!: string[];

  @Text({ prompt: "the diff of the changes, cut at 200000 characters" })
  patch!: string;

  @Integer({ prompt: "the exit code of agboss check after the node", min: 0 })
  checkExitCode!: number;
}
