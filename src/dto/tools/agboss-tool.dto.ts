import { Enum, Integer, List, Text } from "@agboss/core/dto";

export const INSPECT_COMMANDS = [
  "check",
  "describe",
  "explain",
  "gate check",
  "eval surfaces",
  "eval plan",
  "eval review --list",
  "eval calibrate",
  "eval diff",
] as const;

export const SCAFFOLD_COMMANDS = [
  "create",
  "generate",
  "eval seed",
  "eval seed-judge",
  "eval migrate-cases",
] as const;

export class InspectProjectDto {
  @Enum(INSPECT_COMMANDS, { prompt: "the read-only agboss command to run in the target" })
  command!: (typeof INSPECT_COMMANDS)[number];

  @List(Text, {
    prompt: "extra arguments (a rule code for explain, a workflow name)",
    optional: true,
  })
  args?: string[];
}

export class ScaffoldProjectDto {
  @Enum(SCAFFOLD_COMMANDS, { prompt: "the scaffold or seed command to run in the target" })
  command!: (typeof SCAFFOLD_COMMANDS)[number];

  @List(Text, {
    prompt: "arguments of the command (a component kind and its name for generate)",
    optional: true,
  })
  args?: string[];
}

export class AgbossOutputDto {
  @Integer({ prompt: "the exit code", min: 0 })
  exitCode!: number;

  @Text({ prompt: "what the command printed, cut to its first 20000 characters" })
  output!: string;
}

export class ProjectTestsDto {
  @Text({ prompt: "why the tests are run (shown in the trace)", optional: true })
  note?: string;
}

export class TestRunDto {
  @Integer({ prompt: "the test command's exit code", min: 0 })
  exitCode!: number;

  @Text({ prompt: "the end of what the tests printed" })
  output!: string;
}
