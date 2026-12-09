CREATE TABLE "invoice_status_history" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "previousStatus" "InvoiceStatus" NOT NULL,
    "newStatus" "InvoiceStatus" NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "transitionedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "note" TEXT,

    CONSTRAINT "invoice_status_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_status_history_status_changed" CHECK ("previousStatus" <> "newStatus")
);

CREATE INDEX "invoice_status_history_invoiceId_transitionedAt_idx"
    ON "invoice_status_history"("invoiceId", "transitionedAt");

ALTER TABLE "invoice_status_history" ADD CONSTRAINT "invoice_status_history_invoiceId_fkey"
    FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
