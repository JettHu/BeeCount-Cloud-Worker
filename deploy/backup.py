"""Daily SQLite snapshot, immutable encrypted objects, optional Google Drive replication."""

import fcntl, gzip, hashlib, json, os, re, shutil, sqlite3, subprocess, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path

BIN = Path("/opt/beecount/bin")
STORE = Path(os.getenv("BC_STORE", "/var/backups/beecount"))
DATA = Path(os.getenv("BC_DATA", "/var/lib/beecount"))
CONFIG = Path("/var/backups/beecount/credentials/rclone.conf")
RECIPIENT = Path("/etc/beecount/recipient")
REMOTE = "gdrive:BeeCount-HK-v1/"
os.umask(0o077)


def sha(p):
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check(db):
    if (
        db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
        or db.execute("PRAGMA foreign_key_check").fetchone()
    ):
        raise ValueError("Database integrity check failed")
    digests = [r[0] for r in db.execute("SELECT DISTINCT digest FROM local_objects")]
    if any(not re.fullmatch("[0-9a-f]{64}", d) for d in digests):
        raise ValueError("Invalid object reference")
    return sorted(digests)


def remote(*args):
    return subprocess.check_output(
        [
            BIN / "rclone",
            "--config",
            CONFIG,
            "--retries",
            "3",
            "--retries-sleep",
            "15s",
            "--tpslimit",
            "3",
            "--transfers",
            "1",
            "--checkers",
            "1",
            *args,
        ],
        text=True,
    )


def encrypt(source, target):
    tmp = target.with_suffix(".partial")
    tmp.unlink(missing_ok=True)
    subprocess.run([BIN / "age", "-R", RECIPIENT, "-o", tmp, source], check=True)
    tmp.replace(target)


def rotate(index, keep, delete):
    records = sorted(index.glob("*.json"))
    live = set()
    for item in records[-keep:]:
        live.update(json.loads(item.read_text()))
    for item in records[:-keep]:
        keys = json.loads(item.read_text())
        delete(item.stem + ".sqlite.gz.age")
        item.unlink()
        for key in set(keys) - live:
            if not any(key in json.loads(p.read_text()) for p in index.glob("*.json")):
                delete(key + ".age")


def publish(status):
    if "BC_STORE" in os.environ:
        return
    folder = Path("/var/lib/beecount-status")
    last = STORE / "last-upload"
    tmp = folder / "state.tmp"
    tmp.write_text(
        json.dumps(
            dict(
                status=status,
                updated=datetime.now(timezone.utc).isoformat(),
                lastUpload=last.read_text() if last.exists() else None,
            )
        )
    )
    tmp.chmod(0o644)
    tmp.replace(folder / "state.json")


def backup():
    STORE.mkdir(exist_ok=True)
    lock = (STORE / "lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    for d in ["local", "remote", "files"]:
        (STORE / d).mkdir(exist_ok=True)
    files = STORE / "files"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    name = stamp + ".sqlite.gz.age"
    with tempfile.TemporaryDirectory(dir=STORE) as temp:
        scratch = Path(temp)
        db = scratch / "ledger.sqlite"
        origin = sqlite3.connect(
            "file:" + str(DATA / "ledger.sqlite") + "?mode=ro", uri=True
        )
        snapshot = sqlite3.connect(db)
        origin.backup(snapshot, pages=128)
        origin.close()
        digests = check(snapshot)
        snapshot.close()
        for digest in digests:
            source = DATA / "objects" / digest
            if sha(source) != digest:
                raise ValueError("Missing or corrupt attachment")
            out = files / (digest + ".age")
            if not out.exists():
                encrypt(source, out)
        with (
            db.open("rb") as f,
            gzip.open(scratch / "db.gz", "wb", compresslevel=4) as z,
        ):
            shutil.copyfileobj(f, z)
        encrypt(scratch / "db.gz", files / name)
    (STORE / "local" / (stamp + ".json")).write_text(json.dumps(digests))
    rotate(STORE / "local", 2, lambda n: (files / n).unlink(missing_ok=True))
    print("Local encrypted snapshot ready", name, flush=True)
    if not CONFIG.exists():
        publish("local-only")
        print("Google Drive credentials missing. Local snapshot only.")
        return
    remote("mkdir", REMOTE)
    sizes = {
        e["Name"]: e["Size"]
        for e in json.loads(remote("lsjson", REMOTE, "--files-only"))
    }

    def upload(n):
        if sizes.get(n) != (files / n).stat().st_size:
            remote("copyto", files / n, REMOTE + n, "--ignore-times")

    for digest in digests:
        upload(digest + ".age")
    upload(name)
    verified = {
        e["Name"]: e["Size"]
        for e in json.loads(remote("lsjson", REMOTE, "--files-only"))
    }
    for n in [name] + [d + ".age" for d in digests]:
        if verified.get(n) != (files / n).stat().st_size:
            raise ValueError("Remote size mismatch")
    (STORE / "remote" / (stamp + ".json")).write_text(json.dumps(digests))
    rotate(
        STORE / "remote",
        30,
        lambda n: remote("deletefile", REMOTE + n) if n in verified else None,
    )
    (STORE / "last-upload").write_text(stamp)
    publish("uploaded")
    print("Google Drive upload verified", name)


def restore(name, dest, identity, cloud):
    if not re.fullmatch(r"\d{8}T\d{6}Z\.sqlite\.gz\.age", name):
        raise ValueError("Bad backup name")
    dest.mkdir(exist_ok=False)
    (dest / "objects").mkdir()

    def decrypt(n, out):
        src = STORE / "files" / n
        if cloud:
            src = dest / "download.age"
            remote("copyto", REMOTE + n, src, "--ignore-times")
        subprocess.run([BIN / "age", "-d", "-i", identity, "-o", out, src], check=True)
        if cloud:
            src.unlink()

    decrypt(name, dest / "db.gz")
    with gzip.open(dest / "db.gz") as f, (dest / "ledger.sqlite").open("xb") as target:
        shutil.copyfileobj(f, target)
    (dest / "db.gz").unlink()
    db = sqlite3.connect(dest / "ledger.sqlite")
    digests = check(db)
    db.close()
    for d in digests:
        out = dest / "objects" / d
        decrypt(d + ".age", out)
        if sha(out) != d:
            raise ValueError("Bad restored object")
    print("Restore verified, objects:", len(digests))


if __name__ == "__main__":
    if len(sys.argv) == 1:
        try:
            backup()
        except Exception:
            publish("failed")
            raise
    elif len(sys.argv) == 5 and sys.argv[1] in ("restore", "restore-cloud"):
        restore(
            sys.argv[2], Path(sys.argv[3]), sys.argv[4], sys.argv[1] == "restore-cloud"
        )
    else:
        sys.exit(
            "Usage: backup.py [restore|restore-cloud filename new_directory age_identity]"
        )
