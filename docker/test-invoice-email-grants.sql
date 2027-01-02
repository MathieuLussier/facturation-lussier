-- Exécuter avec psql sous le rôle API de chacune des bases jetables, après migrations et grants.
\set ON_ERROR_STOP on

DO $$
DECLARE
  reservation_table regclass := 'public.invoice_email_reservations'::regclass;
  api_role text;
  allowed_columns text[] := ARRAY[
    'reference', 'sequenceYear', 'sequenceNo', 'needsVerification',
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

  -- Premier envoi indéterminé (#252) : markForVerification ne publie aucune acceptation.
  UPDATE public.invoice_email_reservations
  SET "needsVerification" = true
  WHERE false AND "invoiceId" = 'facture-fictive'
    AND token = '00000000-0000-0000-0000-000000000000' AND "acceptedAttemptOrder" IS NULL
  RETURNING "needsVerification" INTO proof;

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

-- Garde des rappels. Garder les contrôles des réservations indépendants.
DO $$
DECLARE
  checks regclass := 'public.invoice_reminder_checks';
  api_role text;
  col record;
  denied text;
BEGIN
  CASE current_database()
    WHEN 'facturation_production' THEN api_role := 'facturation_prod_app';
    WHEN 'facturation_demo' THEN api_role := 'facturation_demo_app';
    ELSE RAISE EXCEPTION 'Base de test inattendue';
  END CASE;
  IF current_user <> api_role OR session_user <> api_role
    OR (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = checks)
       <> replace(api_role, '_app', '_migrate')
    OR NOT has_table_privilege(checks, 'SELECT')
    OR NOT has_table_privilege(checks, 'DELETE')
    OR has_table_privilege(checks, 'INSERT, UPDATE, TRUNCATE, TRIGGER, DELETE WITH GRANT OPTION')
    OR has_any_column_privilege(checks,
        'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
  THEN
    RAISE EXCEPTION 'Propriétaire, session ou droits inattendus sur les rappels pour %', current_user;
  END IF;

  FOR col IN SELECT attname, attnum FROM pg_attribute
    WHERE attrelid = checks AND attnum > 0 AND NOT attisdropped
  LOOP
    IF has_column_privilege(checks, col.attnum, 'INSERT') <> (col.attname IN ('id', 'invoiceId'))
       OR has_column_privilege(checks, col.attnum, 'UPDATE') <> (col.attname IN ('verifiedAt', 'verifiedById'))
    THEN
      RAISE EXCEPTION 'Droits inattendus sur %.%', checks, col.attname;
    END IF;
  END LOOP;
  IF current_database() = 'facturation_demo' THEN
    IF has_table_privilege('facturation_demo_seed', checks, 'DELETE, TRUNCATE, TRIGGER')
       OR has_any_column_privilege('facturation_demo_seed', checks, 'SELECT, INSERT, UPDATE, REFERENCES')
    THEN
      RAISE EXCEPTION 'Accès seed inattendu sur les rappels';
    END IF;
  END IF;

  INSERT INTO public.invoice_reminder_checks (id, "invoiceId")
    SELECT id, "invoiceId" FROM public.invoice_reminder_checks WHERE false ON CONFLICT DO NOTHING;
  UPDATE public.invoice_reminder_checks
    SET "verifiedAt" = clock_timestamp(), "verifiedById" = 'verification-fictive'
    WHERE false AND "verifiedAt" IS NULL;
  DELETE FROM public.invoice_reminder_checks WHERE false AND "verifiedAt" IS NULL;

  -- Exiger 42501 même sur une écriture qui ne toucherait aucune ligne.
  FOREACH denied IN ARRAY ARRAY[
    'INSERT INTO public.invoice_reminder_checks ("startedAt") SELECT now() WHERE false',
    'INSERT INTO public.invoice_reminder_checks ("verifiedAt") SELECT now() WHERE false',
    'INSERT INTO public.invoice_reminder_checks ("verifiedById") SELECT NULL WHERE false',
    'UPDATE public.invoice_reminder_checks SET id = id WHERE false',
    'UPDATE public.invoice_reminder_checks SET "invoiceId" = "invoiceId" WHERE false',
    'UPDATE public.invoice_reminder_checks SET "startedAt" = "startedAt" WHERE false',
    'TRUNCATE public.invoice_reminder_checks'
  ] LOOP
    BEGIN
      EXECUTE denied;
      RAISE EXCEPTION 'Commande autorisée à tort : %', denied;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '% : refus 42501 attendu pour %', current_user, denied;
    END;
  END LOOP;
END $$;

-- Lectures de la cloche : Prisma insère readAt sans le relire.
DO $$
DECLARE
  reads regclass := 'public.invoice_notification_reads';
  api_role text;
  col record;
  key_column boolean;
  denied text;
BEGIN
  CASE current_database()
    WHEN 'facturation_production' THEN api_role := 'facturation_prod_app';
    WHEN 'facturation_demo' THEN api_role := 'facturation_demo_app';
    ELSE RAISE EXCEPTION 'Base de test inattendue';
  END CASE;
  IF current_user <> api_role OR session_user <> api_role
    OR (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = reads)
       <> replace(api_role, '_app', '_migrate')
    OR has_table_privilege(reads, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
    OR has_any_column_privilege(reads,
        'UPDATE, REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION')
  THEN
    RAISE EXCEPTION 'Session, propriétaire ou droits inattendus sur les lectures pour %', current_user;
  END IF;

  FOR col IN SELECT attname, attnum FROM pg_attribute
    WHERE attrelid = reads AND attnum > 0 AND NOT attisdropped
  LOOP
    key_column := col.attname IN ('userId', 'invoiceId', 'kind');
    IF has_column_privilege(reads, col.attnum, 'SELECT') <> key_column
       OR has_column_privilege(reads, col.attnum, 'INSERT') <> (key_column OR col.attname = 'readAt')
    THEN
      RAISE EXCEPTION 'Droits inattendus sur %.%', reads, col.attname;
    END IF;
  END LOOP;
  IF current_database() = 'facturation_demo' THEN
    IF has_table_privilege('facturation_demo_seed', reads, 'DELETE, TRUNCATE, TRIGGER')
       OR has_any_column_privilege('facturation_demo_seed', reads, 'SELECT, INSERT, UPDATE, REFERENCES')
    THEN
      RAISE EXCEPTION 'Accès seed inattendu sur les lectures';
    END IF;
  END IF;

  INSERT INTO public.invoice_notification_reads ("userId", "invoiceId", kind, "readAt")
    SELECT "userId", "invoiceId", kind, now() FROM public.invoice_notification_reads WHERE false
    ON CONFLICT DO NOTHING;

  FOREACH denied IN ARRAY ARRAY[
    'SELECT "readAt" FROM public.invoice_notification_reads WHERE false',
    'UPDATE public.invoice_notification_reads SET "userId" = "userId" WHERE false',
    'UPDATE public.invoice_notification_reads SET "invoiceId" = "invoiceId" WHERE false',
    'UPDATE public.invoice_notification_reads SET kind = kind WHERE false',
    'UPDATE public.invoice_notification_reads SET "readAt" = now() WHERE false',
    'DELETE FROM public.invoice_notification_reads WHERE false',
    'TRUNCATE public.invoice_notification_reads',
    'ALTER TABLE public.invoice_notification_reads ADD COLUMN forbidden integer'
  ] LOOP
    BEGIN
      EXECUTE denied;
      RAISE EXCEPTION 'Commande autorisée à tort : %', denied;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '% : refus 42501 attendu pour %', current_user, denied;
    END;
  END LOOP;
END $$;
