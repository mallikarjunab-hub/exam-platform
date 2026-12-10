#!/bin/bash
# Run once on the server: dumps the database every 5 minutes (see backup.sh) into ~/backups.
here="$(cd "$(dirname "$0")" && pwd)"
chmod +x "$here/backup.sh"
mkdir -p ~/backups
( crontab -l 2>/dev/null | grep -v backup.sh; echo "*/5 * * * * bash $here/backup.sh >> ~/backups/backup.log 2>&1" ) | crontab -
crontab -l
