CREATE TYPE "InvoiceEmailOutcome" AS ENUM ('SUCCEEDED', 'FAILED');

CREATE TABLE "invoice_email_traces" (
    "invoiceId" TEXT NOT NULL,
    "attemptedAt" TIMESTAMP(3) NOT NULL,
    "recipients" TEXT[],
    "subject" TEXT NOT NULL,
    "outcome" "InvoiceEmailOutcome" NOT NULL,
    "errorMessage" TEXT,
    "lastSuccessAt" TIMESTAMP(3),

    CONSTRAINT "invoice_email_traces_pkey" PRIMARY KEY ("invoiceId")
);

ALTER TABLE "invoice_email_traces" ADD CONSTRAINT "invoice_email_traces_invoiceId_fkey"
    FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
