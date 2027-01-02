#!/usr/bin/env bash
# Depuis la racine, avec les binaires PostgreSQL dans PATH.
set -euo pipefail
node scripts/check-test-database.cjs

# Ne jamais réutiliser le service du job ou un serveur fourni en paramètre.
# Chaque profil dispose de son propre socket privé, sans écoute TCP.
check_profile() (
  local profile=$1 db=$2 prefix=$3 dir
  dir=$(mktemp -d /tmp/facturation-rates.XXXXXXXX)
  cleanup() {
    if [[ -e "$dir/data/postmaster.pid" ]]; then
      pg_ctl -D "$dir/data" -m fast -w stop || return 1
    fi
    rm -rf -- "$dir"
  }
  trap cleanup EXIT
  initdb -D "$dir/data" -U postgres --auth-local=trust --auth-host=reject --encoding=UTF8 > /dev/null
  pg_ctl -D "$dir/data" -o "-h '' -p 5432 -k $dir" -l "$dir/log" -w start
  pg_ctl -D "$dir/data" status
  [[ $(sed -n '2p' "$dir/data/postmaster.pid") == "$dir/data" ]]
  [[ $(sed -n '5p' "$dir/data/postmaster.pid") == "$dir" && -S "$dir/.s.PGSQL.5432" ]]

  sql() {
    env -i PATH="$PATH" APP_PASSWORD=test-app MIGRATE_PASSWORD=test-migrate SEED_PASSWORD=test-seed \
      psql -X -q -v ON_ERROR_STOP=1 -h "$dir" -p 5432 "$@"
  }
  sql -U postgres -d postgres -c "CREATE DATABASE $db"
  sql -U postgres -d "$db" -f "docker/$profile-roles.sql"
  for migration in packages/db/prisma/migrations/*/migration.sql; do
    sql -U "${prefix}_migrate" -d "$db" -f "$migration"
  done
  sql -U "${prefix}_migrate" -d "$db" -f "docker/$profile-grants.sql"
  sql -U "${prefix}_app" -d "$db" -f scripts/test-rate-grants.sql \
    -f docker/test-invoice-email-grants.sql -f docker/test-invitation-grants.sql
)

check_profile staging facturation_demo facturation_demo
check_profile production facturation_production facturation_prod
