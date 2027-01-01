-- Exécuter avec psql sous le rôle API de chacune des bases jetables, après migrations et grants.
\set ON_ERROR_STOP on

DO $$
DECLARE
  reservation_table regclass := 'public.invoice_email_reservations'::regclass;
  api_role text;
  allowed_columns text[] := ARRAY[
    'reference', 'sequenceYear', 'sequenceNo',
    'acceptedAttemptOrder', 'acceptedAt', 'acceptedRecipients', 'acceptedSubject', 'firstSendDueDate',
    'resendTotalCents', 'resendPreviousDueDate', 'resendTermDays', 'resendDueDate'
  ];
  updatable_columns text[];
  denied text;
  proof record;
BEGIN
  CASE current_database()
    WHEN 'facturation_production' THEN api_role := 'facturation_prod_app';
    WHEN 'facturation_demo' THEN api_role := 'facturation_demo_app';
    ELSE RAISE EXCEPTION 'Base de test inattendue';
  END CASE;

  IF session_user <> api_role OR current_user <> session_user
    OR (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = reservation_table)
       <> replace(api_role, '_app', '_migrate') THEN
    RAISE EXCEPTION 'Session API ou propriétaire des réservations inattendu';
  END IF;

  IF has_table_privilege(api_role, reservation_table, 'UPDATE') THEN
    RAISE EXCEPTION '% possède UPDATE sur toute la table de réservation', api_role;
  END IF;

  IF has_table_privilege(reservation_table, 'TRUNCATE, TRIGGER, DELETE WITH GRANT OPTION')
    OR has_any_column_privilege(reservation_table,
      'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION 'Privilèges supplémentaires sur les réservations pour %', api_role;
  END IF;

  SELECT array_agg(attname::text ORDER BY attname) INTO updatable_columns
  FROM pg_attribute
  WHERE attrelid = reservation_table AND attnum > 0 AND NOT attisdropped
    AND has_column_privilege(api_role, reservation_table, attnum, 'UPDATE');

  IF updatable_columns IS NULL
    OR NOT (updatable_columns @> allowed_columns AND allowed_columns @> updatable_columns) THEN
    RAISE EXCEPTION 'Colonnes modifiables inattendues pour % : %', api_role, updatable_columns;
  END IF;

  IF current_database() = 'facturation_demo' THEN
    IF has_table_privilege(
      'facturation_demo_seed', reservation_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
    ) OR has_any_column_privilege(
      'facturation_demo_seed', reservation_table, 'SELECT, INSERT, UPDATE, REFERENCES'
    ) THEN
      RAISE EXCEPTION 'Le rôle seed possède un accès aux réservations';
    END IF;
  END IF;

  -- Même écriture de preuve que persistAcceptance, sans toucher de ligne.
  UPDATE public.invoice_email_reservations
  SET "acceptedAttemptOrder" = nextval('invoice_email_attempt_order_seq'),
      "firstSendDueDate" = '2027-01-30'::timestamp,
      "acceptedAt" = CURRENT_TIMESTAMP,
      "acceptedRecipients" = ARRAY['fiction@example.test'],
      "acceptedSubject" = 'Facture fictive'
  WHERE false
  RETURNING "acceptedAttemptOrder", "firstSendDueDate" INTO proof;

  -- Preuve du renvoi corrigé, avant classement et publication de la trace.
  UPDATE public.invoice_email_reservations
  SET "acceptedAt" = CURRENT_TIMESTAMP,
      "acceptedRecipients" = ARRAY['fiction@example.test'],
      "acceptedSubject" = 'Facture corrigée',
      "resendTotalCents" = 83817,
      "resendPreviousDueDate" = '2027-01-30'::timestamp,
      "resendTermDays" = 30,
      "resendDueDate" = '2027-01-31'::timestamp
  WHERE false
  RETURNING "resendTotalCents", "resendPreviousDueDate", "resendTermDays", "resendDueDate" INTO proof;

  FOREACH denied IN ARRAY ARRAY[
    'UPDATE public.invoice_email_reservations SET "invoiceId" = "invoiceId" WHERE false',
    'UPDATE public.invoice_email_reservations SET token = token WHERE false',
    'UPDATE public.invoice_email_reservations SET "createdAt" = "createdAt" WHERE false',
    'TRUNCATE public.invoice_email_reservations',
    'ALTER TABLE public.invoice_email_reservations ADD COLUMN forbidden integer'
  ] LOOP
    BEGIN
      EXECUTE denied;
      RAISE EXCEPTION 'Commande autorisée à tort : %', denied;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '% : refus 42501 attendu pour %', current_user, denied;
    END;
  END LOOP;
END $$;
