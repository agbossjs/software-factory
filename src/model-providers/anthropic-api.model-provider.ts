import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenAiCompatibleDriver } from "@agboss/core/models";
import { usd } from "@agboss/core/units";
import { API_PROVIDER_POLICY } from "./provider-policy.js";

/**
 * Claude on Anthropic's API, through its OpenAI-compatible endpoint (`@agboss/core` 0.1.2 has no
 * native Anthropic driver). Metered: calls are priced from the table below, USD per million
 * tokens — the vendor's list prices, to be checked against your contract before real use.
 */
@ModelProvider({
  name: "anthropic-api-model-provider",
  description: "Claude models on Anthropic's metered API (OpenAI-compatible endpoint)",
  driver: OpenAiCompatibleDriver({
    baseUrl: "https://api.anthropic.com/v1/",
    apiKey: secret.optional("ANTHROPIC_API_KEY"),
  }),
  cost: ModelCost.fromPrices({
    "claude-sonnet-5-5": { inputPerMillion: usd(3), outputPerMillion: usd(15) },
    "claude-opus-5-5": { inputPerMillion: usd(15), outputPerMillion: usd(75) },
  }),
  ...API_PROVIDER_POLICY,
})
export class AnthropicApiModelProvider {}
