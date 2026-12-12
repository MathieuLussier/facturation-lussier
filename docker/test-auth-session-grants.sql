-- Exécuter avec psql sur chacune des bases jetables, après migrations et grants.
\set ON_ERROR_STOP on

DO $$
DECLARE
  session_table regclass := 'public.auth_sessions'::regclass;
  api_role text;
  privilege text;
BEGIN
  CASE current_database()
    WHEN 'facturation_production' THEN api_role := 'facturation_prod_app';
    WHEN 'facturation_demo' THEN api_role := 'facturation_demo_app';
    ELSE RAISE EXCEPTION 'Base de test inattendue';
  END CASE;

  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT has_table_privilege(api_role, session_table, privilege) THEN
      RAISE EXCEPTION 'Droit % manquant sur auth_sessions pour %', privilege, api_role;
    END IF;
    IF has_table_privilege(api_role, session_table, privilege || ' WITH GRANT OPTION') THEN
      RAISE EXCEPTION '% peut déléguer un droit sur auth_sessions', api_role;
    END IF;
  END LOOP;

  IF has_any_column_privilege(
    api_role, session_table, 'SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION'
  ) THEN
    RAISE EXCEPTION '% peut déléguer un droit de colonne sur auth_sessions', api_role;
  END IF;

  IF has_table_privilege(api_role, session_table, 'TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege(api_role, session_table, 'REFERENCES') THEN
    RAISE EXCEPTION '% possède un droit superflu sur auth_sessions', api_role;
  END IF;

  IF current_database() = 'facturation_demo' THEN
    IF has_table_privilege(
      'facturation_demo_seed', session_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
    ) OR has_any_column_privilege(
      'facturation_demo_seed', session_table, 'SELECT, INSERT, UPDATE, REFERENCES'
    ) THEN
      RAISE EXCEPTION 'Le rôle seed possède un accès aux sessions';
    END IF;
  END IF;
END $$;
