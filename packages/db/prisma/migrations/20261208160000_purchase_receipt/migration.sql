ALTER TABLE "purchases"
    ADD COLUMN "receiptId" TEXT,
    ADD COLUMN "receiptFileName" TEXT,
    ADD COLUMN "receiptMimeType" TEXT,
    ADD CONSTRAINT "purchases_receipt_complete_check" CHECK (
        num_nonnulls("receiptId", "receiptFileName", "receiptMimeType") IN (0, 3)
    );
