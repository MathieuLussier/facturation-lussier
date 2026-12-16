ALTER TABLE "invoice_email_reservations"
    ADD COLUMN "needsVerification" BOOLEAN NOT NULL DEFAULT false;
