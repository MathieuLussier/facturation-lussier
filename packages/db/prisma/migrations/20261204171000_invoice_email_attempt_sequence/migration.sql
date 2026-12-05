BEGIN;

-- La séquence persiste et attribue un rang à chaque appel nextval sur cette base.
CREATE SEQUENCE "invoice_email_attempt_order_seq" AS BIGINT CACHE 1
    OWNED BY "invoice_email_traces"."attemptOrder";

-- Les anciens rangs mesuraient un temps monotone local. Le résultat et ses
-- dates restent lisibles, et le premier rang PostgreSQL peut les remplacer.
UPDATE "invoice_email_traces" SET "attemptOrder" = 0 WHERE "attemptOrder" <> 0;

COMMIT;
