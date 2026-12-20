-- Une date seule ne permet pas de reconstituer le délai ni le montant transmis.
ALTER TABLE "invoices" ADD COLUMN "paymentTermDays" INTEGER;
ALTER TABLE "invoice_email_traces" ADD COLUMN "lastSuccessTotalCents" INTEGER;
