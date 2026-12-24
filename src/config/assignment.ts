import type { NodeAssignmentDto } from "../dto/node-assignment.dto.js";
import { stallSecondsOf, type FactoryProfile, type FactoryRole } from "./factory-config.js";

/** The role's profile entry as the workflow carries it. */
export function assignmentOf(profile: FactoryProfile, role: FactoryRole): NodeAssignmentDto {
  const config = profile.roles[role];
  return {
    role,
    mode: config.mode,
    model: config.model,
    ...(config.delegatedCli === undefined ? {} : { delegatedCli: config.delegatedCli }),
    maxUsd: config.maxUsd,
    maxTokens: config.maxTokens,
    timeoutSeconds: config.timeoutSeconds,
    stallSeconds: stallSecondsOf(config),
    isolation: profile.isolation,
  };
}
