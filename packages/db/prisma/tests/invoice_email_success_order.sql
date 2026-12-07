-- Exécuter avec psql -f sur une base jetable vide migrée jusqu'à
-- 20261204171000_invoice_email_attempt_sequence inclusivement.
\set ON_ERROR_STOP on

INSERT INTO clients (id, "companyName", "updatedAt") VALUES ('fixture', 'Client fictif', now());
INSERT INTO invoices (id, "clientId", "dueDate", "updatedAt")
SELECT id, 'fixture', timestamp '2030-01-20', now()
FROM unnest(ARRAY['sans-trace', 'rejet', 'succes', 'rejet-apres-succes']) AS id;

INSERT INTO invoice_email_traces
    ("invoiceId", "attemptedAt", "attemptOrder", recipients, subject, outcome, "errorMessage", "lastSuccessAt")
VALUES
    ('rejet', '2030-01-02', nextval('invoice_email_attempt_order_seq'),
     ARRAY['a@example.test'], 'Objet A', 'FAILED', 'Erreur fictive', NULL),
    ('succes', '2030-01-03', nextval('invoice_email_attempt_order_seq'),
     ARRAY['b@example.test'], 'Objet B', 'SUCCEEDED', NULL, '2030-01-04'),
    ('rejet-apres-succes', '2030-01-05', nextval('invoice_email_attempt_order_seq'),
     ARRAY['c@example.test'], 'Objet C', 'FAILED', 'Erreur fictive', '2030-01-04');

CREATE TEMP TABLE invoices_before AS SELECT id, to_jsonb(i) AS snapshot FROM invoices i;
CREATE TEMP TABLE traces_before AS SELECT "invoiceId", to_jsonb(t) AS snapshot FROM invoice_email_traces t;

\ir ../migrations/20261204190000_invoice_email_success_order/migration.sql

DO $$
BEGIN
    IF EXISTS (
        SELECT FROM invoices_before b FULL JOIN invoices i USING (id)
        WHERE b.snapshot IS DISTINCT FROM to_jsonb(i)
    ) THEN RAISE EXCEPTION 'Factures ou échéances modifiées'; END IF;

    IF EXISTS (
        SELECT FROM traces_before b FULL JOIN invoice_email_traces t USING ("invoiceId")
        WHERE b.snapshot IS DISTINCT FROM (to_jsonb(t) - 'lastSuccessOrder')
    ) THEN RAISE EXCEPTION 'Traces historiques modifiées'; END IF;

    IF EXISTS (
        SELECT FROM invoice_email_traces
        WHERE "lastSuccessOrder" IS DISTINCT FROM CASE "invoiceId"
            WHEN 'succes' THEN "attemptOrder" WHEN 'rejet-apres-succes' THEN 0 ELSE NULL END
    ) THEN RAISE EXCEPTION 'Rang initial de succès incorrect'; END IF;
END $$;
