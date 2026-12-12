import { ModelFailure, ModelProviderFailureError } from "@agboss/core/models";

/** The CLI started a tool of its own: the run is killed, the call fails. */
export class CliNativeToolError extends Error {
  constructor(readonly eventType: string) {
    super(
      `cli.native-tool-used: the CLI tried to run its own tool (${eventType}); the run was killed`,
    );
    this.name = "CliNativeToolError";
  }
}

/** The CLI's reply was not a valid turn (not retried). */
export class CliInvalidOutputError extends Error {
  constructor(reason: string, head: string) {
    super(`cli.invalid-output: ${reason}: ${head.slice(0, 500)}`);
    this.name = "CliInvalidOutputError";
  }
}

/** The CLI is missing, not logged in, or given an unknown model: say what to fix. */
export class CliSetupError extends Error {
  constructor(message: string) {
    super(`cli.setup: ${message}`);
    this.name = "CliSetupError";
  }
}

/** The factory profile left out `acknowledgeVendorTermsRisk: true`. */
export class RiskNotAcknowledgedError extends Error {
  constructor(vendor: string) {
    super(
      `cli.risk-not-acknowledged: ${vendor} needs acknowledgeVendorTermsRisk: true in the factory profile; read the vendor's terms first`,
    );
    this.name = "RiskNotAcknowledgedError";
  }
}

/** Structured failure details reported on stdout by a vendor CLI (Claude: an `is_error` result). */
export interface CliFailure {
  readonly status?: number;
  readonly type?: string;
  readonly message: string;
}

const RATE_LIMITED = /rate.?limit|usage limit|quota|too many requests|\b429\b/iu;
const TIMED_OUT = /\b408\b|request.?timeout/iu;
const SERVER_OVERLOAD = /\b5\d\d\b|overloaded|service unavailable|bad gateway|gateway timeout/iu;
const MODEL_UNKNOWN = /\b(?:unrecognized_model|model_not_found|not_found_error)\b/iu;
const NOT_LOGGED_IN =
  /not logged in|log ?in required|please (log ?in|sign in)|unauthori[sz]ed|\b401\b|authenticat/iu;

function formatFailure(stderr: string, structured: CliFailure | undefined): string {
  if (structured === undefined) return stderr;
  const head = [structured.status, structured.type]
    .filter((part) => part !== undefined && part !== "")
    .map(String)
    .join(" ");
  const line = head === "" ? structured.message : `api ${head}: ${structured.message}`;
  return [stderr, line].filter((part) => part.trim() !== "").join("\n");
}

function byStatus(
  vendor: string,
  loginHint: string,
  status: number,
  detail: string,
  cause: Error,
): Error {
  if (status === 401) return new CliSetupError(`${vendor} is not logged in: ${loginHint}`);
  if (status === 404)
    return new CliSetupError(`${vendor} does not know the model: ${detail.trim().slice(0, 300)}`);
  if (status === 408)
    return new ModelProviderFailureError({ failure: ModelFailure.Timeout, cause });
  if (status === 429)
    return new ModelProviderFailureError({ failure: ModelFailure.RateLimited, cause });
  if (status >= 500)
    return new ModelProviderFailureError({ failure: ModelFailure.ServerError, cause });
  return cause; // non-retryable 4xx (400, 403, 422, ...): neither transient nor unknown-model
}

function byType(
  vendor: string,
  loginHint: string,
  type: string | undefined,
  detail: string,
  cause: Error,
): Error | undefined {
  switch (type) {
    case "authentication_error":
      return new CliSetupError(`${vendor} is not logged in: ${loginHint}`);
    case "not_found_error":
      return new CliSetupError(`${vendor} does not know the model: ${detail.trim().slice(0, 300)}`);
    case "rate_limit_error":
      return new ModelProviderFailureError({ failure: ModelFailure.RateLimited, cause });
    case "timeout_error":
    case "request_timeout":
      return new ModelProviderFailureError({ failure: ModelFailure.Timeout, cause });
    case "overloaded_error":
    case "api_error":
      return new ModelProviderFailureError({ failure: ModelFailure.ServerError, cause });
    case "invalid_request_error":
    case "permission_error":
    case "request_too_large":
      return cause;
    default:
      return undefined;
  }
}

/** Classifies a failed CLI run by structured HTTP status / error type first, failing closed on ambiguous prose. */
export function classifyCliFailure(
  vendor: { readonly name: string; readonly loginHint: string },
  exitCode: number | null,
  stderr: string,
  structured: CliFailure | undefined,
): Error {
  const detail = formatFailure(stderr, structured);
  const cause = new Error(`${vendor.name} exited with ${String(exitCode)}: ${detail}`);
  if (structured !== undefined) {
    const status = structured.status;
    if (status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599) {
      return byStatus(vendor.name, vendor.loginHint, status, detail, cause);
    }
    const typed = byType(vendor.name, vendor.loginHint, structured.type?.trim(), detail, cause);
    if (typed !== undefined) return typed;
    if (NOT_LOGGED_IN.test(structured.message))
      return new CliSetupError(`${vendor.name} is not logged in: ${vendor.loginHint}`);
    const failure = RATE_LIMITED.test(detail)
      ? ModelFailure.RateLimited
      : TIMED_OUT.test(detail)
        ? ModelFailure.Timeout
        : ModelFailure.ServerError;
    return new ModelProviderFailureError({ failure, cause });
  }
  if (NOT_LOGGED_IN.test(detail))
    return new CliSetupError(`${vendor.name} is not logged in: ${vendor.loginHint}`);
  if (RATE_LIMITED.test(detail))
    return new ModelProviderFailureError({ failure: ModelFailure.RateLimited, cause });
  if (TIMED_OUT.test(detail))
    return new ModelProviderFailureError({ failure: ModelFailure.Timeout, cause });
  if (SERVER_OVERLOAD.test(detail))
    return new ModelProviderFailureError({ failure: ModelFailure.ServerError, cause });
  if (MODEL_UNKNOWN.test(detail))
    return new CliSetupError(
      `${vendor.name} does not know the model: ${detail.trim().slice(0, 300)}`,
    );
  return new ModelProviderFailureError({ failure: ModelFailure.ServerError, cause });
}
