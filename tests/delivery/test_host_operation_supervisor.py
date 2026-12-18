import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

MODULE = Path(__file__).resolve().parents[2] / "scripts/lib/host_operation_supervisor.py"
spec = importlib.util.spec_from_file_location("host_operation_supervisor", MODULE)
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)
sandbox_spec = importlib.util.spec_from_file_location("host_operation_sandbox", MODULE.with_name("host_operation_sandbox.py"))
sandbox = importlib.util.module_from_spec(sandbox_spec)
sandbox_spec.loader.exec_module(sandbox)


def evidence(path):
    return {"path": str(path), "sha256": "0" * 64}


def mount_evidence(path):
    info = os.stat(path)
    return {"roots": [str(path)], "entries": [{"path": str(path), "dev": str(info.st_dev), "ino": str(info.st_ino)}]}


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux file flags")
class SandboxRuntimeIdentityTest(unittest.TestCase):
    def test_exact_files_are_required_after_mounting(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / "runtime"
            path.write_bytes(b"approved")
            expected = {"path": str(path), "sha256": hashlib.sha256(b"approved").hexdigest()}
            sandbox.verify_files([expected])
            path.write_bytes(b"different mount")
            for files in ([expected], [expected, expected], [], [{**expected, "sha256": "invalid"}]):
                with self.assertRaises((ValueError, OSError)):
                    sandbox.verify_files(files)

    def test_symlink_cannot_replace_an_approved_file(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory).resolve() / "target"
            target.write_bytes(b"approved")
            link = target.with_name("link")
            link.symlink_to(target)
            with self.assertRaises((ValueError, OSError)):
                sandbox.verify_files([{"path": str(link), "sha256": hashlib.sha256(b"approved").hexdigest()}])

    def test_mount_identity_and_unexpected_nested_mounts_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            expected = mount_evidence(root)
            sandbox.verify_mounts(expected)
            expected["entries"][0]["ino"] = "0"
            with self.assertRaises(ValueError):
                sandbox.verify_mounts(expected)
            expected = mount_evidence(root)
            nested = root / "unexpected"
            with patch.object(sandbox.Path, "read_text", return_value=f"1 0 0:1 / {nested} ro - tmpfs tmpfs ro"):
                with self.assertRaises(ValueError):
                    sandbox.verify_mounts(expected)


class FakeHost:
    def __init__(self):
        self.units = {}
        self.stops = []
        self.empty = True
        self.fail_start = False

    def start(self, unit, description, command, seconds):
        self.units[unit] = {"Id": unit, "Description": description, "Transient": "yes",
                            "KillMode": "control-group", "InvocationID": "a" * 32,
                            "ControlGroup": self.group_for(unit), "Slice": "app.slice", "ExitType": "cgroup"}
        if self.fail_start:
            raise supervisor.SupervisorHold("lost start response")

    def observe(self, unit):
        return self.units.get(unit, {"Id": unit, "LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead"})

    def group_for(self, unit):
        return "/user.slice/app.slice/" + unit

    def stop(self, unit):
        self.stops.append(unit)
        if self.empty:
            self.units.pop(unit, None)

    def group_empty(self, group):
        return self.empty and not any(u["ControlGroup"] == group for u in self.units.values())


class HostOperationSupervisorTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path.home() if os.environ.get("ADL_TEST_SYSTEMD") == "1" else None)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.execution = self.root / "execution"
        self.execution.mkdir()
        (self.execution / "workspace").mkdir()
        self.codex_home = self.root / "codex-home"
        self.codex_home.mkdir(mode=0o700)
        self.host = FakeHost()
        self.revoked = []
        self.instance = supervisor.HostOperationSupervisor(self.root / "host", self.execution,
                                                            self.host, self.revoked.append)
        self.operation = str(uuid.uuid4())
        self.scope = "a" * 64
        self.fence = "123:1"
        self.token = "ghs_" + "a" * 36

    def ready(self):
        self.instance.prepare(self.operation, self.scope, self.fence)
        self.instance.record_token(self.operation, self.scope, self.fence, self.token)

    def start(self):
        self.instance.start(self.operation, self.scope, self.fence, ["/usr/bin/sleep", "60"], 60)

    def settle(self):
        return self.instance.settle(self.operation, self.scope, self.fence)

    def journal(self):
        return next((self.root / "host").glob("*.json"))

    def test_root_loss_and_exact_fence_recovery(self):
        self.ready()
        self.start()
        shutil.rmtree(self.execution)
        restarted = supervisor.HostOperationSupervisor(self.root / "host", self.execution,
                                                        self.host, self.revoked.append)
        with self.assertRaises((supervisor.SupervisorHold, FileNotFoundError)):
            restarted.settle(self.operation, self.scope, "123:2")
        proof = restarted.settle(self.operation, self.scope, self.fence)
        self.assertEqual(proof, {"operation": self.operation, "scope": self.scope, "fence": self.fence,
                                 "shutdownConfirmed": True, "tokenRevocationConfirmed": True})
        self.assertEqual(self.revoked, [self.token])
        self.assertNotIn(self.token, self.journal().read_text())
        self.assertEqual(restarted.settle(self.operation, self.scope, self.fence), proof)
        self.assertEqual(len(self.revoked), 1)

    def test_unknown_issuance_holds_account_and_never_guesses(self):
        self.instance.prepare(self.operation, self.scope, self.fence)
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()
        with self.assertRaises(supervisor.SupervisorHold):
            self.instance.prepare(str(uuid.uuid4()), self.scope, "124:1")
        self.assertEqual(self.revoked, [])

    def test_attached_launch_requires_recorded_token_and_exact_fence(self):
        self.instance.prepare(self.operation, self.scope, self.fence)
        with self.assertRaises(supervisor.SupervisorHold):
            self.instance.launch_attached(self.operation, self.scope, self.fence,
                                          ["/usr/bin/cat"], 60, str(self.execution), {"CODEX_HOME": str(self.codex_home)},
                                          ["/usr/bin/cat"], [str(self.execution / "workspace"), str(self.codex_home)], str(self.codex_home), [evidence("/usr/bin/cat")], {})
        self.instance.record_token(self.operation, self.scope, self.fence, self.token)
        with self.assertRaises(supervisor.SupervisorHold):
            self.instance.launch_attached(self.operation, "b" * 64, self.fence,
                                          ["/usr/bin/cat"], 60, str(self.execution), {"CODEX_HOME": str(self.codex_home)},
                                          ["/usr/bin/cat"], [str(self.execution / "workspace"), str(self.codex_home)], str(self.codex_home), [evidence("/usr/bin/cat")], {})
        self.assertEqual(json.loads(self.journal().read_text())["state"], "ready")

    def test_attached_launch_rejects_broad_or_aliased_mounts(self):
        self.ready()
        environment = {"CODEX_HOME": str(self.codex_home)}
        for writable in ([str(self.execution), str(self.codex_home)],
                         [str(self.execution / "workspace" / ".."), str(self.codex_home)],
                         [str(self.root), str(self.codex_home)]):
            with self.assertRaises(supervisor.SupervisorHold):
                self.instance.launch_attached(self.operation, self.scope, self.fence, ["/usr/bin/cat"], 60,
                                              str(self.execution), environment, ["/usr/bin/cat"], writable,
                                              str(self.codex_home), [evidence("/usr/bin/cat")], {})
        self.assertEqual(json.loads(self.journal().read_text())["state"], "ready")

    @unittest.skipUnless(os.environ.get("ADL_TEST_SYSTEMD") == "1", "requires a local systemd user manager")
    def test_attached_systemd_protocol_and_settlement(self):
        script = """
import hashlib, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('supervisor', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
host = module.HostOperationSupervisor(sys.argv[2], sys.argv[3], revoke=lambda token: None)
binding = (sys.argv[4], 'a' * 64, '123:1')
host.prepare(*binding)
host.record_token(*binding, 'ghs_' + 'a' * 36)
result = host.launch_attached(*binding, ['/usr/bin/cat'], 30, sys.argv[3], {'CODEX_HOME': sys.argv[5]},
                              ['/usr/bin/cat', str(module.__file__ and __import__('pathlib').Path(module.__file__).parent)],
                              [str(__import__('pathlib').Path(sys.argv[3]) / 'workspace'), sys.argv[5]], sys.argv[5],
                              [{'path': '/usr/bin/cat', 'sha256': hashlib.sha256(open('/usr/bin/cat', 'rb').read()).hexdigest()}],
                              {'roots': ['/usr/bin/cat'], 'entries': [{'path': '/usr/bin/cat', 'dev': str(os.stat('/usr/bin/cat').st_dev), 'ino': str(os.stat('/usr/bin/cat').st_ino)}]})
assert result == 0
assert host.settle(*binding)['tokenRevocationConfirmed']
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script, str(MODULE),
                                 str(self.root / "attached-host"), str(self.execution), self.operation, str(self.codex_home)],
                                input=b'{"id":1}\n', capture_output=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(result.stdout, b'{"id":1}\n')

    @unittest.skipUnless(os.environ.get("ADL_TEST_SYSTEMD") == "1", "requires a local systemd user manager")
    def test_attached_systemd_rejects_different_runtime(self):
        script = """
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location('supervisor', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
host = module.HostOperationSupervisor(sys.argv[2], sys.argv[3], revoke=lambda token: None)
binding = (sys.argv[4], 'a' * 64, '123:1')
host.prepare(*binding)
host.record_token(*binding, 'ghs_' + 'a' * 36)
try:
    result = host.launch_attached(*binding, ['/usr/bin/cat'], 30, sys.argv[3], {'CODEX_HOME': sys.argv[5]},
                                  ['/usr/bin/cat'], [sys.argv[3] + '/workspace', sys.argv[5]], sys.argv[5],
                                  [{'path': '/usr/bin/cat', 'sha256': '0' * 64}],
                                  {'roots': ['/usr/bin/cat'], 'entries': [{'path': '/usr/bin/cat', 'dev': str(os.stat('/usr/bin/cat').st_dev), 'ino': str(os.stat('/usr/bin/cat').st_ino)}]})
    assert result != 0
finally:
    assert host.settle(*binding)['tokenRevocationConfirmed']
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script, str(MODULE),
                                 str(self.root / "mismatch-host"), str(self.execution), self.operation,
                                 str(self.codex_home)], input=b"must not reach cat\n", capture_output=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(result.stdout, b"")
        self.assertIn(b"Host sandbox rejected: runtime", result.stderr)

    @unittest.skipUnless(os.environ.get("ADL_TEST_SYSTEMD") == "1" and os.environ.get("ADL_TEST_CODEX"),
                         "requires a local systemd user manager and Codex binary")
    def test_codex_inner_sandbox_without_model(self):
        codex = Path(os.environ["ADL_TEST_CODEX"]).resolve()
        workspace = self.execution / "workspace"
        secret = self.codex_home / "auth.json"
        secret.write_text("fixture-only")
        script = """
import hashlib, importlib.util, json, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('supervisor', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
host = module.HostOperationSupervisor(sys.argv[2], sys.argv[3], revoke=lambda token: None)
binding = (sys.argv[4], 'a' * 64, '123:1')
host.prepare(*binding)
host.record_token(*binding, 'ghs_' + 'a' * 36)
workspace = str(Path(sys.argv[3]) / 'workspace')
home = sys.argv[5]
codex = sys.argv[6]
permissions = ('permissions={"delivery-edit"={extends=":read-only",filesystem={":root"="deny",":minimal"="read",'
               + json.dumps(codex) + '="read",":workspace_roots"={"."="write",".git"="read",".codex"="read"}},'
               + 'network={enabled=true,domains={"registry.npmjs.org"="deny"},allow_local_binding=false,allow_upstream_proxy=false}}}')
try:
    result = host.launch_attached(*binding,
        [codex, 'sandbox', '-C', workspace, '-P', 'delivery-edit', '-c', permissions, '--',
         '/usr/bin/sh', '-c', 'test ! -r "$1" && printf sandbox-ok > probe', 'sh', sys.argv[7]],
        30, workspace, {'PATH': '/usr/bin:/bin', 'HOME': workspace, 'CODEX_HOME': home, 'LANG': 'C.UTF-8'},
        [str(Path(sys.argv[1]).parent), str(Path(codex).parents[1]), codex], [workspace, home], home,
        [{'path': codex, 'sha256': hashlib.sha256(Path(codex).read_bytes()).hexdigest()}],
        {'roots': [codex], 'entries': [{'path': codex, 'dev': str(os.stat(codex).st_dev), 'ino': str(os.stat(codex).st_ino)}]})
    assert result == 0, result
finally:
    assert host.settle(*binding)['tokenRevocationConfirmed']
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script, str(MODULE),
                                 str(self.root / "codex-host"), str(self.execution), self.operation,
                                 str(self.codex_home), str(codex), str(secret)],
                                input=b"", capture_output=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual((workspace / "probe").read_text(), "sandbox-ok")

    def test_lost_start_response_recovers_exact_unit(self):
        self.ready()
        self.host.fail_start = True
        with self.assertRaises(supervisor.SupervisorHold):
            self.start()
        self.assertEqual(json.loads(self.journal().read_text())["state"], "launching")
        self.assertTrue(self.settle()["shutdownConfirmed"])
        self.assertEqual(len(self.host.stops), 1)

    def test_fast_exit_before_first_observation(self):
        self.ready()
        original_start = self.host.start
        def fast_start(*args):
            original_start(*args)
            unit = self.host.units[args[0]]
            unit.update(ControlGroup="", ActiveState="active", SubState="exited")
        self.host.start = fast_start
        self.start()
        self.assertTrue(self.settle()["shutdownConfirmed"])

    def test_mismatched_unit_and_nonempty_group_hold_credentials(self):
        self.ready()
        self.start()
        unit = next(iter(self.host.units))
        original = self.host.units[unit]["InvocationID"]
        self.host.units[unit]["InvocationID"] = "b" * 32
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()
        self.host.units[unit]["InvocationID"] = original
        self.host.empty = False
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()
        self.assertEqual(self.revoked, [])
        self.host.empty = True
        self.assertTrue(self.settle()["tokenRevocationConfirmed"])

    def test_failed_unit_requires_exact_identity_and_empty_group(self):
        self.ready()
        self.start()
        unit = next(iter(self.host.units.values()))
        unit.update(ActiveState="failed", SubState="failed", LoadState="loaded")
        self.host.group_empty = lambda group: False
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()
        self.assertEqual(self.revoked, [])
        self.host.units[unit["Id"]] = unit
        self.host.group_empty = lambda group: True
        self.assertTrue(self.settle()["tokenRevocationConfirmed"])

    def test_lost_revocation_response_retains_secret_and_owner(self):
        self.ready()
        self.start()
        def fail(_token):
            raise supervisor.SupervisorHold("lost revocation response")
        self.instance.revoke = fail
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()
        record = json.loads(self.journal().read_text())
        self.assertEqual(record["state"], "stopped")
        self.assertEqual(record["token"], self.token)
        with self.assertRaises(supervisor.SupervisorHold):
            self.instance.prepare(str(uuid.uuid4()), self.scope, "124:1")

    def test_reboot_proves_process_exit_but_still_requires_revocation(self):
        self.ready()
        self.start()
        with patch.object(supervisor, "_boot", return_value=str(uuid.uuid4())):
            self.assertTrue(self.settle()["shutdownConfirmed"])
        self.assertEqual(self.host.stops, [])
        self.assertEqual(self.revoked, [self.token])

    def test_private_paths_and_permissions(self):
        with self.assertRaises(supervisor.SupervisorHold):
            supervisor.HostOperationSupervisor(self.execution / "host", self.execution)
        with self.assertRaises(supervisor.SupervisorHold):
            supervisor.HostOperationSupervisor(self.root, self.execution)
        public = self.root / "public"
        public.mkdir(mode=0o755)
        with self.assertRaises(supervisor.SupervisorHold):
            supervisor.HostOperationSupervisor(public, self.execution)
        self.ready()
        self.journal().chmod(0o644)
        with self.assertRaises(supervisor.SupervisorHold):
            self.settle()

    @unittest.skipUnless(os.environ.get("ADL_NATIVE_HOST_SUPERVISOR_TEST") == "1", "requires systemd user manager")
    def test_native_transient_unit(self):
        self.instance = supervisor.HostOperationSupervisor(self.root / "host", self.execution,
                                                            revoke=self.revoked.append)
        self.ready()
        try:
            self.start()
            self.assertTrue(self.settle()["shutdownConfirmed"])
            self.assertEqual(self.revoked, [self.token])
        finally:
            record = json.loads(self.journal().read_text())
            if record["state"] in ("launching", "running", "stopping"):
                try:
                    self.instance.settle(self.operation, self.scope, self.fence)
                except supervisor.SupervisorHold:
                    # The exact test-owned unit is the only one eligible for cleanup.
                    self.instance.host.stop(record["unit"])

    @unittest.skipUnless(os.environ.get("ADL_NATIVE_HOST_SUPERVISOR_TEST") == "1", "requires systemd user manager")
    def test_native_fast_exit(self):
        self.instance = supervisor.HostOperationSupervisor(self.root / "host", self.execution,
                                                            revoke=self.revoked.append)
        self.ready()
        try:
            self.instance.start(self.operation, self.scope, self.fence, ["/usr/bin/true"], 60)
            self.assertTrue(self.settle()["shutdownConfirmed"])
        finally:
            record = json.loads(self.journal().read_text())
            if record["state"] in ("launching", "running", "stopping"):
                self.instance.host.stop(record["unit"])


if __name__ == "__main__":
    unittest.main()
