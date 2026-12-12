import { defineEnv, env } from "@agboss/core";

/**
 * The process variables the factory reads: references, never values. Model keys and database
 * secrets live where they are used (each model provider and the storage read their own reference).
 */
export const factoryEnv = defineEnv({
  /** The profile file in `profilesDir` (`<name>.profile.yaml`) the run uses. */
  profile: env("FACTORY_PROFILE", { default: "anthropic-api" }),
  profilesDir: env("FACTORY_PROFILES_DIR", { default: "profiles" }),
  /** Where `<executionId>` worktrees are made. */
  worktreeRoot: env("FACTORY_WORKTREE_ROOT", { default: ".factory/worktrees" }),
  /** Where this machine's heavy-check slots are kept (lock files). */
  slotsDir: env("FACTORY_SLOTS_DIR", { default: ".factory/slots" }),
  /** The `agboss` executable the factory runs on a target. */
  agbossBinary: env("FACTORY_AGBOSS_BIN", { default: "agboss" }),
  /** The `npm` the project test runner uses. */
  npmBinary: env("FACTORY_NPM_BIN", { default: "npm" }),
  /** The vendor CLIs a delegated session runs (a path or a name on PATH). */
  claudeBinary: env("FACTORY_CLAUDE_BIN", { default: "claude" }),
  codexBinary: env("FACTORY_CODEX_BIN", { default: "codex" }),
  agyBinary: env("FACTORY_AGY_BIN", { default: "agy" }),
  /** At most this many heavy checks (`agboss check`, test runs) run at once on this machine or cluster. */
  maxHeavyChecks: env.integer("FACTORY_MAX_HEAVY_CHECKS", { default: 3 }),
});
