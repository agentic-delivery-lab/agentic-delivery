"""Verify the effective service sandbox before executing the admitted program."""
import json
import os
from pathlib import Path
import sys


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


if __name__ == "__main__":
    try:
        verify(json.loads(sys.argv[1]))
        command = sys.argv[2:]
        if not command or not os.path.isabs(command[0]):
            raise ValueError()
        os.execve(command[0], command, dict(os.environ))
    except Exception as error:
        category = str(error) if type(error) is ValueError and str(error) in {
            "privilege", "capabilities", "namespace", "home", "forbidden-path", "read-only", "writable", "writable-mount"
        } else "verification"
        print("Host sandbox rejected: " + category, file=sys.stderr)
        sys.exit(1)
