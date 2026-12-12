import { AllowAmbientEffects, AllowInProcessState, Clock, Logger } from "@agboss/core";
import { ModelProvider } from "@agboss/core/models";
import type {
  ModelProviderHandler,
  ModelProviderRequest,
  ModelProviderResponse,
} from "@agboss/core/models";
import { completeViaCli, type Finding, type VendorSpec } from "./cli-turn.js";
import { CliNativeToolError, RiskNotAcknowledgedError, type CliFailure } from "./errors.js";
import { CLAUDE_NOTICE, warn } from "./notice.js";
import { CLI_PROVIDER_POLICY } from "./provider-policy.js";
import { isJson } from "./strict-schema.js";
import { FactoryProfileService } from "../../services/profile/factory-profile.service.js";

/** The tool the CLI itself uses to hand back `--json-schema` output: not a tool of the model's. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

function checkAssistantTools(event: Record<string, unknown>): void {
  const message = event["message"];
  if (event["type"] !== "assistant" || !isJson(message) || !Array.isArray(message["content"]))
    return;
  for (const block of message["content"] as unknown[]) {
    if (isJson(block) && block["type"] === "tool_use" && block["name"] !== STRUCTURED_OUTPUT_TOOL) {
      throw new CliNativeToolError(`tool_use:${String(block["name"])}`);
    }
  }
}

function findingOf(
  result: Record<string, unknown> | undefined,
  toolsOff: boolean,
): Finding | undefined {
  // fail closed: no confirmation that the tools are off, no answer
  if (!toolsOff || result === undefined || result["is_error"] === true) return undefined;
  const u = isJson(result["usage"]) ? result["usage"] : {};
  const read = Number(u["cache_read_input_tokens"] ?? 0);
  const write = Number(u["cache_creation_input_tokens"] ?? 0);
  return {
    reply: result["structured_output"] ?? result["result"],
    usage: {
      inputTokens: Number(u["input_tokens"] ?? 0) + read + write,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      outputTokens: Number(u["output_tokens"] ?? 0), // total_cost_usd is an API-price estimate: ignored
    },
  };
}

function claudeReader(): {
  onEvent: (event: unknown) => void;
  finding: () => Finding | undefined;
  failure: () => CliFailure | undefined;
} {
  let result: Record<string, unknown> | undefined;
  let apiError: { readonly status?: number; readonly type?: string } | undefined;
  let toolsOff = false; // the init event listed no tool: the CLI itself confirms they are off
  return {
    onEvent: (event) => {
      if (!isJson(event)) return;
      checkAssistantTools(event);
      if (event["is_api_error_message"] === true) {
        apiError = {
          status:
            typeof event["api_error_status"] === "number" ? event["api_error_status"] : undefined,
          type: typeof event["api_error_type"] === "string" ? event["api_error_type"] : undefined,
        };
      }
      if (
        event["type"] === "system" &&
        event["subtype"] === "init" &&
        Array.isArray(event["tools"])
      ) {
        // exactly the structured-output tool may be listed (Claude docs), by its known name
        const others = event["tools"].filter((tool) => tool !== STRUCTURED_OUTPUT_TOOL);
        if (others.length > 0) throw new CliNativeToolError("init:tools-listed");
        toolsOff = true;
      }
      if (event["type"] === "result") result = event;
    },
    failure: () => {
      if (result?.["is_error"] !== true) return undefined;
      return {
        status:
          typeof result["api_error_status"] === "number"
            ? result["api_error_status"]
            : apiError?.status,
        type:
          typeof result["api_error_type"] === "string" ? result["api_error_type"] : apiError?.type,
        message: typeof result["result"] === "string" ? result["result"] : "",
      };
    },
    finding: () => findingOf(result, toolsOff),
  };
}

const CLAUDE: VendorSpec = {
  name: "claude",
  prefix: "claude-cli",
  binaryEnv: "AGBOSS_CLAUDE_BINARY",
  defaultBinary: "claude",
  extraEnv: ["CLAUDE_CONFIG_DIR"],
  loginHint: "run `claude auth login`",
  inlineSchema: false,
  // no --bare: bare mode never reads the subscription login
  args: ({ schema, instructions, model }) =>
    Promise.resolve([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--json-schema",
      JSON.stringify(schema),
      "--safe-mode",
      "--tools",
      "",
      "--disallowedTools",
      "mcp__*",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--disable-slash-commands",
      "--no-session-persistence",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--system-prompt",
      instructions,
      ...(model === undefined ? [] : ["--model", model]),
    ]),
  stdin: ({ body }) => body,
  reader: claudeReader,
};

/**
 * `claude -p` on a Claude plan, tools off, an `@Agent`'s own tools emulated. Anthropic's terms
 * prohibit this for third-party products (see the startup warning): a call runs only when the
 * factory profile says `acknowledgeVendorTermsRisk: true`, and fails closed before any process starts otherwise.
 */
@ModelProvider({
  name: "claude-cli-model-provider",
  description:
    "Your own claude CLI (claude -p) on your own plan; demo / local only, terms risk acknowledged",
  ...CLI_PROVIDER_POLICY,
  deps: [Logger, Clock, FactoryProfileService],
})
@AllowInProcessState({
  reason:
    "one CLI process at a time in this process (a FIFO mutex) and a registry of live child process groups killed on exit: both belong to this process by nature, nothing of them outlives it",
})
@AllowAmbientEffects({
  reason:
    "runs the user's own claude binary as a child process (spawn, process groups, a temp directory) and reads its process variables for the binary name and its login directory",
})
export class ClaudeCliModelProvider implements ModelProviderHandler {
  constructor(
    logger: Logger,
    private readonly clock: Clock,
    private readonly profiles: FactoryProfileService,
  ) {
    warn(logger, clock, CLAUDE_NOTICE);
  }

  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const profile = await this.profiles.current();
    if (!profile.acknowledgeVendorTermsRisk) throw new RiskNotAcknowledgedError("claude-cli");
    return completeViaCli(CLAUDE, request, this.clock);
  }
}
