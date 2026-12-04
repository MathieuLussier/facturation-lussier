BEGIN;

ALTER TABLE "invoice_email_traces" ADD COLUMN "lastSuccessOrder" BIGINT;

-- Après un échec, le rang du succès historique est inconnu. Le rang initial 0
-- précède toute nouvelle réservation dans la séquence PostgreSQL.
UPDATE "invoice_email_traces"
SET "lastSuccessOrder" = CASE WHEN "outcome" = 'SUCCEEDED' THEN "attemptOrder" ELSE 0 END
WHERE "lastSuccessAt" IS NOT NULL;

COMMIT;
