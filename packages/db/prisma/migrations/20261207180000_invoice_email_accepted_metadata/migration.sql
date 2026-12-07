ALTER TABLE "invoice_email_reservations"
    ADD COLUMN "acceptedAt" TIMESTAMP(3),
    ADD COLUMN "acceptedRecipients" TEXT[] DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "acceptedSubject" TEXT;
