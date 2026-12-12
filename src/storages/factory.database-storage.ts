import { DatabaseStorage, SqliteDriver, defineEnv, env, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";

const databaseEnv = defineEnv({
  /** The SQLite file; `:memory:` for tests. A laptop run keeps it next to the worktrees. */
  path: env("FACTORY_SQLITE_PATH", { default: ".factory/factory.sqlite" }),
  /** The factory's own PII key: one token per value on every instance, never a provider's key. */
  piiSecret: secret("PII_PSEUDONYM_KEY"),
  /** The key the fingerprints of fenced writes are made with. */
  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
});

/** Where the factory keeps its rows: leases, the ledger of its budgets, the history, the slots. */
@DatabaseStorage({
  name: "factory-database-storage",
  driver: SqliteDriver({ path: databaseEnv.path }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: databaseEnv.piiSecret,
  idempotencySecret: databaseEnv.idempotencySecret,
})
export class FactoryDatabaseStorage {}
