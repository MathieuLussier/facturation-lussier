-- Exécuter avec psql sur chacune des bases jetables, après migrations et grants.
\set ON_ERROR_STOP on

DO $$
DECLARE
  reservation_table regclass := 'public.invoice_email_reservations'::regclass;
  api_role text;
  allowed_columns text[] := ARRAY[
    'reference', 'sequenceYear', 'sequenceNo',
    'acceptedAttemptOrder', 'acceptedAt', 'acceptedRecipients', 'acceptedSubject'
  ];
  updatable_columns text[];
BEGIN
  CASE current_database()
    WHEN 'facturation_production' THEN api_role := 'facturation_prod_app';
    WHEN 'facturation_demo' THEN api_role := 'facturation_demo_app';
    ELSE RAISE EXCEPTION 'Base de test inattendue';
  END CASE;

  IF has_table_privilege(api_role, reservation_table, 'UPDATE') THEN
    RAISE EXCEPTION '% possède UPDATE sur toute la table de réservation', api_role;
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
END $$;
