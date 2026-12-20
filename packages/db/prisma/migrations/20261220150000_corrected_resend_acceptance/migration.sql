ALTER TABLE "invoice_email_reservations"
    ADD COLUMN "resendTotalCents" INTEGER,
    ADD COLUMN "resendPreviousDueDate" TIMESTAMP(3),
    ADD COLUMN "resendTermDays" INTEGER,
    ADD COLUMN "resendDueDate" TIMESTAMP(3);
