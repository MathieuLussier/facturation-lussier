-- Une ligne ouverte interdit une seconde remise, même après redémarrage.
-- Les lignes vérifiées conservent uniquement la trace de la reprise manuelle.
CREATE TABLE "invoice_reminder_checks" (
    "id" UUID PRIMARY KEY,
    "invoiceId" TEXT NOT NULL REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "verifiedAt" TIMESTAMPTZ(3),
    "verifiedById" TEXT,
    CONSTRAINT "invoice_reminder_checks_verification"
        CHECK (("verifiedAt" IS NULL) = ("verifiedById" IS NULL))
);

CREATE UNIQUE INDEX "invoice_reminder_checks_open"
    ON "invoice_reminder_checks" ("invoiceId") WHERE "verifiedAt" IS NULL;
