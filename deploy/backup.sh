#!/bin/bash
# Dumps the exam database to ~/backups (or $BACKUP_DIR), compressed and timestamped, and keeps the newest 300.
# Installed as a cron job every 5 minutes by deploy/install-backup-cron.sh; run by hand any time.
# A failed or suspiciously small dump exits non-zero and leaves the existing backups untouched.
set -euo pipefail
cd "$(dirname "$0")/.."
dir="${BACKUP_DIR:-$HOME/backups}"
mkdir -p "$dir"
f="$dir/exam-$(date -u +%Y%m%d-%H%M%S).sql.gz"
tmp="$f.partial"
trap 'rm -f "$tmp"' EXIT
docker compose exec -T db pg_dump -U exam --clean --if-exists exam | gzip > "$tmp"
size=$(stat -c %s "$tmp")
if [ "$size" -lt 1000 ]; then echo "backup FAILED: dump is only $size bytes; older backups kept" >&2; exit 1; fi
mv "$tmp" "$f"
ls -1t "$dir"/exam-*.sql.gz | tail -n +301 | xargs -r rm -f
echo "$f $size bytes"
