-- CreateEnum
CREATE TYPE "InvoiceNotificationKind" AS ENUM ('VERIFY_SEND', 'OVERDUE');

-- CreateTable
CREATE TABLE "invoice_notification_reads" (
    "userId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "kind" "InvoiceNotificationKind" NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_notification_reads_pkey" PRIMARY KEY ("userId","invoiceId","kind")
);

-- CreateIndex
CREATE INDEX "invoice_notification_reads_invoiceId_idx" ON "invoice_notification_reads"("invoiceId");

-- AddForeignKey
ALTER TABLE "invoice_notification_reads" ADD CONSTRAINT "invoice_notification_reads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_notification_reads" ADD CONSTRAINT "invoice_notification_reads_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
