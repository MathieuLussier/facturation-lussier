CREATE TABLE "invoice_email_reservations" (
    "invoiceId" TEXT PRIMARY KEY REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "token" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
