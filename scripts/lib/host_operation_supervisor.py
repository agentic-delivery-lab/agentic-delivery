"""Linux host-side recovery journal for an isolated, trusted controller.

The journal must live outside the execution root and outside the task sandbox.
The host operator owns the directory and systemd user manager. This module
does not grant runtime admission. A caller must bind its scope and fence to the
durable operation ledger before using any recovery evidence.
"""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid


class SupervisorHold(RuntimeError):
    """The host cannot establish a safe recovery disposition."""


def _hold():
    raise SupervisorHold("Host recovery evidence is incomplete; preserve the operation.")


def _uuid(value):
    try:
        parsed = uuid.UUID(value)
        if str(parsed) != value or parsed.version != 4:
            _hold()
    except (ValueError, TypeError, AttributeError):
        _hold()
    return value


def _boot():
    value = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    return _uuid(value)


def _private_directory(root, execution_root):
    root = Path(root)
    execution_root = Path(execution_root)
    if not execution_root.is_absolute() or execution_root.resolve() != execution_root:
        _hold()
    if (not root.is_absolute() or root.resolve() != root or root == execution_root
            or execution_root in root.parents or root in execution_root.parents):
        _hold()
    root.mkdir(mode=0o700, parents=False, exist_ok=True)
    info = root.lstat()
    if not root.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        _hold()
    return root


def _private_read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not (info.st_uid == os.getuid() and info.st_nlink == 1 and not info.st_mode & 0o077
                and __import__("stat").S_ISREG(info.st_mode) and info.st_size <= 65536):
            _hold()
        return json.load(stream)


def _save(path, value):
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".journal-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, sort_keys=True, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class SystemdHost:
    """Observe and stop only the exact transient unit created by this host."""

    @staticmethod
    def _run(args):
        try:
            return subprocess.run(args, check=True, capture_output=True, text=True, timeout=30,
                                  env={"PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
                                       "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}",
                                       "SYSTEMD_PAGER": "cat", "LC_ALL": "C"}).stdout
        except (OSError, subprocess.SubprocessError):
            _hold()

    def start(self, unit, description, command, seconds):
        self._run(["/usr/bin/systemd-run", "--user", "--quiet", f"--unit={unit}",
                   f"--description={description}", "--slice=app.slice", "--property=RemainAfterExit=yes",
                   "--property=ExitType=cgroup",
                   "--property=KillMode=control-group", "--property=SendSIGKILL=yes",
                   "--property=Restart=no", "--property=NoNewPrivileges=yes", f"--property=RuntimeMaxSec={seconds}",
                   "--", *command])

    def start_attached(self, unit, description, command, seconds, cwd, environment, host_root, execution_root, writable_paths, read_only_paths, expected_files, mounts_evidence):
        # --pipe connects only the service's protocol streams. Clear the
        # manager's inherited environment before starting the admitted binary.
        home = Path.home()
        info = home.stat()
        hidden = {}
        for directory in ("/home", "/root", "/etc", "/var", "/opt", "/srv", "/mnt", "/media", "/run", "/tmp",
                          str(host_root), str(execution_root)):
            try:
                item = Path(directory).stat()
                hidden[directory] = [item.st_dev, item.st_ino]
            except FileNotFoundError:
                pass
        public = [file for file in ("/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/hosts",
                  "/etc/resolv.conf", "/etc/ld.so.cache", "/etc/gai.conf", "/etc/localtime",
                  "/etc/ssl/certs", "/etc/ssl/cert.pem") if Path(file).exists()]
        private_roots = [directory + ":ro" for directory in ("/etc", "/var", "/opt", "/srv", "/mnt", "/media", "/run")
                         if Path(directory).is_dir()]
        sandbox = {"namespaces": {name: os.readlink("/proc/self/ns/" + name) for name in ("pid", "mnt", "user")},
                   "home": str(home), "homeIdentity": [info.st_dev, info.st_ino],
                   "hidden": hidden,
                   "forbidden": [str(host_root / ".lock"), "/etc/agentic-delivery/runtime-authority/owner.pub",
                                 f"/run/user/{os.getuid()}/bus"],
                   "readOnly": read_only_paths, "writable": writable_paths, "files": expected_files, "mounts": mounts_evidence}
        # Read the verifier in the controller's namespace. The user manager
        # may resolve the same pathname to a different file on the host.
        helper = Path(__file__).with_name("host_operation_sandbox.py").read_text(encoding="utf-8")
        args = ["/usr/bin/systemd-run", "--user", "--quiet", "--pipe", "--wait", "--expand-environment=no",
                f"--unit={unit}", f"--description={description}", "--slice=app.slice",
                "--property=ExitType=cgroup", "--property=KillMode=control-group",
                "--property=SendSIGKILL=yes", "--property=Restart=no",
                "--property=NoNewPrivileges=yes", f"--property=RuntimeMaxSec={seconds}",
                "--property=PrivateUsers=yes", "--property=PrivatePIDs=yes",
                "--property=ProtectProc=invisible", "--property=ProtectSystem=strict",
                "--property=ProtectHome=tmpfs",
                "--property=PrivateDevices=yes",
                "--property=TemporaryFileSystem=" + " ".join(private_roots),
                "--property=PrivateTmp=yes",
                "--property=BindPaths=" + " ".join(writable_paths),
                "--property=BindReadOnlyPaths=" + " ".join([*read_only_paths, *public]),
                "--property=ReadWritePaths=" + " ".join(writable_paths),
                f"--property=InaccessiblePaths=-{host_root} -/etc/agentic-delivery/runtime-authority -/run/user/{os.getuid()}",
                f"--working-directory={cwd}", "--", "/usr/bin/env", "-i",
                *[f"{key}={value}" for key, value in environment.items()],
                "/usr/bin/python3", "-I", "-B", "-c", helper, json.dumps(sandbox, separators=(",", ":")), *command]
        return subprocess.Popen(args, stdin=subprocess.PIPE, env={"PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
                                           "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}", "LC_ALL": "C"})

    def observe(self, unit):
        output = self._run(["/usr/bin/systemctl", "--user", "show", unit,
                            "--property=Id,Description,LoadState,ActiveState,SubState,InvocationID,ControlGroup,Transient,KillMode,Slice,ExitType"])
        return dict(line.split("=", 1) for line in output.splitlines() if "=" in line)

    def group_for(self, unit):
        output = self._run(["/usr/bin/systemctl", "--user", "show", "app.slice", "--property=ControlGroup"])
        group = output.strip().removeprefix("ControlGroup=")
        if not group.startswith("/user.slice/") or not group.endswith("/app.slice"):
            _hold()
        return group + "/" + unit

    def stop(self, unit):
        self._run(["/usr/bin/systemctl", "--user", "stop", unit])

    @staticmethod
    def group_empty(group):
        if not isinstance(group, str) or not group.startswith("/user.slice/") or ".." in Path(group).parts:
            _hold()
        root = Path("/sys/fs/cgroup")
        directory = root / group.lstrip("/")
        if directory.resolve() != directory:
            _hold()
        try:
            events = dict(line.split() for line in (directory / "cgroup.events").read_text().splitlines())
        except FileNotFoundError:
            if directory.exists():
                _hold()
            return True
        return events.get("populated") == "0"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        _hold()


def revoke_github_token(token):
    request = urllib.request.Request("https://api.github.com/installation/token", method="DELETE",
                                    headers={"Authorization": f"Bearer {token}",
                                             "Accept": "application/vnd.github+json",
                                             "X-GitHub-Api-Version": "2022-11-28",
                                             "User-Agent": "agentic-delivery-host-supervisor"})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
            if response.status != 204:
                _hold()
    except (OSError, urllib.error.URLError, ValueError):
        _hold()


class HostOperationSupervisor:
    """Keep process and credential evidence outside the disposable execution root.

    Unknown token issuance and unknown revocation outcomes remain held. The
    caller supplies a known token only after recording the issuance intent.
    No token or command is returned in a recovery receipt.
    """

    def __init__(self, root, execution_root, host=None, revoke=revoke_github_token):
        self.root = _private_directory(root, execution_root)
        self.execution_root = Path(execution_root)
        self.host = host or SystemdHost()
        self.revoke = revoke

    @contextlib.contextmanager
    def _locked(self, operation, fence):
        name = _uuid(operation)
        if not isinstance(fence, str) or not re.fullmatch(r"[1-9][0-9]{0,19}:[1-9][0-9]{0,9}", fence):
            _hold()
        fd = os.open(self.root / ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077:
                _hold()
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield self.root / (name + "-" + fence.replace(":", "-") + ".json")
        finally:
            os.close(fd)

    @staticmethod
    def _binding(scope, fence):
        if not isinstance(scope, str) or not re.fullmatch(r"[0-9a-f]{64}", scope):
            _hold()
        if not isinstance(fence, str) or not re.fullmatch(r"[1-9][0-9]{0,19}:[1-9][0-9]{0,9}", fence):
            _hold()

    @staticmethod
    def _unit(operation, scope, fence):
        digest = hashlib.sha256(f"{operation}:{scope}:{fence}".encode()).hexdigest()
        return "adl-operation-" + digest + ".service"

    def prepare(self, operation, scope, fence):
        self._binding(scope, fence)
        with self._locked(operation, fence) as path:
            if path.exists():
                _hold()
            # The host journal also holds account-wide ownership across local
            # root loss. A new fence cannot displace an unsettled attempt.
            for existing in self.root.glob("*.json"):
                previous = _private_read(existing)
                if previous.get("version") != 1 or previous.get("state") != "settled" or previous.get("token") is not None:
                    _hold()
            record = {"version": 1, "operation": operation, "scope": scope, "fence": fence,
                      "boot": _boot(), "unit": self._unit(operation, scope, fence),
                      "nonce": secrets.token_hex(32), "state": "issuing", "token": None}
            _save(path, record)

    def _read(self, path, operation, scope, fence):
        self._binding(scope, fence)
        record = _private_read(path)
        if (record.get("version") != 1 or record.get("operation") != operation
                or record.get("scope") != scope or record.get("fence") != fence
                or record.get("unit") != self._unit(operation, scope, fence)
                or not re.fullmatch(r"[0-9a-f]{64}", record.get("nonce", ""))):
            _hold()
        _uuid(record.get("boot"))
        return record

    def record_token(self, operation, scope, fence, token):
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_]{20,512}", token):
            _hold()
        with self._locked(operation, fence) as path:
            record = self._read(path, operation, scope, fence)
            if record["state"] != "issuing":
                _hold()
            record.update(state="ready", token=token)
            _save(path, record)

    def start(self, operation, scope, fence, command, seconds):
        if (not isinstance(command, list) or not command or not all(isinstance(s, str) and s and "\0" not in s for s in command)
                or not Path(command[0]).is_absolute() or type(seconds) is not int or not 1 <= seconds <= 1800):
            _hold()
        with self._locked(operation, fence) as path:
            record = self._read(path, operation, scope, fence)
            if record["state"] != "ready" or record["boot"] != _boot():
                _hold()
            record["state"] = "launching"
            _save(path, record)
            self.host.start(record["unit"], "Agentic delivery " + record["nonce"], command, seconds)
            observed = self._observe(record)
            record.update(state="running", invocation=observed["InvocationID"], group=observed["ControlGroup"])
            _save(path, record)

    def launch_attached(self, operation, scope, fence, command, seconds, cwd, environment, read_only_paths, writable_paths, codex_home, expected_files, mounts_evidence):
        allowed = {"PATH", "HOME", "LANG", "CODEX_HOME"}
        if (not isinstance(command, list) or not command or not all(isinstance(s, str) and s and "\0" not in s for s in command)
                or not Path(command[0]).is_absolute() or type(seconds) is not int or not 1 <= seconds <= 1800
                or not isinstance(cwd, str) or not Path(cwd).is_absolute() or Path(cwd).resolve() != Path(cwd)
                or any(c.isspace() or c in "\\%" for c in str(self.root) + str(self.execution_root))
                or not isinstance(read_only_paths, list) or not 1 <= len(read_only_paths) <= 1024
                or not all(isinstance(p, str) and Path(p).is_absolute() and Path(p).resolve() == Path(p)
                           and not any(c.isspace() or c in "\\%" for c in p)
                           and p not in ("/", "/home", "/root", "/run", "/run/user") for p in read_only_paths)
                or not isinstance(expected_files, list) or not 1 <= len(expected_files) <= 130
                or not all(isinstance(f, dict) and set(f) == {"path", "sha256"}
                           and isinstance(f["path"], str) and f["path"] in read_only_paths
                           and isinstance(f["sha256"], str) and re.fullmatch(r"[0-9a-f]{64}", f["sha256"])
                           for f in expected_files)
                or len({f["path"] for f in expected_files}) != len(expected_files)
                or command[0] not in {f["path"] for f in expected_files}
                or not isinstance(mounts_evidence, dict) or set(mounts_evidence) != {"roots", "entries"}
                or not isinstance(mounts_evidence["roots"], list) or not mounts_evidence["roots"]
                or not isinstance(mounts_evidence["entries"], list) or not 1 <= len(mounts_evidence["entries"]) <= 1024
                or not all(isinstance(e, dict) and set(e) == {"path", "dev", "ino"}
                           and all(isinstance(v, str) for v in e.values()) and e["path"] in read_only_paths
                           and e["dev"].isdigit() and e["ino"].isdigit() for e in mounts_evidence["entries"])
                or not all(isinstance(r, str) and r in {e["path"] for e in mounts_evidence["entries"]}
                           for r in mounts_evidence["roots"])
                or not all(f["path"] in {e["path"] for e in mounts_evidence["entries"]} for f in expected_files)
                or not isinstance(writable_paths, list) or not 1 <= len(writable_paths) <= 4
                or not isinstance(codex_home, str) or not Path(codex_home).is_absolute()
                or Path(codex_home).resolve() != Path(codex_home) or not Path(codex_home).is_dir()
                or Path(codex_home) == self.root or self.root in Path(codex_home).parents
                or Path(codex_home) in self.root.parents or Path(codex_home) == self.execution_root
                or self.execution_root in Path(codex_home).parents or Path(codex_home) in self.execution_root.parents
                or environment.get("CODEX_HOME") != codex_home or codex_home not in writable_paths
                or not all(isinstance(p, str) and Path(p).is_absolute() and Path(p).resolve() == Path(p)
                           and Path(p).is_dir() and (self.execution_root in Path(p).parents or p == codex_home)
                           and not any(c.isspace() or c in "\\%" for c in p) for p in writable_paths)
                or any(Path(w) == Path(r) or Path(w) in Path(r).parents or Path(r) in Path(w).parents
                       for w in writable_paths for r in read_only_paths)
                or not isinstance(environment, dict) or not set(environment).issubset(allowed)
                or any(environment.get(key) not in writable_paths for key in ("HOME", "CODEX_HOME") if key in environment)
                or not all(isinstance(v, str) and "\0" not in v for v in environment.values())):
            _hold()
        with self._locked(operation, fence) as path:
            record = self._read(path, operation, scope, fence)
            if record["state"] != "ready" or record["boot"] != _boot():
                _hold()
            record["state"] = "launching"
            _save(path, record)
            child = self.host.start_attached(record["unit"], "Agentic delivery " + record["nonce"],
                                             command, seconds, cwd, environment, self.root, self.execution_root, writable_paths, read_only_paths, expected_files, mounts_evidence)
            # The journal remains in launching state if observation fails.
            # Recovery must identify the exact unit before revoking its token.
            deadline = time.monotonic() + 10
            while True:
                try:
                    observed = self._observe(record)
                    break
                except SupervisorHold:
                    if child.poll() is not None or time.monotonic() >= deadline:
                        _hold()
                    time.sleep(0.05)
            record.update(state="running", invocation=observed["InvocationID"], group=observed["ControlGroup"])
            _save(path, record)
        # Do not deliver protocol requests until the exact invocation and
        # cgroup are durable. stdout and stderr belong to the service.
        try:
            while child.poll() is None:
                readable, _, _ = select.select([0], [], [], 0.1)
                if not readable:
                    continue
                data = os.read(0, 65536)
                if not data:
                    break
                child.stdin.write(data)
                child.stdin.flush()
        except (BrokenPipeError, OSError):
            pass
        finally:
            child.stdin.close()
        return child.wait()

    def _observe(self, record):
        observed = self.host.observe(record["unit"])
        expected_group = self.host.group_for(record["unit"])
        # systemd clears ControlGroup after a fast-exiting service. The
        # immutable transient invocation and fixed slice still identify it.
        if not observed.get("ControlGroup") and (
                (observed.get("ActiveState"), observed.get("SubState")) in
                (("active", "exited"), ("failed", "failed"))):
            observed["ControlGroup"] = expected_group
        if (observed.get("Id") != record["unit"] or observed.get("Description") != "Agentic delivery " + record["nonce"]
                or observed.get("Transient") != "yes" or observed.get("KillMode") != "control-group"
                or observed.get("Slice") != "app.slice" or observed.get("ExitType") != "cgroup"
                or not re.fullmatch(r"[0-9a-f]{32}", observed.get("InvocationID", ""))
                or observed.get("ControlGroup") != expected_group
                or (record.get("invocation") and record["invocation"] != observed["InvocationID"])
                or (record.get("group") and record["group"] != observed["ControlGroup"])):
            _hold()
        return observed

    def _stopped(self, record):
        observed = self.host.observe(record["unit"])
        if (observed.get("Id") != record["unit"] or
                (observed.get("ActiveState"), observed.get("SubState")) not in (("inactive", "dead"), ("failed", "failed"))):
            return False
        if observed.get("LoadState") != "not-found" and (
                observed.get("Description") != "Agentic delivery " + record["nonce"]
                or observed.get("Transient") != "yes"
                or observed.get("InvocationID") not in ("", record.get("invocation"))):
            _hold()
        return self.host.group_empty(record["group"])

    def settle(self, operation, scope, fence):
        with self._locked(operation, fence) as path:
            record = self._read(path, operation, scope, fence)
            if record["state"] == "settled":
                return {"operation": operation, "scope": scope, "fence": fence,
                        "shutdownConfirmed": True, "tokenRevocationConfirmed": True}
            if record["state"] == "issuing" or not record.get("token"):
                _hold()
            if record["state"] in ("launching", "running", "stopping"):
                if record["boot"] == _boot() and record.get("group") and self._stopped(record):
                    pass
                elif record["boot"] == _boot():
                    observed = self._observe(record)
                    record.update(state="stopping", invocation=observed["InvocationID"], group=observed["ControlGroup"])
                    _save(path, record)
                    self.host.stop(record["unit"])
                    if not self._stopped(record):
                        _hold()
                # A different kernel boot proves the old processes cannot survive.
                record["state"] = "stopped"
                _save(path, record)
            if record["state"] == "ready":
                record["state"] = "stopped"
                _save(path, record)
            if record["state"] != "stopped":
                _hold()
            # A lost DELETE response is not proof of revocation. Keep the token
            # and hold for operator reconciliation if the request fails.
            self.revoke(record["token"])
            record.update(state="settled", token=None)
            _save(path, record)
            return {"operation": operation, "scope": scope, "fence": fence,
                    "shutdownConfirmed": True, "tokenRevocationConfirmed": True}


if __name__ == "__main__":
    # The controller passes only a binding, never credentials, over stdin.
    # Errors deliberately exclude journal contents and subprocess diagnostics.
    import sys
    try:
        attached = len(sys.argv) == 2 and sys.argv[1] == "--attached"
        if len(sys.argv) != (2 if attached else 1):
            _hold()
        limit = 1048576 if attached else 8192
        with os.fdopen(3, "rb") if attached else contextlib.nullcontext(sys.stdin.buffer) as channel:
            raw = channel.read(limit + 1)
        if len(raw) > limit:
            _hold()
        request = json.loads(raw)
        action = request.get("action")
        base = {"action", "hostRoot", "executionRoot", "operation", "scope", "fence"}
        extra = {"prepare": set(), "record-token": {"token"}, "start": {"command", "seconds"},
                 "settle": set(), "launch-attached": {"command", "seconds", "cwd", "environment", "readOnlyPaths", "writablePaths", "codexHome", "expectedFiles", "mountsEvidence"}}
        if action not in extra or set(request) != base | extra[action]:
            _hold()
        if attached != (action == "launch-attached"):
            _hold()
        if action != "prepare" and not Path(request["hostRoot"]).is_dir():
            _hold()
        instance = HostOperationSupervisor(request["hostRoot"], request["executionRoot"])
        binding = (request["operation"], request["scope"], request["fence"])
        if action == "prepare":
            instance.prepare(*binding)
        elif action == "record-token":
            instance.record_token(*binding, request["token"])
        elif action == "start":
            instance.start(*binding, request["command"], request["seconds"])
        elif action == "launch-attached":
            sys.exit(instance.launch_attached(*binding, request["command"], request["seconds"],
                                              request["cwd"], request["environment"], request["readOnlyPaths"], request["writablePaths"], request["codexHome"], request["expectedFiles"], request["mountsEvidence"]))
        else:
            print(json.dumps(instance.settle(*binding), separators=(",", ":")))
    except Exception:
        print("Host recovery evidence is incomplete; preserve the operation.", file=sys.stderr)
        sys.exit(1)
