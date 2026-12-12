import { secret } from "@agboss/core";
import { ModelCost, ModelProvider, OpenRouterDriver } from "@agboss/core/models";
import { API_PROVIDER_POLICY } from "./provider-policy.js";

/** Any model on OpenRouter; the call's cost is what OpenRouter reports for it. */
@ModelProvider({
  name: "openrouter-api-model-provider",
  description: "OpenRouter: many models behind one metered key, each call priced by OpenRouter",
  driver: OpenRouterDriver({ apiKey: secret.optional("OPENROUTER_API_KEY") }),
  cost: ModelCost.fromResponse(),
  ...API_PROVIDER_POLICY,
})
export class OpenRouterApiModelProvider {}
