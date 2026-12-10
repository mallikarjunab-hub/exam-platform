#!/bin/bash
# Run on the server from ~/exam-platform: uploads sample-questions.csv using the admin password in .env
set -e
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
docker compose ps --format table
TOK=$(curl -s -X POST localhost/api/admin/login -H 'Content-Type: application/json' \
  --data "{\"password\":\"$ADMIN_PASSWORD\"}" | sed -E 's/.*"token":"([^"]*)".*/\1/')
[ ${#TOK} -gt 50 ] || { echo "admin login failed"; exit 1; }
curl -s -X POST localhost/api/admin/questions/upload -H "Authorization: Bearer $TOK" -F file=@sample-questions.csv; echo
curl -s localhost/api/admin/live -H "Authorization: Bearer $TOK" | head -c 100; echo
