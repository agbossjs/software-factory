import { DecidedBy, Router } from "@agboss/core";
import type { InputOf, Route, RouterHandler } from "@agboss/core";
import { RunDelegatedSessionAction } from "../../actions/run-delegated-session.action.js";
import { ImplementerAgent } from "../../agents/implementer/implementer.agent.js";
import { NodeAutonomyMode } from "../../config/factory-config.js";
import { NodeAssignmentDto } from "../../dto/node-assignment.dto.js";

/** The one decision by code: a controlled node is a native agent, a delegated one a CLI session. */
@Router({
  name: "node-mode-router",
  description:
    "Sends a controlled node to the implementer agent and a delegated-cli node to a CLI session",
  decidedBy: DecidedBy.Code,
  input: { assignment: NodeAssignmentDto },
  routes: [ImplementerAgent, RunDelegatedSessionAction],
})
export class NodeModeRouter implements RouterHandler<NodeModeRouter> {
  route(input: InputOf<NodeModeRouter>): Route<NodeModeRouter> {
    return input.assignment.mode === NodeAutonomyMode.DelegatedCli
      ? RunDelegatedSessionAction
      : ImplementerAgent;
  }
}
