#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
chmod 0700 .
install -d -m 0755 signals
install -d -m 0700 private
install -d -m 0755 -o 10001 -g 10001 loki-data
install -d -m 0755 -o 472 -g 0 grafana-data
touch signals/events.log
umask 077
printf '%s' friberg_metrics > private/pg-user
chown 65534:65534 private/pg-user
if [[ ! -e private/grafana ]]; then
  openssl rand -hex 24 > private/grafana
  chown 472:0 private/grafana
fi
if [[ ! -e private/postgres ]]; then
  openssl rand -hex 24 > private/postgres.new
  {
    printf '%s\n' 'BEGIN;' 'CREATE ROLE friberg_metrics LOGIN CONNECTION LIMIT 3;' 'GRANT pg_monitor TO friberg_metrics;' '\password friberg_metrics'
    cat private/postgres.new private/postgres.new
    printf '%s\n' 'COMMIT;'
  } | docker exec -i csgofriberg-postgres-1 sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
  chown 65534:65534 private/postgres.new
  mv private/postgres.new private/postgres
fi
