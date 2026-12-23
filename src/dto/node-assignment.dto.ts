import { Enum, Float, Integer, Text } from "@agboss/core/dto";
import {
  DelegatedCliKind,
  FACTORY_ROLES,
  IsolationMode,
  NodeAutonomyMode,
} from "../config/factory-config.js";

/** How one role runs in this execution: its profile entry, resolved once and kept in the history. */
export class NodeAssignmentDto {
  @Enum(FACTORY_ROLES, { prompt: "the role" })
  role!: (typeof FACTORY_ROLES)[number];

  @Enum(NodeAutonomyMode, { prompt: "how the node runs" })
  mode!: NodeAutonomyMode;

  @Text({ prompt: "the model (or the CLI's model) of the role" })
  model!: string;

  @Enum(DelegatedCliKind, { prompt: "the CLI of a delegated session", optional: true })
  delegatedCli?: DelegatedCliKind;

  @Float({ prompt: "the USD ceiling of the node", min: 0 })
  maxUsd!: number;

  @Integer({ prompt: "the token ceiling of the node", min: 1 })
  maxTokens!: number;

  @Float({ prompt: "the wall time ceiling of the node, seconds", min: 0 })
  timeoutSeconds!: number;

  @Enum(IsolationMode, { prompt: "where a delegated session of the node runs" })
  isolation!: IsolationMode;

  @Float({ prompt: "the silence after which a delegated session is killed, seconds", min: 0 })
  stallSeconds!: number;
}
