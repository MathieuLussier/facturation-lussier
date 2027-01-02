-- Session ouverte directement avec le compte API du profil jetable.
\set ON_ERROR_STOP on
DO $$
DECLARE
  fuel regclass := 'public.invoice_fuel_rates';
  lines regclass := 'public.invoice_lines';
  trips regclass := 'public.double_trip_rate_changes';
  target regclass;
  col record;
  required text[];
  line_updates text[] := ARRAY['fuelAmountCents', 'workAttachmentId'];
  denied text;
  prefix text;
BEGIN
  CASE current_database()
    WHEN 'facturation_demo' THEN prefix := 'facturation_demo';
    WHEN 'facturation_production' THEN prefix := 'facturation_prod';
    ELSE RAISE EXCEPTION 'Base inattendue';
  END CASE;
  IF session_user <> prefix || '_app' OR current_user <> session_user
     OR has_schema_privilege('public', 'CREATE') THEN
    RAISE EXCEPTION 'Session API inattendue ou privilégiée';
  END IF;

  FOREACH target IN ARRAY ARRAY[fuel, trips] LOOP
    IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = target) <> prefix || '_migrate'
       OR has_table_privilege(target, 'SELECT, INSERT, UPDATE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_table_privilege(target, 'DELETE') <> (target = fuel)
       OR has_table_privilege(target, 'DELETE WITH GRANT OPTION')
       OR has_any_column_privilege(target,
           'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
    THEN
      RAISE EXCEPTION 'Droits de table inattendus sur %', target;
    END IF;
    required := CASE WHEN target = fuel
      THEN ARRAY['invoiceId', 'workDate', 'rateBps']
      ELSE ARRAY['projectId', 'effectiveFrom', 'rateBps'] END;
    FOR col IN SELECT attname, attnum FROM pg_attribute
      WHERE attrelid = target AND attnum > 0 AND NOT attisdropped
    LOOP
      IF has_column_privilege(target, col.attnum, 'SELECT') <> (col.attname = ANY(required))
         OR has_column_privilege(target, col.attnum, 'INSERT') <> (col.attname = ANY(required))
         OR has_column_privilege(target, col.attnum, 'UPDATE') <> (target = fuel AND col.attname = 'rateBps')
      THEN
        RAISE EXCEPTION 'Droits inattendus sur %.%', target, col.attname;
      END IF;
    END LOOP;
    IF prefix = 'facturation_demo' THEN
      IF has_table_privilege('facturation_demo_seed', target, 'DELETE, TRUNCATE, TRIGGER')
         OR has_any_column_privilege('facturation_demo_seed', target, 'SELECT, INSERT, UPDATE, REFERENCES')
      THEN
        RAISE EXCEPTION 'Accès seed inattendu sur %', target;
      END IF;
    END IF;
  END LOOP;

  -- Après émission : correction du carburant (#244) et association du bon signé (#247).
  IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = lines) <> prefix || '_migrate'
     OR NOT has_table_privilege(lines, 'SELECT')
     OR NOT has_table_privilege(lines, 'INSERT')
     OR NOT has_table_privilege(lines, 'DELETE')
     OR has_table_privilege(lines, 'UPDATE, TRUNCATE, TRIGGER, DELETE WITH GRANT OPTION')
     OR has_any_column_privilege(lines,
         'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
     OR EXISTS (
       SELECT FROM pg_attribute
       WHERE attrelid = lines AND attnum > 0 AND NOT attisdropped
         AND has_column_privilege(lines, attnum, 'UPDATE') <> (attname = ANY(line_updates))
     )
  THEN
    RAISE EXCEPTION 'Droits inattendus sur les lignes de facture pour %', current_user;
  END IF;
  IF prefix = 'facturation_demo' THEN
    IF has_table_privilege('facturation_demo_seed', lines, 'DELETE, TRUNCATE, TRIGGER')
       OR has_any_column_privilege('facturation_demo_seed', lines,
           'UPDATE, REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION')
    THEN
      RAISE EXCEPTION 'Droits seed inattendus sur les lignes de facture';
    END IF;
  END IF;

  -- Vérifier les colonnes requises même si le schéma évolue, sans écrire de données.
  INSERT INTO public.invoice_fuel_rates ("invoiceId", "workDate", "rateBps")
    SELECT "invoiceId", "workDate", "rateBps" FROM public.invoice_fuel_rates WHERE false;
  UPDATE public.invoice_lines SET "fuelAmountCents" = 3000 WHERE false;
  UPDATE public.invoice_lines SET "workAttachmentId" = 'bon-fictif'
    WHERE false AND id = 'ligne-fictive' AND "invoiceId" = 'facture-fictive'
      AND "workTruck" <> '' AND "workDate" IS NOT NULL AND "workAttachmentId" IS NULL;
  UPDATE public.invoice_fuel_rates SET "rateBps" = "rateBps" WHERE false;
  DELETE FROM public.invoice_fuel_rates WHERE false;
  INSERT INTO public.double_trip_rate_changes ("projectId", "effectiveFrom", "rateBps")
    SELECT "projectId", "effectiveFrom", "rateBps" FROM public.double_trip_rate_changes WHERE false;

  -- Ne valider que les refus de permission (42501), jamais une erreur de données.
  FOREACH denied IN ARRAY ARRAY(
    SELECT format('UPDATE public.invoice_lines SET %1$I = %1$I WHERE false', attname)
    FROM pg_attribute
    WHERE attrelid = lines AND attnum > 0 AND NOT attisdropped
      AND attname <> ALL(line_updates)
  ) || ARRAY[
    'UPDATE public.invoice_status_history SET "invoiceId" = "invoiceId" WHERE false',
    'TRUNCATE public.invoice_lines',
    'ALTER TABLE public.invoice_lines ADD COLUMN forbidden integer',
    'UPDATE public.invoice_fuel_rates SET "invoiceId" = "invoiceId" WHERE false',
    'UPDATE public.invoice_fuel_rates SET "workDate" = "workDate" WHERE false',
    'UPDATE public.double_trip_rate_changes SET "projectId" = "projectId" WHERE false',
    'UPDATE public.double_trip_rate_changes SET "effectiveFrom" = "effectiveFrom" WHERE false',
    'UPDATE public.double_trip_rate_changes SET "rateBps" = "rateBps" WHERE false',
    'DELETE FROM public.double_trip_rate_changes WHERE false',
    'TRUNCATE public.invoice_fuel_rates',
    'TRUNCATE public.double_trip_rate_changes',
    'ALTER TABLE public.invoice_fuel_rates ADD COLUMN forbidden integer',
    'ALTER TABLE public.double_trip_rate_changes ADD COLUMN forbidden integer',
    'SET LOCAL ROLE ' || prefix || '_migrate'
  ] LOOP
    BEGIN
      EXECUTE denied;
      RAISE EXCEPTION 'Commande autorisée à tort : %', denied;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '% : refus 42501 attendu pour %', current_user, denied;
    END;
  END LOOP;
END $$;
