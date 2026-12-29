"""Accept two lines over an authenticated SSH pipe. Never log credentials."""

from pathlib import Path
import os, subprocess, sys

os.umask(0o077)
email, secret = sys.stdin.read().splitlines()
if "@" not in email or not secret:
    sys.exit("Invalid credentials")
bin = "/opt/beecount/bin/rclone"
password = subprocess.check_output(
    [bin, "obscure", "-"], input=secret + "\n", text=True
).strip()
path = Path("/etc/beecount/rclone.conf")
tmp = path.with_suffix(".new")
tmp.write_text(
    "[nut]\ntype = webdav\nurl = https://dav.jianguoyun.com/dav/\nvendor = other\nuser = "
    + email
    + "\npass = "
    + password
    + "\n"
)
try:
    subprocess.run([bin, "--config", tmp, "mkdir", "nut:BeeCount-HK-v1/"], check=True)
    tmp.replace(path)
finally:
    tmp.unlink(missing_ok=True)
