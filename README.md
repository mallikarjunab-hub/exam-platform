# Online Examination Platform

MCQ exam for ~300 concurrent students: 3 sections, shuffled questions, 45-minute timer, anti-cheat (fullscreen, tab-switch and copy/paste detection with auto-end after N violations), auto grading, admin panel with live monitoring, answer review and Excel/CSV export.

## Stack

- Frontend: React + Vite (`web/`)
- Backend: Node 20 + Express (`server/`)
- Database: PostgreSQL 16
- HTTPS: Caddy (automatic Let's Encrypt certificate)
- Everything runs with one `docker compose up`

## URLs

| Page | URL |
|---|---|
| Student exam | `https://YOUR-DOMAIN/` |
| Admin panel | `https://YOUR-DOMAIN/#/admin` |

## Run locally

```bash
cp .env.example .env        # edit the passwords
docker compose up --build
```

Open http://localhost (student) and http://localhost/#/admin (admin, password from `.env`, default `admin123`).

Upload `sample-questions.csv` from the admin **Questions** tab to try it out.

## Question file format (CSV or Excel)

| section | question | option_a | option_b | option_c | option_d | correct |
|---|---|---|---|---|---|---|
| 1 | What is 2+2? | 3 | 4 | 5 | 6 | B |

- `section` is 1, 2 or 3. `correct` is the letter of the right option. `option_e` / `option_f` are optional.
- Download a template from the admin Questions tab.
- Tick **Replace existing questions** to wipe the old bank. If students already started, this is blocked unless you confirm a full reset.

## Admin settings

- Exam duration, violations allowed, number of questions per section shown to each student (0 = whole bank), section names.
- **Exam open**: untick to stop new registrations/starts (students already writing can continue).
- **Show score to students** after submission.

## Anti-cheat behaviour

A browser cannot *prevent* a student from switching tabs or minimizing. It can only detect it. So:

- Exam starts only in fullscreen. Leaving fullscreen, switching tab/window or minimizing is **counted as a violation** and a red warning shows the count.
- Copy / cut / paste / right-click / Ctrl+C,V,X,A,P,S,U,F / F12 / DevTools shortcuts are blocked and logged (not counted).
- At the configured limit (default 5) the exam ends automatically and is graded from the answers so far.
- Every answer is saved to the server the moment it is clicked. If the browser crashes, the student re-registers with the same roll number + email and **resumes** with the same questions and the original timer.
- Timer is server-side; reloading does not reset it. A server job auto-submits anyone whose time expired even if their browser is closed.

## Deploy on any server

You need one Linux machine (a cloud VM, a college server, anything) with Docker and Docker Compose v2, and ports 80 and 443 reachable by the students. The app was load-tested with 300 simulated students on 2 vCPU / 8 GB RAM; that is a comfortable size for 200-300 at once.

1. **Install Docker** (Ubuntu example):
   ```bash
   sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
   sudo usermod -aG docker $USER && newgrp docker
   ```
2. **Domain (optional but recommended for HTTPS)**: point an `A` record, e.g. `exam.yourcollege.in`, at the server's public IP. Without a domain, set `DOMAIN=:80` and students use `http://SERVER-IP` (fullscreen still works; no HTTPS). If the IP is not fixed, remember it changes whenever the server is restarted.
3. **Copy the project** to the server, for example into `~/exam-platform` (the helper scripts in `deploy/` assume that folder; edit their `cd` line if you use another).
4. **Configure**:
   ```bash
   cd exam-platform
   cp .env.example .env
   nano .env            # set DB_PASSWORD, JWT_SECRET, ADMIN_PASSWORD, DOMAIN
   ```
5. **Start**: `docker compose up -d --build`. Caddy obtains the certificate automatically within a minute.
   - `.env` must have **LF** line endings. A file saved on Windows with CRLF puts a hidden `\r` at the end of every password and nothing will log in. Check with `cat -A .env` (no `^M` should appear).
   - To load the sample questions from the server itself: `bash deploy/seed.sh` (uses the password in `.env`).
6. Open `https://YOUR-DOMAIN/#/admin`, upload your questions, check the settings.
7. **Rehearsal**: do a dry run with a few staff the day before and watch the Live tab. Then clear the rehearsal attempts with `bash deploy/wipe-students.sh`.
8. **After the exam**: download the results CSV and take a database backup (see below) before shutting the server down.

Update to a newer build: copy the new files over the old ones (keep `.env`) and run `docker compose up -d --build`. The database volume is untouched.

## Capacity

300 students × (1 heartbeat / 15 s + 1 save per answer) ≈ 20–40 requests/s at peak. A 2 vCPU / 8 GB machine handles this with large headroom; the app was load-tested with 300 simulated students (see `loadtest.js`).

```bash
node loadtest.js http://localhost 300
```

## Day-of checklist

- Exam open ✔ (Settings), correct duration ✔, questions count per section ✔
- Tell students: laptop/desktop, Chrome/Edge/Firefox, allow fullscreen, don't press Esc / Alt-Tab / Win key.
- Keep the Admin → Live tab open; "offline?" next to a student means they lost connection — their timer continues.
- Force-submit a student from their detail view if needed.

## One attempt per student

- The roll number is the identity. Registering again with the same roll number + email resumes the same attempt; once it is submitted, the student only sees the "finished" screen — the test cannot be restarted.
- The same email cannot register a second roll number (409).
- A roll number cannot be re-registered with a different email (409).
- On shared desktops, the finished screen's **Done — next student** button clears the browser session for the next student.
- `node deploy/double-attempt-test.mjs http://HOST ADMIN_PASSWORD` verifies all of the above against a running server.

## Exam-day security checklist
1. Students register directly with their roll number (no pre-registered list). One attempt per roll number and per email is enforced; ask invigilators to check IDs against the roll number typed.
2. Keep **Exam open** unticked until the start minute; tick it when students are seated.
3. Re-registering (crash recovery) needs the same roll number, email **and phone**, and is refused while the old browser is still sending heartbeats — tell students to wait a minute after a crash.
4. `.env` must hold real secrets: the stack refuses to start without them, and the server refuses dev defaults in production.
5. After the exam: download the CSV and a database backup, then shut the server down.

## Where the data lives and backups

- Database: **PostgreSQL 16** in the `db` container. Its files are in the Docker volume `<project folder>_pgdata` (for example `exam-platform_pgdata`). The data survives container restarts, redeploys and server reboots. It is lost only if the volume is deleted (`docker compose down -v`) or the machine's disk is destroyed.
- Tables: `students` (name, email, roll_no, department, phone), `attempts` (one per student: status, start/end time, violations, score, section scores, the student's own question order, IP, user agent), `answers` (one row per answered question), `violations` (every detected event), `questions`, `settings`.
- One-off backup: `docker compose exec -T db pg_dump -U exam exam | gzip > backup.sql.gz`
- Automatic backups: `bash deploy/install-backup-cron.sh` dumps the whole database every 5 minutes to `~/backups/exam-<timestamp>.sql.gz` and keeps the newest 300. A failed dump exits with an error and never replaces or rotates away good backups. Restore with `bash deploy/restore.sh ~/backups/<file>`: it refuses while any attempt is in progress (`FORCE=1` overrides), backs up the current state first, and restarts the app.
- Copy the dumps off the server after the exam.

## Checking a running server

- `node deploy/double-attempt-test.mjs http://HOST ADMIN_PASSWORD`: one attempt per student.
- `node deploy/resume-test.mjs http://HOST ADMIN_PASSWORD`: a crashed browser resumes the same attempt.
- `node deploy/late-submit-test.mjs http://localhost ADMIN_PASSWORD` and `node deploy/guards-test.mjs http://localhost ADMIN_PASSWORD`: late submits, sessions, answers racing the grading, and CSV ranks. Run these from the project folder on the server itself, because they move deadlines through Docker.
- The tests create students with `@example.com` emails. Clear them before the real exam with `bash deploy/wipe-students.sh`.
