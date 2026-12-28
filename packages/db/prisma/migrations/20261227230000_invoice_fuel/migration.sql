-- Le chantier appartient à la facture. Aucune reprise des factures existantes.
CREATE TABLE "invoice_fuel_rates" (
  "invoiceId" TEXT NOT NULL REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "workDate" DATE NOT NULL,
  "rateBps" INTEGER NOT NULL CHECK ("rateBps" > 0),
  PRIMARY KEY ("invoiceId", "workDate")
);

ALTER TABLE "invoice_lines" ADD COLUMN "fuelAmountCents" INTEGER
  CHECK ("fuelAmountCents" IS NULL OR
    ("fuelAmountCents" >= 0 AND "workTruck" IS NOT NULL AND "workDate" IS NOT NULL AND "startTime" IS NOT NULL));
