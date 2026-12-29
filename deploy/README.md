# BeeCount on Bun

This branch adds a separate native server for one Linux host. The Cloudflare entry point remains in src/worker.ts. Use Bun 1.3.11, Node for the web build and pnpm 10.15.1. No Docker is required.

## Development

Install dependencies with npm ci --ignore-scripts, then run bash native/test.sh from the project root with Bun on PATH. The runner replaces only imports in temporary copies of upstream tests and runs a two-account HTTP/WebSocket integration test on loopback. The native adapter runs versioned SQL migrations and verifies their hashes. Never point TEST_LOOPBACK at production data. It enables open registration for local tests.

Build the frontend with pnpm install --frozen-lockfile and pnpm -C apps/web build from frontend/. Only the built dist directory and the Hono runtime dependency need to ship with backend code. The deployment script stages a new commit under /opt/beecount/releases and runs a smoke test against a fresh database. Review the SSH alias and paths before using it. It does not activate a release.

## Host layout

- /opt/beecount/bin contains bun, rclone, age and age-keygen. The independent ACME home /opt/beecount/acme uses a short-lived IP certificate. The certificate timer needs TCP 80 free for standalone validation. TCP 8443 serves HTTPS and WSS directly. Do not enable a second listener on 443.
- /etc/beecount/env is root-only. Set DATA_DIR=/var/lib/beecount, JWT_SECRET to a persistent random 48-byte hex secret, TLS_KEY=/run/credentials/beecount.service/key and TLS_CERT=/run/credentials/beecount.service/cert. Put the TLS key and chain under /etc/beecount as key.pem and cert.pem. The systemd unit passes these credentials to the unprivileged service. Never commit environment files, keys or production data.
- The beecount system user owns /var/lib/beecount (0700). Initialize an empty DB once by running bun native/server.ts --init-admin with the environment above as that user, supplying email and password on two stdin lines. Public registration is disabled. Use the admin interface to create individual users.
- The root-owned directory /var/lib/beecount-status (0755) contains only sanitized backup status. /var/backups/beecount and /etc/beecount are root-only (0700). Put an age **public** recipient in /etc/beecount/recipient and store the private recovery key offline along with the JWT secret. Keep these across upgrades.
- Switch /opt/beecount/current to the tested release, install the supplied service and timer files under /etc/systemd/system, reload systemd, enable the application and both timers. Check /healthz, /api/v1/version, TLS expiry, admin login, WS upgrade, and a real push/pull. Test with two phones before relying on the ledger.

## Backup operations

Create a dedicated project with Drive API enabled and an external Google Auth Platform app in production. Create a Desktop OAuth client and keep its downloaded JSON in ~/.config/beecount-hk/google-desktop.json (mode 0600) outside Git. Use only drive.file. Do not use the shared rclone client. Testing mode may expire offline access after seven days.

Run deploy/enable-drive.command from the Mac with the hk SSH alias and the recovery key in ~/.config/beecount-hk. It forwards a temporary loopback-only OAuth callback to rclone on HK. Select the Google One account and grant only drive.file access. Never share the authorization URL or token. The root-only OAuth config in /var/backups/beecount/credentials must remain writable for token rotation. Keep the same account and OAuth app when restoring on a replacement host. Use a dedicated BeeCount-HK-v1 folder. Rclone moves old versions to Drive trash by default. Run systemctl start beecount-backup.service and check the status page and journal. Without credentials the timer creates encrypted local copies only. The daily job retains two local and thirty uploaded snapshots. Attachment objects use SHA-256 file names, so equal inputs are recognizable. Local immutable source objects are intentionally retained until offline garbage collection. Monitor disk and Google Drive quotas. A failed upload leaves the previous successful cloud version in place. Remote verification during upload checks sizes. Periodically perform a full restore to verify contents.

After moving from testing to production or revoking a grant, run `deploy/enable-drive.command --reauthorize` with the same Google account and client. The original credentials remain in place until the replacement has passed the Drive folder check.

For a restore drill, use a private temporary directory with enough space for all objects. Supply the private key temporarily on a restricted memory filesystem or recover on a trusted host. Run python3 deploy/backup.py restore-cloud SNAPSHOT.sqlite.gz.age NEW_DIR KEY_PATH for Google Drive, or restore for a local snapshot. The destination must not exist. The script checks SQLite integrity, foreign keys and object digests. Remove the temporary identity after use. Never overwrite live data. To recover, stop only BeeCount, preserve the old directory including WAL and SHM, install the verified new directory with owner beecount and permissions 0700, and test on a separate port before reopening. Validate device cursors and reconcile changes made since the snapshot.

Before every upgrade take a snapshot. Revert the current symlink only for schema-compatible versions. If migrations changed, stage the previous DB separately and reconcile newer writes before restoring. The application intentionally keeps sync_changes for long-offline clients. Track database growth. No other system service needs restarting.
