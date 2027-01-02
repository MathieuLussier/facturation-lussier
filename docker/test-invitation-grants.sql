-- Session API directe sur la base jetable du profil, après migrations et droits.
\set ON_ERROR_STOP on
DO $$
DECLARE
  invitations regclass := 'public.user_invitations';
  fields text[] := ARRAY['id', 'email', 'role', 'tokenHash', 'expiresAt', 'confirmed'];
  mutable text[] := ARRAY['tokenHash', 'expiresAt', 'confirmed'];
  prefix text;
  denied text;
BEGIN
  CASE current_database()
    WHEN 'facturation_demo' THEN prefix := 'facturation_demo';
    WHEN 'facturation_production' THEN prefix := 'facturation_prod';
    ELSE RAISE EXCEPTION 'Base inattendue';
  END CASE;
  IF session_user <> prefix || '_app' OR current_user <> session_user
     OR (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = invitations) <> prefix || '_migrate'
     OR has_schema_privilege('public', 'CREATE') THEN
    RAISE EXCEPTION 'Session API ou propriétaire des invitations inattendu';
  END IF;

  IF NOT has_table_privilege(invitations, 'DELETE')
     OR has_table_privilege(invitations, 'SELECT, INSERT, UPDATE, TRUNCATE, TRIGGER, DELETE WITH GRANT OPTION')
     OR has_any_column_privilege(invitations,
          'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
     OR EXISTS (
       SELECT FROM pg_attribute
       WHERE attrelid = invitations AND attnum > 0 AND NOT attisdropped AND (
         has_column_privilege(invitations, attnum, 'SELECT') <> (attname = ANY(fields))
         OR has_column_privilege(invitations, attnum, 'INSERT') <> (attname = ANY(fields))
         OR has_column_privilege(invitations, attnum, 'UPDATE') <> (attname = ANY(mutable))
       )
     ) THEN
    RAISE EXCEPTION 'Droits inattendus sur les invitations pour %', current_user;
  END IF;
  IF prefix = 'facturation_demo' THEN
    IF has_table_privilege('facturation_demo_seed', invitations, 'DELETE, TRUNCATE, TRIGGER')
       OR has_any_column_privilege('facturation_demo_seed', invitations, 'SELECT, INSERT, UPDATE, REFERENCES')
    THEN
      RAISE EXCEPTION 'Accès seed inattendu aux invitations';
    END IF;
  END IF;

  INSERT INTO public.user_invitations (id, email, role, "tokenHash", "expiresAt", confirmed)
    SELECT id, email, role, "tokenHash", "expiresAt", confirmed FROM public.user_invitations
    WHERE false ON CONFLICT DO NOTHING;
  UPDATE public.user_invitations SET "tokenHash" = NULL, "expiresAt" = now(), confirmed = false WHERE false;
  DELETE FROM public.user_invitations WHERE false;

  FOREACH denied IN ARRAY ARRAY[
    'UPDATE public.user_invitations SET id = id WHERE false',
    'UPDATE public.user_invitations SET email = email WHERE false',
    'UPDATE public.user_invitations SET role = role WHERE false',
    'TRUNCATE public.user_invitations',
    'ALTER TABLE public.user_invitations ADD COLUMN forbidden integer'
  ] LOOP
    BEGIN
      EXECUTE denied;
      RAISE EXCEPTION 'Commande autorisée à tort : %', denied;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '% : refus 42501 attendu pour %', current_user, denied;
    END;
  END LOOP;
END $$;
