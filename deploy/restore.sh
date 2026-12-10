#!/bin/bash
# Restores a dump made by backup.sh: bash deploy/restore.sh ~/backups/exam-YYYYmmdd-HHMMSS.sql.gz
# Replaces ALL current data. Refuses while any attempt is in progress (set FORCE=1 to override), takes a backup of the
# current state first, and restarts the app afterwards so it does not serve stale questions from its cache.
set -euo pipefail
[ -f "${1:-}" ] || { echo "usage: restore.sh FILE.sql.gz"; exit 1; }
file="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
cd "$(dirname "$0")/.."
Q() { docker compose exec -T db psql -U exam -d exam "$@"; }
live=$(Q -tAc "select count(*) from attempts where status = 'in_progress'" 2>/dev/null || echo 0)
if [ "$live" != "0" ] && [ "${FORCE:-}" != "1" ]; then
  echo "refusing: $live attempt(s) in progress right now; restoring would wipe what those students are writing."
  echo "wait until the exam is over, or run again with FORCE=1"
  exit 1
fi
echo "== safety backup of the current state"
bash deploy/backup.sh
gunzip -c "$file" | Q -q
docker compose restart app
Q -c 'select (select count(*) from questions) questions, (select count(*) from students) students, (select count(*) from attempts) attempts, (select count(*) from answers) answers;'
