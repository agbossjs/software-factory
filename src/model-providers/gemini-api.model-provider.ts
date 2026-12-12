import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenAiCompatibleDriver } from "@agboss/core/models";
import { usd } from "@agboss/core/units";
import { API_PROVIDER_POLICY } from "./provider-policy.js";

/**
 * Gemini on Google's API, through its OpenAI-compatible endpoint (`@agboss/core` 0.1.2 has no
 * native Gemini driver). Priced from the table, USD per million tokens: check it before real use.
 */
@ModelProvider({
  name: "gemini-api-model-provider",
  description: "Gemini models on Google's metered API (OpenAI-compatible endpoint)",
  driver: OpenAiCompatibleDriver({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    apiKey: secret.optional("GEMINI_API_KEY"),
  }),
  cost: ModelCost.fromPrices({
    "gemini-3-pro": { inputPerMillion: usd(2), outputPerMillion: usd(12) },
    "gemini-3-flash": { inputPerMillion: usd(0.3), outputPerMillion: usd(2.5) },
  }),
  ...API_PROVIDER_POLICY,
})
export class GeminiApiModelProvider {}
