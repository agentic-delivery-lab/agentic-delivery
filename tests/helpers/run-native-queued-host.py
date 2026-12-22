#!/usr/bin/python3
"""Run the #105 queued recovery qualification in an isolated systemd service."""
import base64
import hashlib
import json
import os
from pathlib import Path
import pwd
import secrets
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import tarfile
import threading
import time

SYSTEM = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
MANIFEST_HELPERS = ("/usr/bin/python3", "/usr/bin/systemctl", "/usr/bin/systemd-run", "/usr/bin/env")
FIXTURE_PROGRAM = r'''#!/usr/bin/python3
import pathlib, sys
workspace = pathlib.Path(sys.argv[1])
for line in sys.stdin:
    command = line.strip()
    if command == "write":
        (workspace / "result.txt").write_text("implemented\n")
    elif command != "start":
        raise SystemExit(2)
    print(command, flush=True)
'''


def run(*arguments, capture=False, timeout=90, **kwargs):
    if capture:
        kwargs.setdefault("stdout", subprocess.PIPE)
    return subprocess.run(arguments, check=True, env=SYSTEM, timeout=timeout, **kwargs)


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()


def sign_document(private_key, payload, private):
    document = private / "payload"
    document.write_bytes(payload)
    signature = run("/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                    str(private_key), "-in", str(document), capture=True).stdout
    return encode({"payload": base64.b64encode(payload).decode(),
                   "signature": base64.b64encode(signature).decode()})


class Authority:
    """Sign only the two disposable fences in this run's private mount."""

    def __init__(self, base, user, controller, runtime, commit):
        self.base, self.user, self.controller, self.runtime = base, user, controller, runtime
        self.commit = commit
        self.private = base / "keys"
        self.public = base / "authority" / "runtime-authority"
        self.private.mkdir(mode=0o700)
        self.public.mkdir(mode=0o755, parents=True)
        for name in ("owner", "host"):
            key = self.private / (name + ".key")
            run("/usr/bin/openssl", "genpkey", "-algorithm", "ED25519", "-out", str(key))
            pub = self.public / (name + ".pub")
            run("/usr/bin/openssl", "pkey", "-in", str(key), "-pubout", "-out", str(pub))
            pub.chmod(0o444)
        self.listener = socket.socket(socket.AF_UNIX)
        self.listener.bind(str(base / "sign.sock"))
        os.chown(base / "sign.sock", user.pw_uid, user.pw_gid)
        (base / "sign.sock").chmod(0o600)
        self.listener.listen(1)
        self.listener.settimeout(1)
        self.stopped = threading.Event()
        self.requests = []
        self.failure = None

    def write(self, name, key, payload):
        content = sign_document(self.private / (key + ".key"), payload, self.private)
        temporary = self.public / (name + ".new")
        temporary.write_bytes(content)
        temporary.chmod(0o444)
        temporary.replace(self.public / name)

    def provision(self, request):
        scope, fence, manifest, mode = (request[key] for key in ("scope", "fence", "manifest", "mode"))
        current = len(self.requests)
        expected = [("1:1", "new"), ("2:1", "resume")]
        if current >= len(expected) or (fence["leaseToken"], mode) != expected[current]:
            raise ValueError("unexpected test fence")
        if scope["controllerCommit"] != self.commit or manifest["controllerCommit"] != self.commit:
            raise ValueError("different source commit")
        if scope["repositoryId"] != "101" or scope["issue"] != 7:
            raise ValueError("only the disposable repository is allowed")
        paths = {str(self.runtime / "codex"), str(self.runtime / "codex-code-mode-host"),
                 str(Path("/usr/bin/node").resolve()), *(str(Path(p).resolve()) for p in MANIFEST_HELPERS)}
        inputs = [manifest["codexExecutable"], manifest["nodeExecutable"], *manifest["runtimeFiles"]]
        if {item["path"] for item in inputs} != paths or len(inputs) != len(paths):
            raise ValueError("unexpected executable in the runtime manifest")
        for item in inputs:
            if hashlib.sha256(Path(item["path"]).read_bytes()).hexdigest() != item["sha256"]:
                raise ValueError("unexpected executable digest")
        if hashlib.sha256(encode(manifest)).hexdigest() != scope["runtimeSha256"]:
            raise ValueError("unexpected runtime digest")
        if current == 0:
            expiry = int(time.time() * 1000) + 540_000
            self.owner = encode({"schemaVersion": 1, "manifest": manifest,
                                 "immutableRoots": [str(self.controller), str(self.runtime),
                                                    *sorted(paths - {str(self.runtime / "codex"),
                                                                     str(self.runtime / "codex-code-mode-host")})],
                                 "closureComplete": True, "expiresAt": expiry})
            self.expiry = expiry
            self.write("runtime.json", "owner", self.owner)
        elif scope != self.requests[0]["scope"] or fence["replayKey"] != self.requests[0]["fence"]["replayKey"] or manifest != self.requests[0]["manifest"]:
            raise ValueError("continuation changed the admitted identity")
        data = self.base / "data"
        payload = encode({"schemaVersion": 1, "scope": scope, "fence": fence, "actor": "maintainer",
                          "runtimeSha256": scope["runtimeSha256"],
                          "ownerApprovalSha256": hashlib.sha256(self.owner).hexdigest(),
                          "mode": mode, "hostRoot": str(data / "journal"),
                          "executionRoot": str(data / "execution"), "codexHome": str(data / "codex-home"),
                          "isolationVerified": True, "immutableVerified": True, "expiresAt": self.expiry})
        self.write("operation.json", "host", payload)
        self.requests.append(request)

    def stop_units(self):
        for item in self.requests:
            scope, fence = item["scope"], item["fence"]
            operation, lease = scope["operationId"], fence["leaseToken"]
            if not re.fullmatch(r"[a-f0-9-]{36}", operation):
                raise ValueError("unexpected operation id")
            keys = ("operationId", "repositoryId", "issue", "controllerCommit",
                    "policySha256", "contextSha256", "runtimeSha256")
            fence_keys = ("replayKey", "leaseToken", "workflowRunId", "workflowRunAttempt")
            binding = hashlib.sha256(encode([scope[key] for key in keys]
                                            + [fence[key] for key in fence_keys])).hexdigest()
            digest = hashlib.sha256(f"{operation}:{binding}:{lease}".encode()).hexdigest()
            command = ["/usr/bin/runuser", "-u", self.user.pw_name, "--", "/usr/bin/env",
                       f"XDG_RUNTIME_DIR=/run/user/{self.user.pw_uid}",
                       "/usr/bin/systemctl", "--user", "stop", "adl-operation-" + digest + ".service"]
            result = subprocess.run(command, env=SYSTEM, timeout=15, capture_output=True, text=True)
            if result.returncode and "not loaded" not in result.stderr:
                raise RuntimeError("Could not stop the exact qualification unit: " + result.stderr.strip())

    def serve(self):
        while not self.stopped.is_set():
            try:
                connection, _ = self.listener.accept()
            except TimeoutError:
                continue
            with connection:
                try:
                    connection.settimeout(5)
                    _, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                    if uid != self.user.pw_uid:
                        raise ValueError("unknown signer client")
                    with connection.makefile("rb") as stream:
                        payload = stream.readline(32769)
                    if len(payload) > 32768:
                        raise ValueError("admission record too large")
                    self.provision(json.loads(payload))
                    connection.sendall(b"OK\n")
                except Exception as error:
                    self.failure = str(error)
                    connection.sendall(b"REJECTED\n")


def start_database(name, socket_directory, user):
    image = "docker.io/library/postgres:17"
    cached = subprocess.run(["/usr/bin/podman", "image", "exists", image],
                            env=SYSTEM, timeout=15, check=False)
    if cached.returncode != 0:
        run("/usr/bin/podman", "pull", image, timeout=180, stderr=sys.stderr, stdout=sys.stderr)
    image_id = run("/usr/bin/podman", "image", "inspect", "--format", "{{.Id}}", image,
                   capture=True).stdout.decode().strip()
    socket_directory.mkdir(mode=0o755)
    run("/usr/bin/podman", "run", "--detach", "--name", name, "--label", "purpose=adl105-qualification",
        "--network=none", "--volume", str(socket_directory) + ":/var/run/postgresql",
        "--env", "POSTGRES_USER=adl_fixture", "--env", "POSTGRES_DB=postgres",
        "--env", "POSTGRES_PASSWORD=" + secrets.token_hex(24),
        "--env", "POSTGRES_INITDB_ARGS=--auth-local=trust --auth-host=scram-sha-256",
        image_id, "-c", "listen_addresses=", stdout=sys.stderr)
    sql = ["/usr/bin/psql", "-XAt", "-h", str(socket_directory), "-U", "adl_fixture",
           "-d", "postgres", "-c", "select 1"]
    for _ in range(60):
        # The image briefly starts another server during initialization.
        process = subprocess.run(["/usr/bin/podman", "exec", name, "/usr/bin/cat", "/proc/1/comm"],
                                 env=SYSTEM, capture_output=True, timeout=5)
        if process.returncode == 0 and process.stdout.strip() == b"postgres":
            check = subprocess.run(sql, env={**SYSTEM, "PGCONNECT_TIMEOUT": "3"},
                                   user=user.pw_uid, group=user.pw_gid, extra_groups=[],
                                   capture_output=True, timeout=5)
            if check.returncode == 0 and check.stdout.strip() == b"1":
                return image_id
        time.sleep(0.5)
    raise RuntimeError("The controller user could not reach the disposable PostgreSQL Unix socket.")


def main():
    if os.geteuid() != 0 or len(sys.argv) != 2 or not os.environ.get("SUDO_UID", "").isdigit():
        raise SystemExit("Run from the iMac's normal Terminal using sudo and the pinned Git commit argument.")
    user = pwd.getpwuid(int(os.environ["SUDO_UID"]))
    user_runtime = Path(f"/run/user/{user.pw_uid}")
    manager_sockets = [user_runtime / "bus", user_runtime / "systemd" / "private"]
    if user.pw_uid == 0 or not all(endpoint.is_socket() for endpoint in manager_sockets):
        raise SystemExit("Run as the signed-in, unprivileged user with a live systemd user session.")
    source = Path(__file__).resolve().parents[2]
    git = ("/usr/bin/git", "-C", str(source))
    unprivileged = {"user": user.pw_uid, "group": user.pw_gid, "extra_groups": []}
    commit = run(*git, "rev-parse", "HEAD", capture=True, **unprivileged).stdout.decode().strip()
    if commit != sys.argv[1] or run(*git, "status", "--porcelain", "--untracked-files=no",
                                    capture=True, **unprivileged).stdout:
        raise SystemExit("The test requires the exact committed source without tracked changes.")
    if not (source / "node_modules" / ".pnpm").is_dir():
        raise SystemExit("Install the checkout's frozen dependencies as your regular user first.")
    if Path("/etc/agentic-delivery/runtime-authority").exists():
        raise SystemExit("This launcher refuses to run over existing system-wide runtime authority.")

    with tempfile.TemporaryDirectory(prefix="adl105-", dir="/var/lib") as temporary:
        base = Path(temporary)
        base.chmod(0o755)
        controller, runtime, data = (base / part for part in ("controller", "runtime", "data"))
        runtime.mkdir(mode=0o755)
        data.mkdir(mode=0o700)
        os.chown(data, user.pw_uid, user.pw_gid)
        for name in ("execution", "codex-home"):
            directory = data / name
            directory.mkdir(mode=0o700)
            os.chown(directory, user.pw_uid, user.pw_gid)
        for name in ("codex", "codex-code-mode-host"):
            executable = runtime / name
            executable.write_text(FIXTURE_PROGRAM)
            executable.chmod(0o555)
        # The launcher never runs project code as root. The source copy keeps
        # pnpm's relative symlinks and is mounted read-only in the controller.
        archive = base / "controller.tar"
        with archive.open("wb") as stream:
            run(*git, "archive", commit, stdout=stream, **unprivileged)
        controller.mkdir(mode=0o755)
        with tarfile.open(archive) as tar:
            tar.extractall(controller, filter="data")
        archive.unlink()
        shutil.copytree(source / "node_modules", controller / "node_modules", symlinks=True)
        (controller / ".git").mkdir(mode=0o755)
        (controller / ".git" / "HEAD").write_text(commit + "\n")
        (controller / ".git" / "objects").mkdir(mode=0o755)
        (controller / ".git" / "refs").mkdir(mode=0o755)
        run("/usr/bin/git", "-C", str(controller), "rev-parse", "HEAD", capture=True)
        authority = Authority(base, user, controller, runtime, commit)
        thread = threading.Thread(target=authority.serve, daemon=True)
        thread.start()
        unit = base.name + ".service"
        try:
            socket_directory = data / "postgres"
            image = start_database(base.name, socket_directory, user)
            command = ["/usr/bin/systemd-run", "--system", "--quiet", "--wait", "--pipe", "--collect",
                       "--unit=" + unit, "--uid=" + str(user.pw_uid), "--gid=" + str(user.pw_gid),
                       "--working-directory=" + str(controller),
                       "--property=NoNewPrivileges=yes", "--property=CapabilityBoundingSet=",
                       "--property=AmbientCapabilities=", "--property=ProtectSystem=strict",
                       "--property=PrivateTmp=yes", "--property=ProtectHome=tmpfs",
                       "--property=RuntimeMaxSec=480", "--property=KillMode=control-group",
                       "--property=IPAddressDeny=any",
                       "--property=ReadWritePaths=" + str(data),
                       "--property=BindReadOnlyPaths=" + str(base / "authority") + ":/etc/agentic-delivery",
                       # Launch and inspection use separate systemd endpoints.
                       # The supervised child masks /run/user in its own sandbox.
                       *["--property=BindReadOnlyPaths=" + str(endpoint) for endpoint in manager_sockets],
                       "--setenv=HOME=" + str(data), "--setenv=TMPDIR=" + str(data),
                       "--setenv=PATH=/usr/bin:/bin",
                       "--setenv=GIT_CONFIG_COUNT=1", "--setenv=GIT_CONFIG_KEY_0=safe.directory",
                       "--setenv=GIT_CONFIG_VALUE_0=" + str(controller),
                       "--setenv=XDG_RUNTIME_DIR=/run/user/" + str(user.pw_uid),
                       "--setenv=ADL_NATIVE_QUEUED_TEST=1", "--setenv=ADL_QUEUED_FIXTURE_HOOKS=1",
                       "--setenv=ADL_NATIVE_QUEUED_ROOT=" + str(base),
                       "--setenv=AGENTIC_CONTROLLER_OPERATION_TEST_SOCKET=" + str(socket_directory),
                       "--setenv=PGCONNECT_TIMEOUT=5",
                       "--", "/usr/bin/node", "--import=./tests/helpers/queued-qualification-hooks.mjs",
                       "--test", "--test-reporter=tap", "--test-name-pattern=queued controller recovery uses the PostgreSQL ledger and host journal",
                       "tests/delivery/codex-controller.test.mjs"]
            result = run(*command, capture=True, timeout=495)
            output = result.stdout.decode()
            print(output, end="")
            evidence = [line.split("ADL105_EVIDENCE ", 1)[1] for line in output.splitlines()
                        if line.startswith("# ADL105_EVIDENCE ")]
            if authority.failure or len(authority.requests) != 2 or len(evidence) != 1:
                raise RuntimeError("The complete signed run did not produce evidence.")
            result = json.loads(evidence[0])
            result["postgresImage"] = image
            result["host"] = socket.gethostname()
        finally:
            subprocess.run(["/usr/bin/systemctl", "stop", unit], env=SYSTEM, timeout=20, check=False)
            try:
                authority.stopped.set()
                thread.join(6)
                authority.listener.close()
                authority.stop_units()
            finally:
                subprocess.run(["/usr/bin/podman", "rm", "--force", "--ignore", "--volumes", base.name],
                               env=SYSTEM, timeout=45, check=True, stdout=sys.stderr)
    print("ADL105_COMPLETE " + json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        if error.stdout:
            print(error.stdout.decode(errors="replace"), file=sys.stderr)
        raise SystemExit("Qualification command failed with exit status " + str(error.returncode))
