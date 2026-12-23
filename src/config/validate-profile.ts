import { InvalidProfileError, VendorTermsNotAcknowledgedError } from "../errors/factory-errors.js";
import { containerOf } from "./validate-container.js";
import {
  ConcurrencyStrategy,
  DelegatedCliKind,
  FACTORY_ROLES,
  IsolationMode,
  NodeAutonomyMode,
  SUPPORTS_HOST_TOOL_RESTRICTION,
  VENDOR_TERMS_URLS,
  type ContainerSettings,
  type OsSandboxSettings,
  type FactoryProfile,
  type FactoryRole,
  type RoleConfig,
} from "./factory-config.js";

type Json = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isMember = <T extends string>(
  values: Readonly<Record<string, T>>,
  value: unknown,
): value is T => typeof value === "string" && (Object.values(values) as string[]).includes(value);

/** Model-string prefixes that run a vendor CLI on a subscription (`claude-cli/…`). */
const SUBSCRIPTION_PREFIXES = ["claude-cli/", "codex-cli/", "agy-cli/", "gemini-cli/"] as const;
const RISKY_PREFIXES = ["claude-cli/", "agy-cli/", "gemini-cli/"] as const;
const RISKY_KINDS: readonly DelegatedCliKind[] = [DelegatedCliKind.Claude, DelegatedCliKind.Agy];

const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

function roleOf(role: FactoryRole, raw: unknown, issues: string[]): RoleConfig | undefined {
  if (!isRecord(raw)) {
    issues.push(`roles.${role} is missing`);
    return undefined;
  }
  const before = issues.length;
  const { mode, model, delegatedCli, maxUsd, maxTokens, timeoutSeconds, stallSeconds } = raw;
  if (!isMember(NodeAutonomyMode, mode)) issues.push(`roles.${role}.mode is not a node mode`);
  if (typeof model !== "string" || model.trim() === "") issues.push(`roles.${role}.model is empty`);
  if (!positive(maxUsd)) issues.push(`roles.${role}.maxUsd must be a positive number`);
  if (!positive(maxTokens) || !Number.isInteger(maxTokens)) {
    issues.push(`roles.${role}.maxTokens must be a positive integer`);
  }
  if (!positive(timeoutSeconds))
    issues.push(`roles.${role}.timeoutSeconds must be a positive number`);
  if (stallSeconds !== undefined && !positive(stallSeconds)) {
    issues.push(`roles.${role}.stallSeconds must be a positive number`);
  }
  if (delegatedCli !== undefined && !isMember(DelegatedCliKind, delegatedCli)) {
    issues.push(`roles.${role}.delegatedCli is not a known CLI`);
  }
  if (mode === NodeAutonomyMode.DelegatedCli && delegatedCli === undefined) {
    issues.push(`roles.${role}.delegatedCli is required for mode delegated-cli`);
  }
  if (mode !== NodeAutonomyMode.DelegatedCli && delegatedCli !== undefined) {
    issues.push(`roles.${role}.delegatedCli is only for mode delegated-cli`);
  }
  if (
    mode === NodeAutonomyMode.ControlledCli &&
    typeof model === "string" &&
    model.startsWith("agy-cli/")
  ) {
    // agboss#1221: no flag turns agy's own tools off, so it only runs as a delegated session
    issues.push(
      `roles.${role}: agy has no tools-off flag, controlled-cli refuses it (use delegated-cli)`,
    );
  }
  if (issues.length > before) return undefined;
  return raw as unknown as RoleConfig;
}

/** The profile's `osSandbox:` mapping: only under `isolation: os-sandbox`, only known keys, a boolean flag. */
function osSandboxOf(
  mode: IsolationMode,
  raw: unknown,
  issues: string[],
): OsSandboxSettings | undefined {
  if (raw === undefined) return undefined;
  if (mode !== IsolationMode.OsSandbox) {
    issues.push(`osSandbox is only for isolation: ${IsolationMode.OsSandbox}`);
    return undefined;
  }
  if (!isRecord(raw)) {
    issues.push("osSandbox must be a mapping");
    return undefined;
  }
  const before = issues.length;
  for (const key of Object.keys(raw)) {
    if (key !== "acceptUntrackedSpawnRisk")
      issues.push(`osSandbox.${key} is not an OS sandbox setting`);
  }
  const accept = raw["acceptUntrackedSpawnRisk"];
  if (accept !== undefined && typeof accept !== "boolean") {
    issues.push("osSandbox.acceptUntrackedSpawnRisk must be true or false");
  }
  return issues.length > before ? undefined : { acceptUntrackedSpawnRisk: accept === true };
}

/** The identity a role runs under: two roles with the same one share a session's account and model. */
const identityOf = (role: RoleConfig): string =>
  `${role.mode}|${role.delegatedCli ?? ""}|${role.model}`;

const usesRiskyCli = (role: RoleConfig): boolean =>
  (role.delegatedCli !== undefined && RISKY_KINDS.includes(role.delegatedCli)) ||
  RISKY_PREFIXES.some((prefix) => role.model.startsWith(prefix));

export { VENDOR_TERMS_URLS };

/** Whether any role runs on a subscription CLI at all. */
export const usesSubscriptionCli = (profile: FactoryProfile): boolean =>
  Object.values(profile.roles).some(
    (role) =>
      role.mode === NodeAutonomyMode.DelegatedCli ||
      SUBSCRIPTION_PREFIXES.some((prefix) => role.model.startsWith(prefix)),
  );

/**
 * Checks a parsed profile file and returns it typed; every problem at once, nothing defaulted
 * except `concurrency` and `isolation` (to `IsolationMode.Container`: a profile that says nothing
 * gets the strongest cage). Fail closed: an unknown value is an error.
 */
export function validateProfile(raw: unknown): FactoryProfile {
  if (!isRecord(raw)) throw new InvalidProfileError(["the profile is not a mapping"]);
  const issues: string[] = [];
  const {
    name,
    acknowledgeVendorTermsRisk,
    concurrency,
    isolation,
    container: containerRaw,
    osSandbox: osSandboxRaw,
  } = raw;
  if (typeof name !== "string" || name.trim() === "") issues.push("name is empty");
  if (acknowledgeVendorTermsRisk !== undefined && typeof acknowledgeVendorTermsRisk !== "boolean") {
    issues.push("acknowledgeVendorTermsRisk must be true or false");
  }
  if (concurrency !== undefined && !isMember(ConcurrencyStrategy, concurrency)) {
    issues.push("concurrency is not a known strategy");
  }
  if (isolation !== undefined && !isMember(IsolationMode, isolation)) {
    issues.push(`isolation must be one of ${Object.values(IsolationMode).join(", ")}`);
  }
  const rolesRaw = raw["roles"];
  const roles: Partial<Record<FactoryRole, RoleConfig>> = {};
  if (!isRecord(rolesRaw)) issues.push("roles is missing");
  else {
    for (const key of Object.keys(rolesRaw)) {
      if (!(FACTORY_ROLES as readonly string[]).includes(key))
        issues.push(`roles.${key} is not a role`);
    }
    for (const role of FACTORY_ROLES) {
      const parsed = roleOf(role, rolesRaw[role], issues);
      if (parsed !== undefined) roles[role] = parsed;
    }
  }
  const implementer = roles.implementer;
  const reviewer = roles.acceptanceReviewer;
  if (
    implementer !== undefined &&
    reviewer !== undefined &&
    identityOf(implementer) === identityOf(reviewer)
  ) {
    issues.push(
      "acceptanceReviewer runs as the same session identity as implementer (separation of duties)",
    );
  }
  const mode = (isolation as IsolationMode | undefined) ?? IsolationMode.Container;
  if (mode === IsolationMode.HostPostCheck) {
    for (const [roleName, role] of Object.entries(roles)) {
      if (role.delegatedCli !== undefined && !SUPPORTS_HOST_TOOL_RESTRICTION[role.delegatedCli]) {
        issues.push(
          `roles.${roleName}: ${role.delegatedCli} cannot be held to a list of tools on the host; isolation: host-post-check refuses it (use container or os-sandbox)`,
        );
      }
    }
  }
  let container: ContainerSettings | undefined;
  if (mode === IsolationMode.Container) {
    // every run of the target's code goes into the container: no image, no start
    container = containerOf(containerRaw, issues);
  } else if (containerRaw !== undefined) {
    issues.push(`container is only for isolation: ${IsolationMode.Container}`);
  }
  const osSandbox = osSandboxOf(mode, osSandboxRaw, issues);
  if (issues.length > 0) throw new InvalidProfileError(issues);

  const profile: FactoryProfile = {
    name: name as string,
    acknowledgeVendorTermsRisk: acknowledgeVendorTermsRisk === true,
    concurrency:
      (concurrency as ConcurrencyStrategy | undefined) ?? ConcurrencyStrategy.SerialPerRepo,
    isolation: mode,
    ...(container === undefined ? {} : { container }),
    ...(osSandbox === undefined ? {} : { osSandbox }),
    roles: roles as Record<FactoryRole, RoleConfig>,
  };
  if (Object.values(profile.roles).some(usesRiskyCli) && !profile.acknowledgeVendorTermsRisk) {
    throw new VendorTermsNotAcknowledgedError(profile.name);
  }
  return profile;
}
