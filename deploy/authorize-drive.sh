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
if [[ ! -s "$target" || ${1:-enable} == renew ]]; then
  tmp=$(mktemp -d credentials/auth.XXXXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  # Only accept an installed-app JSON over SSH stdin. No client secrets in argv.
  python3 -c '
import configparser, json, re, sys
app=json.load(sys.stdin)["installed"]
cid,secret=app["client_id"],app["client_secret"]
if not re.fullmatch(r"[A-Za-z0-9_-]+\.apps\.googleusercontent\.com",cid) or not re.fullmatch(r"[a-zA-Z0-9_-]+",secret):
    sys.exit("Invalid OAuth desktop client")
config=configparser.RawConfigParser()
config["gdrive"]={"type":"drive","scope":"drive.file","client_id":cid,"client_secret":secret}
with open(sys.argv[1],"x") as f: config.write(f)
' "$tmp/rclone.conf"
  # Never forward rclone's configuration output containing the refresh token.
  timeout 600 "$rclone" --config "$tmp/rclone.conf" config update gdrive \
    scope drive.file config_is_local true config_team_drive false >/dev/null
  python3 - "$tmp/rclone.conf" <<'PY'
import configparser, json, sys
c = configparser.RawConfigParser()
c.read(sys.argv[1])
if not c.get('gdrive','client_id') or not c.get('gdrive','client_secret') or c.get('gdrive', 'scope') != 'drive.file' or not json.loads(c.get('gdrive', 'token')).get('refresh_token'):
    sys.exit('Missing restricted scope or refresh token')
PY
  "$rclone" --config "$tmp/rclone.conf" mkdir gdrive:BeeCount-HK-v1
  chmod 600 "$tmp/rclone.conf"
  # Keep the previous credentials until the new login can access Drive.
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
