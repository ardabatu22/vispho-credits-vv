-- Prisma cannot model CHECK constraints; in Vispho they live only in hand-written migrations.
-- Copied verbatim from 20261012125109_credit_lots and 20261012131840_plan_periods so the
-- extract enforces the same database rules as the original.
ALTER TABLE "CreditLot"
  ADD CONSTRAINT "CreditLot_remaining_range"
  CHECK ("remaining" >= 0 AND "remaining" <= "granted");

ALTER TABLE "CreditLotEntry"
  ADD CONSTRAINT "CreditLotEntry_amount_nonzero"
  CHECK ("amount" <> 0);

ALTER TABLE "PlanPeriod"
  ADD CONSTRAINT "PlanPeriod_grants_range"
  CHECK ("creditsPerGrant" >= 1 AND "grantsTotal" >= 1 AND "grantsDone" >= 0 AND "grantsDone" <= "grantsTotal");
