import { DelegatedCliKind } from "../../../config/factory-config.js";

/**
 * What a vendor CLI needs to reach its model from inside a sandbox, and nothing more: the hosts of
 * its model API (HTTPS, port 443) and the names of the variables that carry its credentials. A
 * sandbox hides `HOME`, so the CLI's saved login is not there: it authenticates with these
 * variables, passed by name — their values never stand on a command line.
 */
export interface VendorAccess {
  readonly hosts: readonly string[];
  readonly credentialVariables: readonly string[];
}

export const VENDOR_ACCESS: Readonly<Record<DelegatedCliKind, VendorAccess>> = {
  [DelegatedCliKind.Claude]: {
    hosts: ["api.anthropic.com"],
    credentialVariables: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  },
  [DelegatedCliKind.Codex]: {
    hosts: ["api.openai.com", "chatgpt.com"],
    credentialVariables: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  },
  [DelegatedCliKind.Agy]: {
    hosts: [
      "generativelanguage.googleapis.com",
      "cloudcode-pa.googleapis.com",
      "oauth2.googleapis.com",
    ],
    credentialVariables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
};
