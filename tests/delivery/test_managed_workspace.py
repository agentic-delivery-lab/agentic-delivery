import importlib.util
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('managed_workspace', ROOT / 'scripts/managed-workspace.py')
managed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(managed)
GUARD_ROOT = os.environ.get('RELEASED_GRAPH_PRIMITIVES_ROOT', str(ROOT.parent / 'agentic-delivery-agent-customizations'))


class HostingAdapterTests(unittest.TestCase):
    def test_successful_json_with_cli_hint_is_accepted(self):
        response = subprocess.CompletedProcess(['gh'], 0, b'{"number": 9}', b'hint: advisory\n')
        with patch.object(managed.subprocess, 'run', return_value=response):
            self.assertEqual(managed.hosting('example/repo', '/pulls/9'), {'number': 9})

    def test_failed_or_invalid_hosting_response_is_rejected(self):
        for code, stdout in [(1, b'{"number": 9}'), (0, b'not JSON')]:
            with self.subTest(code=code), patch.object(managed.subprocess, 'run',
                    return_value=subprocess.CompletedProcess(['gh'], code, stdout, b'diagnostic\n')):
                with self.assertRaises((managed.Hold, ValueError)):
                    managed.hosting('example/repo', '/pulls/9')


@unittest.skipUnless(os.name == 'posix' and pathlib.Path('/proc').is_dir(), 'Linux workspace profile')
class ManagedWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='managed-workspace-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name) / 'repo'
        self.root.mkdir()
        self.git('init', '--initial-branch=main')
        (self.root / 'file.txt').write_text('base\n')
        self.git('add', '.')
        self.git('commit', '-m', 'base')
        self.git('remote', 'add', 'origin', 'https://github.com/example/repo.git')
        self.base = self.git('rev-parse', 'HEAD')
        self.git('update-ref', 'refs/remotes/origin/main', self.base)
        self.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
        self.guard = managed.load_guard(GUARD_ROOT)
        self.tip = self.base
        self.pr_tip = None
        self.run_status = 'completed'
        self.open_pulls = []
        self.host = lambda repository, suffix: (
            {'id': 42, 'full_name': 'example/repo', 'default_branch': 'main', 'fork': False} if suffix == '' else
            {'number': 7, 'state': 'open'} if suffix == '/issues/7' else
            {'object': {'sha': self.tip}} if suffix == '/git/ref/heads/main' else
            {'merged_at': '2026-01-01', 'base': {'ref': 'main', 'repo': {'id': 42}},
             'head': {'ref': 'fix/issue-7-work', 'sha': self.pr_tip, 'repo': {'id': 42}}}
             if suffix == '/pulls/9' else
            self.open_pulls if suffix.startswith('/pulls?') else
            {'total_count': 1, 'workflow_runs': [{'status': self.run_status}]}
             if suffix.startswith('/actions/runs?') else {})
        self.workspace = managed.ManagedWorkspace(self.root, 'example/repo', 42,
            'fix/issue-7-work', 'owner-7', self.guard, self.host)
        original = managed.git
        def local_git(root, *args, **kwargs):
            if args[0] == 'fetch' or args[0] == 'ls-remote':
                return b''
            return original(root, *args, **kwargs)
        self.network = patch.object(managed, 'git', side_effect=local_git)
        self.network.start()
        self.addCleanup(self.network.stop)

    def git(self, *args, cwd=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
        return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c',
            'user.email=fixture@example.invalid', '-C', str(cwd or self.root), *args],
            env=env, stderr=subprocess.DEVNULL, text=True).strip()

    def integrate(self):
        self.workspace.start()
        (self.workspace.target / 'file.txt').write_text('task\n')
        self.git('add', '.', cwd=self.workspace.target)
        self.git('commit', '-m', 'task', cwd=self.workspace.target)
        self.pr_tip = self.git('rev-parse', 'HEAD', cwd=self.workspace.target)
        self.git('merge', '--no-ff', 'fix/issue-7-work', '-m', 'merge')
        self.tip = self.git('rev-parse', 'HEAD')
        self.git('update-ref', 'refs/remotes/origin/main', self.tip)

    def test_read_only_clean_check_requires_exact_local_and_remote_state(self):
        inspector = managed.ManagedWorkspace(self.root, 'example/repo', 42, None, None, self.guard, self.host)
        original = managed.git
        remote = f'{self.base}\trefs/heads/main\n'.encode()
        def observed(root, *args, **kwargs):
            if args[0] == 'ls-remote':
                return remote
            return original(root, *args, **kwargs)
        before = self.git('show-ref')
        with patch.object(managed, 'git', side_effect=observed):
            self.assertEqual(inspector.check()['status'], 'clean')
            self.assertEqual(self.git('show-ref'), before)
            (self.root / 'file.txt').write_text('local edit\n')
            self.assertIn('primary-not-clean-or-synchronized', inspector.check()['reasons'])
            self.git('restore', 'file.txt')
            remote += f'{self.base}\trefs/heads/other\n'.encode()
            self.assertIn('additional-or-mismatched-remote-heads', inspector.check()['reasons'])
            remote = b''
            self.assertEqual(inspector.check()['status'], 'held')
            self.assertEqual(self.git('show-ref'), before)

    def test_clean_check_preserves_linked_work_and_local_refs(self):
        inspector = managed.ManagedWorkspace(self.root, 'example/repo', 42, None, None, self.guard, self.host)
        self.workspace.start()
        original = managed.git
        def observed(root, *args, **kwargs):
            if args[0] == 'ls-remote':
                return f'{self.base}\trefs/heads/main\n'.encode()
            return original(root, *args, **kwargs)
        with patch.object(managed, 'git', side_effect=observed):
            result = inspector.check()
        self.assertIn('linked-or-unknown-worktrees', result['reasons'])
        self.assertIn('additional-local-or-tracking-refs', result['reasons'])
        self.assertTrue(self.workspace.target.is_dir())

    def test_clean_check_rejects_dangling_symbolic_refs(self):
        inspector = managed.ManagedWorkspace(self.root, 'example/repo', 42, None, None, self.guard, self.host)
        self.git('symbolic-ref', 'refs/heads/abandoned', 'refs/heads/nonexistent')
        with self.assertRaises(managed.Hold):
            inspector.check()
        self.assertEqual(self.git('symbolic-ref', 'refs/heads/abandoned'), 'refs/heads/nonexistent')

    def test_start_run_and_finish_exact_merged_work(self):
        self.integrate()
        self.assertEqual(self.workspace.run(['git', 'status', '--porcelain']), 0)
        # The host may contain non-inspectable user services. Model a clear
        # process observation for this synthetic filesystem transaction.
        with patch.object(self.guard, 'consumer_probe', return_value={'clear': True, 'consumers': [], 'unknownProcesses': []}):
            self.assertEqual(self.workspace.finish(9)['status'], 'removed')
        self.assertFalse(self.workspace.target.exists())
        self.assertEqual(self.git('branch', '--list', 'fix/issue-7-work'), '')

    def test_dirty_and_active_work_are_preserved(self):
        self.integrate()
        (self.workspace.target / 'file.txt').write_text('uncommitted\n')
        with self.assertRaises(Exception):
            self.workspace.finish(9)
        self.assertEqual((self.workspace.target / 'file.txt').read_text(), 'uncommitted\n')
        self.git('restore', 'file.txt', cwd=self.workspace.target)
        self.run_status = 'in_progress'
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())

    def test_wrong_owner_and_changed_pr_never_remove(self):
        self.integrate()
        self.workspace.owner = 'other-owner'
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.workspace.owner = 'owner-7'
        self.pr_tip = self.base
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())

    def test_active_use_prevents_cleanup(self):
        self.integrate()
        with self.guard.WorkspaceLease(self.root, 'use', 'other-session'):
            with self.assertRaises(self.guard.WorkspaceHold):
                self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())

    def test_open_pull_or_symbolic_tracking_ref_preserves_work(self):
        self.integrate()
        self.open_pulls = [{'number': 10}]
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.open_pulls = []
        self.git('symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/main')
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())
        self.assertEqual(self.git('rev-parse', 'refs/heads/main'), self.tip)

    def test_unique_tracking_ref_and_branch_configuration_hold_cleanup(self):
        self.integrate()
        self.git('update-ref', 'refs/remotes/origin/fix/issue-7-work', self.base)
        self.git('config', 'branch.fix/issue-7-work.remote', 'origin')
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())
        self.git('config', '--remove-section', 'branch.fix/issue-7-work')
        tree = self.git('rev-parse', 'HEAD^{tree}')
        unique = self.git('commit-tree', tree, '-p', self.base, '-m', 'Unique retained commit')
        self.git('update-ref', 'refs/remotes/origin/fix/issue-7-work', unique)
        with self.assertRaises(managed.Hold):
            self.workspace.finish(9)
        self.assertTrue(self.workspace.target.exists())

    def test_unmerged_branch_is_not_deleted_if_it_changes_during_cleanup(self):
        self.integrate()
        tree = self.git('rev-parse', 'HEAD^{tree}')
        unique = self.git('commit-tree', tree, '-p', self.base, '-m', 'Unique retained commit')
        previous = managed.git
        def race(root, *args, **kwargs):
            if 'branch' in args and '-d' in args:
                self.git('update-ref', 'refs/heads/fix/issue-7-work', unique)
            return previous(root, *args, **kwargs)
        with patch.object(self.guard, 'consumer_probe', return_value={'clear': True}), patch.object(managed, 'git', side_effect=race):
            with self.assertRaises(managed.Hold):
                self.workspace.finish(9)
        self.assertEqual(self.git('rev-parse', 'refs/heads/fix/issue-7-work'), unique)

    def test_ignored_file_created_after_admission_is_preserved(self):
        (self.root / '.git/info/exclude').write_text('ignored.txt\n')
        self.integrate()
        admission = self.guard.local_cleanup_admission
        def changed(*args, **kwargs):
            result = admission(*args, **kwargs)
            (self.workspace.target / 'ignored.txt').write_text('owner data')
            return result
        with patch.object(self.guard, 'consumer_probe', return_value={'clear': True}), patch.object(self.guard, 'local_cleanup_admission', side_effect=changed):
            with self.assertRaises(managed.Hold):
                self.workspace.finish(9)
        self.assertEqual((self.workspace.target / 'ignored.txt').read_text(), 'owner data')

    def test_child_cannot_inherit_ambient_git_selectors(self):
        self.workspace.start()
        with patch.dict(os.environ, {'GIT_DIR': '/outside', 'GIT_WORK_TREE': '/outside', 'GIT_CONFIG_COUNT': '99'}):
            code = self.workspace.run(['python3', '-c',
                "import os; assert 'GIT_DIR' not in os.environ; assert 'GIT_WORK_TREE' not in os.environ; assert os.environ['GIT_CONFIG_COUNT']=='2'"])
        self.assertEqual(code, 0)

    def test_duplicate_issue_branch_holds_start(self):
        self.git('branch', 'feat/issue-7-other')
        with self.assertRaises(managed.Hold):
            self.workspace.start()
        self.assertFalse(self.workspace.target.exists())

    def test_dirty_start_and_unsafe_configuration_hold(self):
        (self.root / 'file.txt').write_text('dirty\n')
        with self.assertRaises(managed.Hold):
            self.workspace.start()
        self.git('restore', 'file.txt')
        self.git('config', 'filter.unsafe.clean', 'false')
        with self.assertRaises(managed.Hold):
            self.workspace.start()
        self.assertFalse(self.workspace.target.exists())


if __name__ == '__main__':
    unittest.main()
