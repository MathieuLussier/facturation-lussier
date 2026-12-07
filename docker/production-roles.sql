-- À exécuter manuellement une seule fois sur le nouveau volume de production.
\getenv app_password APP_PASSWORD
\getenv migrate_password MIGRATE_PASSWORD

BEGIN;
DO $$
BEGIN
  IF current_database() <> 'facturation_production' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Base ou administrateur de production inattendu';
  END IF;
END $$;

CREATE ROLE facturation_prod_app LOGIN;
CREATE ROLE facturation_prod_migrate LOGIN;
ALTER ROLE facturation_prod_app PASSWORD :'app_password';
ALTER ROLE facturation_prod_migrate PASSWORD :'migrate_password';

REVOKE ALL ON DATABASE facturation_production FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE facturation_production TO facturation_prod_app, facturation_prod_migrate;
GRANT USAGE ON SCHEMA public TO facturation_prod_app, facturation_prod_migrate;
ALTER SCHEMA public OWNER TO facturation_prod_migrate;
COMMIT;
