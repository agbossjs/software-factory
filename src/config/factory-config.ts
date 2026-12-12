/** How one node of the factory runs: the three autonomy modes of the epic. */
export enum NodeAutonomyMode {
  ControlledApi = "controlled-api",
  ControlledCli = "controlled-cli",
  DelegatedCli = "delegated-cli",
}

/** The vendor CLIs a `delegated-cli` node can run as a whole coding session. */
export enum DelegatedCliKind {
  Claude = "claude",
  Codex = "codex",
  Agy = "agy",
}

/** How the factory spreads parallel work over one repository. */
export enum ConcurrencyStrategy {
  SerialPerRepo = "serial-per-repo",
  PathLockedWaves = "path-locked-waves",
  OptimisticRebase = "optimistic-rebase",
}

/** The task roles each configured on its own. */
export const FACTORY_ROLES = [
  "planner",
  "implementer",
  "testAuthor",
  "traceInvestigator",
  "acceptanceReviewer",
] as const;

export type FactoryRole = (typeof FACTORY_ROLES)[number];

/** One role's settings. `delegatedCli` is required exactly when `mode` is `delegated-cli`. */
export interface RoleConfig {
  readonly mode: NodeAutonomyMode;
  readonly model: string;
  readonly delegatedCli?: DelegatedCliKind;
  readonly maxUsd: number;
  readonly maxTokens: number;
  readonly timeoutSeconds: number;
  /** Silence longer than this ends a delegated session; default `min(timeoutSeconds / 2, 300)`. */
  readonly stallSeconds?: number;
}

/** How long a delegated session may stay silent before the cage kills it. */
export const stallSecondsOf = (role: Pick<RoleConfig, "timeoutSeconds" | "stallSeconds">): number =>
  role.stallSeconds ?? Math.min(role.timeoutSeconds / 2, 300);

/**
 * The factory's own profile (a file in `profiles/`): the AGBoss application config
 * (`src/config/*.config.ts`) cannot carry it, the framework schema takes no keys of ours.
 */
export interface FactoryProfile {
  readonly name: string;
  /** A vendor CLI on a subscription: the vendor's terms are the user's risk, said out loud. */
  readonly acknowledgeVendorTermsRisk: boolean;
  readonly concurrency: ConcurrencyStrategy;
  readonly roles: Readonly<Record<FactoryRole, RoleConfig>>;
}

/** The vendor pages logged when a subscription CLI profile starts. */
export const VENDOR_TERMS_URLS: Readonly<Record<DelegatedCliKind, string>> = {
  [DelegatedCliKind.Claude]: "https://code.claude.com/docs/en/legal-and-compliance",
  [DelegatedCliKind.Codex]: "https://openai.com/policies/row-terms-of-use/",
  [DelegatedCliKind.Agy]:
    "https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md",
};
