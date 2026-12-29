#!/bin/bash
# Executed on HK. Only the transient Google consent link goes to the terminal.
set -euo pipefail
umask 077
cd /var/backups/beecount
install -d -m700 credentials
exec 9>credentials/auth.lock
flock -n 9 || { echo "Authorization already running" >&2; exit 1; }
rclone=/opt/beecount/bin/rclone
target=credentials/rclone.conf
if [[ ! -s "$target" ]]; then
  tmp=$(mktemp -d credentials/auth.XXXXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  # config create prints the raw token on stdout; never propagate it.
  timeout 600 "$rclone" --config "$tmp/rclone.conf" config create gdrive drive \
    scope drive.file config_is_local true config_team_drive false >/dev/null
  python3 - "$tmp/rclone.conf" <<'PY'
import configparser, json, sys
c = configparser.RawConfigParser()
c.read(sys.argv[1])
if c.get('gdrive', 'scope') != 'drive.file' or not json.loads(c.get('gdrive', 'token')).get('refresh_token'):
    sys.exit('Missing restricted scope or refresh token')
PY
  "$rclone" --config "$tmp/rclone.conf" mkdir gdrive:BeeCount-HK-v1
  chmod 600 "$tmp/rclone.conf"
  mv "$tmp/rclone.conf" "$target"
fi
systemctl start beecount-backup.service
python3 - <<'PY'
import json
from pathlib import Path
state=json.loads(Path('/var/lib/beecount-status/state.json').read_text())
if state['status']!='uploaded':raise SystemExit('Upload not confirmed')
print('Upload verified', state['lastUpload'])
PY
