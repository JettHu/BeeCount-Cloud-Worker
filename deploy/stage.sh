#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -f frontend/apps/web/dist/index.html
test -f node_modules/hono/package.json
release=$(git rev-parse --short=12 HEAD)
export COPYFILE_DISABLE=1
tar --no-xattrs -czf - src native deploy migrations package.json LICENSE THIRD-PARTY-NOTICES.md node_modules/hono frontend/apps/web/dist |
  ssh ${BC_SSH_OPTIONS:-} hk "set -eu; cd /opt/beecount/releases; mkdir $release; tar xzf - -C $release; cd $release; chmod -R a+rX .; runuser -u beecount -- /opt/beecount/bin/bun native/check.ts; systemd-analyze verify deploy/beecount.service deploy/beecount-backup.timer deploy/beecount-cert.timer"
