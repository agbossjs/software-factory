import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";

/** What the whole factory may spend on metered models in one UTC day. */
@Budget({
  name: "factory-application-daily-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
export class FactoryApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(50);
  }
}
