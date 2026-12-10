#!/bin/bash
# Exam-day reset: lists the registered students, backs up, then deletes every student/attempt/answer/violation.
# Questions and settings are kept. Usage on the server: bash deploy/wipe-students.sh
set -e
cd "$(dirname "$0")/.."
Q() { docker compose exec -T db psql -U exam -d exam "$@"; }
echo "== students before wipe (excluding load-test rows)"
Q -c "select s.name, s.roll_no, s.department, a.status, s.created_at from students s join attempts a on a.student_id=s.id where s.email not like '%example.com' order by s.id"
Q -c "select count(*) as total_students from students"
bash deploy/backup.sh
Q -c "truncate answers, violations, attempts, students restart identity"
echo "== after"
Q -c "select (select count(*) from questions) questions, (select count(*) from students) students, (select count(*) from attempts) attempts, (select value from settings where key='exam_open') exam_open"
