ALTER TABLE "PromoCode"
  ADD COLUMN "itemId" TEXT,
  DROP CONSTRAINT "PromoCode_reward_check",
  ADD CONSTRAINT "PromoCode_reward_check" CHECK (
    ("itemId" IS NULL AND reward BETWEEN 1 AND 1000000)
    OR ("itemId" IS NOT NULL AND "itemId" ~ '^(theme|frame)-[a-z0-9-]+$' AND reward = 0)
  );
ALTER TABLE "PromoRedemption"
  DROP CONSTRAINT "PromoRedemption_amount_check",
  ADD CONSTRAINT "PromoRedemption_amount_check" CHECK (amount >= 0);
