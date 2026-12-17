ALTER TABLE "invoice_lines"
  ADD COLUMN "endsNextDay" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "validatedMinutes" INTEGER,
  ADD CONSTRAINT "invoice_lines_overnight_ticket" CHECK (
    NOT "endsNextDay" OR (
      "workDate" IS NOT NULL AND "workTruck" IS NOT NULL AND
      "startTime" IS NOT NULL AND "endTime" IS NOT NULL AND "lunchMinutes" IS NOT NULL
    )
  ),
  ADD CONSTRAINT "invoice_lines_validated_minutes" CHECK (
    "validatedMinutes" IS NULL OR ("endsNextDay" AND "validatedMinutes" BETWEEN 0 AND 1440)
  );
