import { List, Text } from "@agboss/core/dto";

/** What every coding node hands back, native `@Agent` or a delegated CLI session alike. */
export class ExitReportDto {
  @Text({ prompt: "what was done, in a few sentences" })
  summary!: string;

  @List(Text, { prompt: "the files changed, relative to the target" })
  filesChanged!: string[];

  @List(Text, { prompt: "the commands run" })
  commandsRun!: string[];

  @List(Text, { prompt: "the decisions made and why" })
  decisionsMade!: string[];

  @List(Text, { prompt: "surprises or blockers met" })
  surprisesOrBlockers!: string[];

  @List(Text, { prompt: "risks that remain" })
  residualRisks!: string[];
}
