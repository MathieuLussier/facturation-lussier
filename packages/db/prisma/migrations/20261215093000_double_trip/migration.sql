ALTER TABLE "projects"
  ADD COLUMN "doubleTripEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "doubleTripRateBps" INTEGER CHECK ("doubleTripRateBps" BETWEEN 0 AND 10000);

-- Un supplément au plus par intervention. Le taux et les cents sont figés avec la ligne.
ALTER TABLE "invoice_lines"
  ADD COLUMN "doubleTripMinutes" INTEGER,
  ADD COLUMN "doubleTripRateBps" INTEGER,
  ADD COLUMN "doubleTripAmountCents" INTEGER,
  ADD CONSTRAINT "invoice_lines_double_trip_check" CHECK (
    ("doubleTripMinutes" IS NULL AND "doubleTripRateBps" IS NULL AND "doubleTripAmountCents" IS NULL)
    OR (
      "workTruck" IS NOT NULL AND "workDate" IS NOT NULL AND "startTime" IS NOT NULL
      AND "endTime" IS NOT NULL AND "lunchMinutes" IS NOT NULL
      AND "doubleTripMinutes" IS NOT NULL AND "doubleTripMinutes" > 0 AND "doubleTripMinutes" % 15 = 0
      AND "doubleTripRateBps" IS NOT NULL AND "doubleTripRateBps" BETWEEN 0 AND 10000
      AND "doubleTripAmountCents" IS NOT NULL AND "doubleTripAmountCents" >= 0
    )
  );
