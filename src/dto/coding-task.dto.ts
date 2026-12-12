import { Enum, Nested, Text } from "@agboss/core/dto";
import { FACTORY_ROLES } from "../config/factory-config.js";
import { ProjectTargetDto } from "./project-target.dto.js";

/** One coding task of the factory: what to do, where, and as which role. */
export class CodingTaskDto {
  @Text({ prompt: "what to change, in the words of a developer", minLength: 1 })
  task!: string;

  @Nested(ProjectTargetDto, { prompt: "the repository and the directory to work in" })
  target!: ProjectTargetDto;

  @Enum(FACTORY_ROLES, { prompt: "the role that does it" })
  role!: (typeof FACTORY_ROLES)[number];
}
