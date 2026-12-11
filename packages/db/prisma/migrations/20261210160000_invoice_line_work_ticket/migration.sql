CREATE UNIQUE INDEX "invoice_attachments_id_invoiceId_key" ON "invoice_attachments"("id", "invoiceId");

ALTER TABLE "invoice_lines"
  ADD COLUMN "workTruck" TEXT,
  ADD COLUMN "workDate" DATE,
  ADD COLUMN "workTicketNumber" TEXT,
  ADD COLUMN "workAttachmentId" TEXT,
  ADD CONSTRAINT "invoice_lines_workAttachmentId_invoiceId_fkey" FOREIGN KEY ("workAttachmentId", "invoiceId")
    REFERENCES "invoice_attachments"("id", "invoiceId") ON DELETE SET NULL ("workAttachmentId") ON UPDATE NO ACTION;

CREATE UNIQUE INDEX "invoice_lines_workAttachmentId_invoiceId_key" ON "invoice_lines"("workAttachmentId", "invoiceId");
