-- À exécuter manuellement une seule fois sur le nouveau volume de préproduction.
\getenv app_password APP_PASSWORD
\getenv migrate_password MIGRATE_PASSWORD
\getenv seed_password SEED_PASSWORD

BEGIN;
DO $$
BEGIN
  IF current_database() <> 'facturation_demo' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Base ou administrateur de préproduction inattendu';
  END IF;
END $$;

CREATE ROLE facturation_demo_app LOGIN;
CREATE ROLE facturation_demo_migrate LOGIN;
CREATE ROLE facturation_demo_seed LOGIN;
ALTER ROLE facturation_demo_app PASSWORD :'app_password';
ALTER ROLE facturation_demo_migrate PASSWORD :'migrate_password';
ALTER ROLE facturation_demo_seed PASSWORD :'seed_password';

REVOKE ALL ON DATABASE facturation_demo FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE facturation_demo TO facturation_demo_app, facturation_demo_migrate, facturation_demo_seed;
GRANT USAGE ON SCHEMA public TO facturation_demo_app, facturation_demo_migrate, facturation_demo_seed;
GRANT CREATE ON SCHEMA public TO facturation_demo_migrate;
COMMIT;
