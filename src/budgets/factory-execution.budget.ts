import { Budget, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

/** The hard dollar cap of one execution; a role's own `maxUsd` is stricter and lives in the profile. */
@Budget({ name: "factory-execution-budget", scope: BudgetScope.Execution })
export class FactoryExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(10);
  }
}
