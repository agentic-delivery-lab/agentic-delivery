"""Verify the effective service sandbox before executing the admitted program."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys


def verify_files(files):
    # The user manager resolves bind sources in its own mount namespace.
    # Check the files again here, after the service's mounts are in place.
    if not isinstance(files, list) or not 1 <= len(files) <= 130:
        raise ValueError("runtime")
    seen = set()
    for item in files:
        if (not isinstance(item, dict) or set(item) != {"path", "sha256"}
                or not isinstance(item["path"], str) or not isinstance(item["sha256"], str)
                or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])):
            raise ValueError("runtime")
        path = Path(item["path"])
        if not path.is_absolute() or path.resolve() != path or path in seen:
            raise ValueError("runtime")
        seen.add(path)
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("runtime")
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
            after = os.fstat(stream.fileno())
        if ((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
                != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)
                or digest != item["sha256"]):
            raise ValueError("runtime")


def verify_mounts(evidence):
    if not isinstance(evidence, dict) or set(evidence) != {"roots", "entries"}:
        raise ValueError("runtime")
    roots, entries = evidence["roots"], evidence["entries"]
    if not isinstance(roots, list) or not roots or not isinstance(entries, list) or not 1 <= len(entries) <= 1024:
        raise ValueError("runtime")
    known = set()
    for entry in entries:
        if (not isinstance(entry, dict) or set(entry) != {"path", "dev", "ino"}
                or not all(isinstance(value, str) for value in entry.values())):
            raise ValueError("runtime")
        path = Path(entry["path"])
        if not path.is_absolute() or path.resolve() != path or path in known:
            raise ValueError("runtime")
        info = path.stat()
        if str(info.st_dev) != entry["dev"] or str(info.st_ino) != entry["ino"]:
            raise ValueError("runtime")
        known.add(path)
    if not all(isinstance(root, str) and Path(root) in known for root in roots):
        raise ValueError("runtime")
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), line.split()[4])
        point = Path(mount)
        if any(Path(root) in point.parents for root in roots) and point not in known:
            raise ValueError("runtime")


def verify(spec):
    status = Path("/proc/self/status").read_text()
    fields = dict(line.split(":", 1) for line in status.splitlines() if ":" in line)
    if fields.get("NoNewPrivs", "").strip() != "1":
        raise ValueError("privilege")
    if any(int(fields[name].strip(), 16) for name in ("CapEff", "CapPrm", "CapInh", "CapAmb")):
        raise ValueError("capabilities")
    for name, original in spec["namespaces"].items():
        if os.readlink("/proc/self/ns/" + name) == original:
            raise ValueError("namespace")
    home = Path(spec["home"])
    if home.exists():
        info = home.stat()
        if [info.st_dev, info.st_ino] == spec["homeIdentity"]:
            raise ValueError("home")
    for directory, original in spec["hidden"].items():
        try:
            info = Path(directory).stat()
            if [info.st_dev, info.st_ino] == original:
                raise ValueError("home")
        except (FileNotFoundError, PermissionError, NotADirectoryError):
            pass
    for file in spec["forbidden"]:
        try:
            os.stat(file)
            raise ValueError("forbidden-path")
        except (FileNotFoundError, PermissionError, NotADirectoryError):
            pass
    for file in spec["readOnly"]:
        if not os.statvfs(file).f_flag & os.ST_RDONLY:
            raise ValueError("read-only")
    for directory in spec["writable"]:
        if not os.path.isdir(directory) or not os.access(directory, os.W_OK):
            raise ValueError("writable")
        if os.statvfs(directory).f_flag & os.ST_RDONLY:
            raise ValueError("writable-mount")
    verify_files(spec["files"])
    verify_mounts(spec["mounts"])


if __name__ == "__main__":
    try:
        verify(json.loads(sys.argv[1]))
        command = sys.argv[2:]
        if (not command or not os.path.isabs(command[0])
                or command[0] not in {item["path"] for item in json.loads(sys.argv[1])["files"]}):
            raise ValueError()
        os.execve(command[0], command, dict(os.environ))
    except Exception as error:
        category = str(error) if type(error) is ValueError and str(error) in {
            "privilege", "capabilities", "namespace", "home", "forbidden-path", "read-only", "writable", "writable-mount", "runtime"
        } else "verification"
        print("Host sandbox rejected: " + category, file=sys.stderr)
        sys.exit(1)
