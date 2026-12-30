#!/bin/bash
# Installs or upgrades the database in DATABASE_URL. Back up an existing database first.
#   database/migrate.sh new   empty database: base schema, then every migration
#   database/migrate.sh 013   database that already has 001-012: 013 and later
# Each migration is one transaction. On a failure the script stops and prints the
# migration to continue from, and the database stays as the previous one left it.
set -euo pipefail

from=${1:-}
[[ $# = 1 && ( $from = new || $from =~ ^[0-9]{3}$ ) ]] || { sed -n '2,4s/^# //p' "$0" >&2; exit 2; }
: "${DATABASE_URL:?Set DATABASE_URL to the database to change}"
cd -- "$(dirname -- "$0")"
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
apply() { psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 "$@" >/dev/null; }

if [[ $from = new ]]; then
    apply --single-transaction -f confqual_schema.sql || { echo 'Base schema failed. Nothing was changed.' >&2; exit 1; }
    from=001
elif [[ -z $(compgen -G "migrations/${from}_*_up.sql") ]]; then
    echo "There is no migration $from." >&2
    exit 2
fi
for file in migrations/[0-9][0-9][0-9]_*_up.sql; do
    number=$(basename "$file" | cut -c1-3)
    [[ $number < $from ]] && continue
    apply -f "$file" || { echo "Migration $number failed and was rolled back. Fix the cause, then run: $0 $number" >&2; exit 1; }
    echo "Applied $(basename "$file")"
done
