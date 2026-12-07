ALTER TABLE "invoice_email_reservations"
    ADD COLUMN "reference" TEXT,
    ADD COLUMN "sequenceYear" INTEGER,
    ADD COLUMN "sequenceNo" INTEGER,
    ADD COLUMN "acceptedAttemptOrder" BIGINT;
