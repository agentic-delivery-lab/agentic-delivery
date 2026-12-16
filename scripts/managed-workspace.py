#!/usr/bin/env python3
"""Managed local Git worktrees. Hosting and ownership must be observed afresh."""
import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import types
from urllib.parse import urlencode

GUARD_COMMIT = '4ead1fea75312cf96ee0e6bf4eb70df0530ad059'
GUARD_PATH = 'validators/workspace-lifecycle/workspace_guard.py'
GUARD_SHA256 = '53b67aa620bfde5166db61eb8e2876b171abe7071f6ad05c762b58b6587df06a'
BRANCH = re.compile(r'^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)/issue-([1-9][0-9]*)-[a-z0-9]+(?:-[a-z0-9]+)*$')
REPOSITORY = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')


class Hold(Exception):
    pass


def command(args, *, cwd=None, timeout=30, allow_empty=False, allow_stderr=False):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_TERMINAL_PROMPT='0', GIT_NO_REPLACE_OBJECTS='1', GIT_NO_LAZY_FETCH='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1', LC_ALL='C')
    try:
        result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Hold('A required observation could not be completed.') from error
    if result.returncode or (result.stderr and not allow_stderr) or len(result.stdout) > 8 * 1024 * 1024:
        raise Hold('A required observation or Git operation failed; preserve the workspace.')
    if not result.stdout and not allow_empty:
        raise Hold('A required observation returned no evidence.')
    return result.stdout


def git(root, *args, allow_empty=False, allow_stderr=False, network=False):
    credentials = ['-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential'] if network else []
    return command(['git', *credentials, '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false',
                    '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-C', str(root), *args], allow_empty=allow_empty, allow_stderr=allow_stderr)


def require_direct_ref(root, ref):
    records = git(root, 'for-each-ref', '--format=%(refname)%00%(symref)', ref, allow_empty=True)
    for record in records.splitlines():
        name, symbolic = record.split(b'\0', 1)
        if os.fsdecode(name) == ref and symbolic:
            raise Hold('A symbolic ref requires separate recovery.')


def load_guard(checkout):
    data = git(checkout, 'cat-file', 'blob', f'{GUARD_COMMIT}:{GUARD_PATH}')
    if hashlib.sha256(data).hexdigest() != GUARD_SHA256:
        raise Hold('The pinned workspace guard does not match its accepted digest.')
    module = types.ModuleType('accepted_workspace_guard')
    exec(compile(data, GUARD_PATH, 'exec'), module.__dict__)
    # The upstream guard strips GIT_* variables. Preserve its bounded read
    # behavior while isolating global and system Git configuration.
    def isolated_guard_command(argv, *, input_data=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0', LC_ALL='C',
                   GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
                   GIT_NO_REPLACE_OBJECTS='1', GIT_NO_LAZY_FETCH='1')
        try:
            result = subprocess.run(argv, env=env, input=input_data, capture_output=True, timeout=15)
            if result.returncode or result.stderr or len(result.stdout) > 8 * 1024 * 1024:
                raise module.WorkspaceHold('INSPECTION_UNAVAILABLE', 'Bounded guard inspection failed')
            return result.stdout
        except (OSError, subprocess.TimeoutExpired) as error:
            raise module.WorkspaceHold('INSPECTION_UNAVAILABLE', 'Guard inspection unavailable') from error
    module.command = isolated_guard_command
    return module


def hosting(repository, suffix):
    # gh may print advisory hints on stderr even for a successful REST read.
    # Keep exit status and JSON validation mandatory for this adapter only.
    return json.loads(command(['gh', 'api', f'repos/{repository}{suffix}'], allow_stderr=True))


class ManagedWorkspace:
    def __init__(self, root, repository, repository_id, branch, owner, guard, host=hosting, service_monitors=()):
        self.root = pathlib.Path(root).resolve(strict=True)
        self.repository, self.repository_id = repository, repository_id
        self.branch, self.owner, self.guard, self.host = branch, owner, guard, host
        self.service_monitors = service_monitors
        if not REPOSITORY.fullmatch(repository) or any(p in ('.', '..') for p in repository.split('/')) or not re.fullmatch(r'[1-9][0-9]*', str(repository_id)):
            raise Hold('Explicit native repository identity is required.')
        if branch is None and owner is None:
            self.issue = self.target = None
            return
        match = BRANCH.fullmatch(branch or '')
        if not match:
            raise Hold('An issue-linked branch is required.')
        if not isinstance(owner, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', owner):
            raise Hold('An explicit workspace owner is required.')
        self.issue = int(match.group(2))
        self.target = self.root.with_name(self.root.name + '.worktrees') / branch.replace('/', '-')

    def check(self):
        """Observe local and native state without fetching or changing refs."""
        self.identity()
        # for-each-ref omits dangling symbolic refs. Verify connectivity too,
        # without writing lost-found objects or consulting reflogs.
        if git(self.root, 'fsck', '--connectivity-only', '--no-reflogs', '--no-dangling',
               '--no-progress', allow_empty=True).strip():
            raise Hold('Local Git ref connectivity requires inspection.')
        before = self.guard.read_inventory(self.root)
        native = self.host(self.repository, '/git/ref/heads/main').get('object', {}).get('sha', '')
        if not re.fullmatch(r'[0-9a-f]{40}', native):
            raise Hold('The current native default is unavailable.')
        remote = git(self.root, 'ls-remote', '--heads', f'https://github.com/{self.repository}.git',
                     allow_empty=True, allow_stderr=True, network=True)
        heads = {}
        for line in remote.decode('ascii').splitlines():
            fields = line.split('\t')
            if len(fields) != 2 or not re.fullmatch(r'[0-9a-f]{40}', fields[0]) or not fields[1].startswith('refs/heads/') or fields[1] in heads:
                raise Hold('The remote branch inventory is incomplete.')
            heads[fields[1]] = fields[0]
        after = self.guard.read_inventory(self.root)
        if git(self.root, 'fsck', '--connectivity-only', '--no-reflogs', '--no-dangling',
               '--no-progress', allow_empty=True).strip():
            raise Hold('Local Git ref connectivity requires inspection.')
        if before != after or self.host(self.repository, '/git/ref/heads/main').get('object', {}).get('sha') != native:
            raise Hold('Workspace or native default changed during inspection.')
        reasons = []
        worktrees = after['worktrees']
        if len(worktrees) != 1 or pathlib.Path(worktrees[0]['path']).resolve() != self.root:
            reasons.append('linked-or-unknown-worktrees')
        primary = next((row for row in worktrees if pathlib.Path(row['path']).resolve() == self.root), None)
        if (not primary or primary['inspection'] != 'inspected' or primary['branch'] != 'refs/heads/main'
            or primary['head'] != native or primary['locked'] or primary['prunable']
            or any(primary[key] for key in ('changes', 'ignored', 'operations', 'unsafeIndex'))):
            reasons.append('primary-not-clean-or-synchronized')
        refs = {row['name']: row['tip'] for row in after['refs']}
        if refs.get('refs/heads/main') != native or refs.get('refs/remotes/origin/main') != native:
            reasons.append('default-or-tracking-tip-differs')
        permitted = {'refs/heads/main', 'refs/remotes/origin/main'}
        if 'refs/remotes/origin/HEAD' in refs:
            try:
                symbolic = git(self.root, 'symbolic-ref', 'refs/remotes/origin/HEAD').decode().strip()
            except Hold:
                symbolic = ''
            if symbolic == 'refs/remotes/origin/main' and refs['refs/remotes/origin/HEAD'] == native:
                permitted.add('refs/remotes/origin/HEAD')
        if any(name not in permitted and not name.startswith('refs/tags/') for name in refs):
            reasons.append('additional-local-or-tracking-refs')
        if after['stashes']:
            reasons.append('saved-stashes')
        if heads != {'refs/heads/main': native}:
            reasons.append('additional-or-mismatched-remote-heads')
        return {'status': 'held' if reasons else 'clean', 'defaultTip': native, 'reasons': reasons}

    def identity(self):
        if pathlib.Path(os.fsdecode(git(self.root, 'rev-parse', '--show-toplevel')).strip()).resolve() != self.root:
            raise Hold('The primary checkout does not match the selected root.')
        config = git(self.root, 'config', '--local', '--no-includes', '--null', '--list', allow_empty=True)
        seen = set()
        for entry in config.split(b'\0'):
            if not entry:
                continue
            key = entry.partition(b'\n')[0].decode('utf8', errors='strict').lower()
            if key in seen:
                raise Hold('Repeated local Git configuration requires separate admission.')
            seen.add(key)
            simple = {'core.repositoryformatversion', 'core.filemode', 'core.bare',
                      'core.logallrefupdates', 'core.ignorecase', 'core.precomposeunicode',
                      'core.symlinks', 'remote.origin.url', 'remote.origin.fetch', 'user.name', 'user.email'}
            if key not in simple and not re.fullmatch(r'branch\..+\.(remote|merge)', key):
                raise Hold('Local Git configuration requires separate admission.')
        if pathlib.Path(self.guard.read_inventory(self.root)['primary']).resolve() != self.root:
            raise Hold('The selected checkout is not the primary worktree.')
        origin = git(self.root, 'remote', 'get-url', 'origin').decode().strip().removesuffix('.git').lower()
        name = self.repository.lower()
        if origin not in (f'https://github.com/{name}', f'git@github.com:{name}', f'ssh://git@github.com/{name}'):
            raise Hold('The origin does not match the selected repository.')
        native = self.host(self.repository, '')
        if str(native.get('id')) != str(self.repository_id) or native.get('full_name', '').lower() != name or native.get('default_branch') != 'main' or native.get('fork') is not False:
            raise Hold('The native repository identity or default branch differs.')
        return native

    def default_tip(self):
        ref = self.host(self.repository, '/git/ref/heads/main')
        tip = ref.get('object', {}).get('sha', '')
        if not re.fullmatch(r'[0-9a-f]{40}', tip):
            raise Hold('The current native default tip is unavailable.')
        # Fetch objects without rewriting tracking refs or pruning unique history.
        require_direct_ref(self.root, 'refs/remotes/origin/main')
        previous = git(self.root, 'rev-parse', '--verify', 'refs/remotes/origin/main').decode().strip()
        git(self.root, 'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=',
            f'https://github.com/{self.repository}.git', 'refs/heads/main',
            allow_empty=True, allow_stderr=True, network=True)
        if self.host(self.repository, '/git/ref/heads/main').get('object', {}).get('sha') != tip:
            raise Hold('The native default changed during fetch.')
        if git(self.root, 'cat-file', '-t', tip).strip() != b'commit':
            raise Hold('The observed default is not an available commit.')
        git(self.root, 'merge-base', '--is-ancestor', previous, tip, allow_empty=True)
        git(self.root, 'update-ref', '--no-deref', 'refs/remotes/origin/main', tip, previous, allow_empty=True)
        return tip

    def target_row(self):
        inventory = self.guard.read_inventory(self.root)
        if any(row['inspection'] != 'inspected' for row in inventory['worktrees']):
            raise Hold('A registered worktree cannot be inspected.')
        rows = [row for row in inventory['worktrees'] if row['branch'] == f'refs/heads/{self.branch}']
        if len(rows) != 1 or pathlib.Path(rows[0]['path']).resolve() != self.target:
            raise Hold('The task branch is not in its canonical worktree.')
        row = rows[0]
        if row['locked'] != f'agentic-workspace-v1 owner={self.owner}':
            raise Hold('The worktree lock is not owned by this task.')
        return row

    def start(self):
        self.identity()
        with self.guard.WorkspaceLease(self.root, 'use', self.owner) as lease:
            inventory = self.guard.read_inventory(self.root)
            if pathlib.Path(inventory['primary']).resolve() != self.root:
                raise Hold('Start requires the primary checkout, not a linked worktree.')
            issue_branches = [r for r in inventory['refs'] if r['name'].startswith('refs/heads/')
                              and (match := BRANCH.fullmatch(r['name'][len('refs/heads/'):])) and int(match.group(2)) == self.issue]
            primary = next((r for r in inventory['worktrees'] if pathlib.Path(r['path']).resolve() == self.root), None)
            if (issue_branches or not primary or primary['inspection'] != 'inspected' or primary['branch'] != 'refs/heads/main'
                or primary['changes'] or primary['operations'] or primary['unsafeIndex']
                or any(r['inspection'] != 'inspected' for r in inventory['worktrees'])
                or any(r['branch'] == f'refs/heads/{self.branch}' for r in inventory['worktrees'])):
                raise Hold('A clean primary and inspectable worktrees are required.')
            issue = self.host(self.repository, f'/issues/{self.issue}')
            if issue.get('number') != self.issue or issue.get('state') != 'open' or 'pull_request' in issue:
                raise Hold('The source issue is not open.')
            tip = self.default_tip()
            if git(self.root, 'rev-parse', 'HEAD').decode().strip() != tip:
                raise Hold('The primary checkout is not synchronized with the current default.')
            if self.target.exists():
                raise Hold('The task path already exists; preserve it.')
            if self.target.parent.is_symlink() or self.target.parent.resolve() != self.target.parent:
                raise Hold('The worktree container must not redirect to another path.')
            self.target.parent.mkdir(mode=0o700, exist_ok=True)
            metadata = self.target.parent.stat()
            if metadata.st_uid != os.getuid() or metadata.st_mode & 0o022:
                raise Hold('The worktree container has unknown write ownership.')
            lease.assert_current()
            git(self.root, 'worktree', 'add', '--lock', '--reason', f'agentic-workspace-v1 owner={self.owner}',
                '-b', self.branch, str(self.target), tip, allow_empty=True, allow_stderr=True)
            self.target_row()
        return {'status': 'started', 'path': str(self.target), 'branch': self.branch, 'base': tip, 'owner': self.owner}

    def run(self, args):
        if not args:
            raise Hold('An explicit command is required.')
        self.identity()
        with self.guard.WorkspaceLease(self.root, 'use', self.owner) as lease:
            self.target_row()
            # The direct child retains the same open lease if this process exits.
            env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
            env.update(AGENTIC_WORKSPACE_LEASE_FD=str(lease.fd), GIT_CONFIG_GLOBAL='/dev/null',
                       GIT_CONFIG_NOSYSTEM='1', GIT_NO_REPLACE_OBJECTS='1', GIT_NO_LAZY_FETCH='1',
                       GIT_TERMINAL_PROMPT='0', GIT_CONFIG_COUNT='2',
                       GIT_CONFIG_KEY_0='core.hooksPath', GIT_CONFIG_VALUE_0='/dev/null',
                       GIT_CONFIG_KEY_1='core.fsmonitor', GIT_CONFIG_VALUE_1='false')
            result = subprocess.run(args, cwd=self.target, env=env, pass_fds=lease.child_fds(), check=False)
            lease.assert_current()
            return result.returncode

    def finish(self, pull_request):
        self.identity()
        if not str(pull_request).isdigit() or int(pull_request) < 1:
            raise Hold('An explicit merged pull request number is required.')
        with self.guard.WorkspaceLease(self.root, 'cleanup', self.owner) as lease:
            row = self.target_row()
            tip = row['head']
            pr = self.host(self.repository, f'/pulls/{pull_request}')
            if (not pr.get('merged_at') or pr.get('base', {}).get('ref') != 'main'
                or pr.get('head', {}).get('ref') != self.branch or pr.get('head', {}).get('sha') != tip
                or str((pr.get('head', {}).get('repo') or {}).get('id')) != str(self.repository_id)
                or str((pr.get('base', {}).get('repo') or {}).get('id')) != str(self.repository_id)):
                raise Hold('The exact task tip is not a merged pull request in this repository.')
            owner_name = self.repository.split('/')[0]
            query = urlencode({'state': 'open', 'head': f'{owner_name}:{self.branch}', 'per_page': 100})
            open_pulls = self.host(self.repository, f'/pulls?{query}')
            if not isinstance(open_pulls, list) or open_pulls:
                raise Hold('Open pull requests or incomplete hosting evidence block cleanup.')
            runs = self.host(self.repository, f'/actions/runs?head_sha={tip}&per_page=100')
            items = runs.get('workflow_runs')
            if not isinstance(items, list) or runs.get('total_count') != len(items) or any(r.get('status') != 'completed' for r in items):
                raise Hold('Workflow activity is active or cannot be fully observed.')
            remote = git(self.root, 'ls-remote', '--heads', f'https://github.com/{self.repository}.git',
                         f'refs/heads/{self.branch}', allow_empty=True, network=True)
            if remote.strip():
                raise Hold('The remote branch still exists; retain it for guarded hosting cleanup.')
            default = self.default_tip()
            tracking_ref = f'refs/remotes/origin/{self.branch}'
            refs = self.guard.read_inventory(self.root)['refs']
            tracking = next((r['tip'] for r in refs if r['name'] == tracking_ref), None)
            require_direct_ref(self.root, tracking_ref)
            require_direct_ref(self.root, f'refs/heads/{self.branch}')
            config = git(self.root, 'config', '--local', '--no-includes', '--null', '--list', allow_empty=True)
            branch_prefix = f'branch.{self.branch}.'.encode()
            if any(entry.partition(b'\n')[0].lower().startswith(branch_prefix) for entry in config.split(b'\0')):
                raise Hold('Task branch configuration requires separate recovery.')
            if tracking:
                # A stale tracking ref can still be the only retained copy of work.
                git(self.root, 'merge-base', '--is-ancestor', tracking, default, allow_empty=True)
            self.guard.local_cleanup_admission(lease, branch=self.branch, expected_tip=tip,
                expected_default_tip=default, worktree=self.target, service_monitors=self.service_monitors)
            lease.assert_current()
            current = self.target_row()
            if current['head'] != tip or any(current[key] for key in ('changes', 'ignored', 'operations', 'unsafeIndex')):
                raise Hold('The worktree changed after cleanup admission.')
            git(self.root, 'worktree', 'unlock', str(self.target), allow_empty=True)
            try:
                git(self.root, 'worktree', 'remove', str(self.target), allow_empty=True, allow_stderr=True)
            except BaseException:
                # Restore our lock if removal failed and the worktree remains registered.
                if self.target.exists():
                    git(self.root, 'worktree', 'lock', '--reason', f'agentic-workspace-v1 owner={self.owner}', str(self.target), allow_empty=True, allow_stderr=True)
                raise
            inventory = self.guard.read_inventory(self.root)
            if any(r['branch'] == f'refs/heads/{self.branch}' for r in inventory['worktrees']):
                raise Hold('The branch is still attached to a worktree.')
            require_direct_ref(self.root, f'refs/heads/{self.branch}')
            if git(self.root, 'rev-parse', '--verify', f'refs/heads/{self.branch}').decode().strip() != tip:
                raise Hold('The task branch changed during cleanup.')
            # Git checks for newly attached worktrees and merged ancestry.
            git(self.root, '-c', f'branch.{self.branch}.remote=origin', '-c',
                f'branch.{self.branch}.merge=refs/heads/main', 'branch', '-d', self.branch,
                allow_empty=True, allow_stderr=True)
            if tracking:
                git(self.root, 'update-ref', '--no-deref', '-d', tracking_ref, tracking, allow_empty=True)
            remaining = self.guard.read_inventory(self.root)['refs']
            if self.target.exists() or any(r['name'] in (f'refs/heads/{self.branch}', tracking_ref) for r in remaining):
                raise Hold('Cleanup readback did not confirm removal.')
            return {'status': 'removed', 'branch': self.branch, 'tip': tip, 'defaultTip': default}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('root', 'repository', 'repository-id', 'guard-checkout'):
        parser.add_argument('--' + name, required=True)
    for name in ('branch', 'owner'):
        parser.add_argument('--' + name)
    parser.add_argument('--service-monitors', help='Explicitly admitted host service identities in a private JSON file')
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('check', help='Read-only local and remote clean-state verification')
    sub.add_parser('start')
    run = sub.add_parser('run')
    run.add_argument('command', nargs=argparse.REMAINDER)
    finish = sub.add_parser('finish')
    finish.add_argument('--pull-request', required=True, type=int)
    args = parser.parse_args()
    try:
        if args.action == 'check' and (args.branch is not None or args.owner is not None):
            raise Hold('A clean-state check does not select a task branch or owner.')
        if args.action != 'check' and (not args.branch or not args.owner):
            raise Hold('Task operations require an explicit branch and owner.')
        monitors = []
        if args.service_monitors:
            filename = pathlib.Path(args.service_monitors)
            info = filename.lstat()
            if not filename.is_absolute() or filename.is_symlink() or not filename.is_file() or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise Hold('Service monitor evidence must be an owner-private regular file.')
            monitors = json.loads(filename.read_text())
            if not isinstance(monitors, list):
                raise Hold('Service monitor evidence must be a list.')
        workspace = ManagedWorkspace(args.root, args.repository, args.repository_id, args.branch, args.owner,
                                     load_guard(args.guard_checkout), service_monitors=monitors)
        if args.action == 'check':
            result = workspace.check()
            print(json.dumps(result))
            return 0 if result['status'] == 'clean' else 1
        if args.action == 'run':
            return workspace.run(args.command[1:] if args.command[:1] == ['--'] else args.command)
        result = workspace.start() if args.action == 'start' else workspace.finish(args.pull_request)
        print(json.dumps(result))
        return 0
    except Exception as error:
        print(json.dumps({'status': 'held', 'reason': str(error)}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
