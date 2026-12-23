import { DelegatedCliKind } from "../../../config/factory-config.js";
import type { UpstreamAuth } from "./model-proxy.js";
import type { ModelFlavor } from "./model-request-policy.js";

/** A credential the factory can hold for a vendor: the variable it is read from, and how it is sent. */
export interface VendorCredential {
  readonly variable: string;
  readonly auth: UpstreamAuth;
}

/**
 * How a vendor CLI is fronted by the model proxy: it is pointed at the proxy (`baseUrlVariable`,
 * with `baseUrlPath` appended) and given the run's token in `tokenVariable` instead of a key; the
 * proxy holds the real credential (the first of `credentials` set in the factory's environment),
 * serves `routes` only, and talks to `upstream`. `env` quiets what the CLI would send elsewhere.
 */
export interface VendorFronting {
  readonly upstream: string;
  /** Which API's bodies the proxy checks. */
  readonly flavor: ModelFlavor;
  readonly routes: readonly string[];
  readonly baseUrlVariable: string;
  readonly baseUrlPath: string;
  readonly tokenVariable: string;
  readonly credentials: readonly VendorCredential[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The vendors whose CLI can run in a sandbox without its credential: `undefined` for one that cannot
 * be pointed at a proxy that injects the credential (agy) — it is refused in `container` and
 * `os-sandbox`, and on the host anyway (its tools cannot be restricted). codex is fronted with an
 * API key only: a ChatGPT login talks to chatgpt.com, which no proxy can narrow to model calls.
 */
export const VENDOR_FRONTING: Readonly<Record<DelegatedCliKind, VendorFronting | undefined>> = {
  [DelegatedCliKind.Claude]: {
    upstream: "https://api.anthropic.com",
    flavor: "anthropic",
    routes: ["POST /v1/messages", "POST /v1/messages/count_tokens"],
    baseUrlVariable: "ANTHROPIC_BASE_URL",
    baseUrlPath: "",
    tokenVariable: "ANTHROPIC_API_KEY",
    credentials: [
      { variable: "ANTHROPIC_API_KEY", auth: "x-api-key" },
      { variable: "CLAUDE_CODE_OAUTH_TOKEN", auth: "bearer-oauth" },
      { variable: "ANTHROPIC_AUTH_TOKEN", auth: "bearer" },
    ],
    env: {
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  },
  [DelegatedCliKind.Codex]: {
    upstream: "https://api.openai.com",
    flavor: "openai",
    routes: ["POST /v1/responses", "POST /v1/chat/completions"],
    baseUrlVariable: "OPENAI_BASE_URL",
    baseUrlPath: "/v1",
    tokenVariable: "OPENAI_API_KEY",
    credentials: [
      { variable: "OPENAI_API_KEY", auth: "bearer" },
      { variable: "CODEX_API_KEY", auth: "bearer" },
    ],
    env: {},
  },
  [DelegatedCliKind.Agy]: undefined,
};

/** The credential the factory holds for a vendor, from its environment: the first one set. */
export function credentialOf(
  fronting: VendorFronting,
  source: NodeJS.ProcessEnv,
): { readonly value: string; readonly auth: UpstreamAuth } | undefined {
  for (const credential of fronting.credentials) {
    const value = source[credential.variable];
    if (value !== undefined && value !== "") return { value, auth: credential.auth };
  }
  return undefined;
}
