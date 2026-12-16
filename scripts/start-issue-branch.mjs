import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { validateBranchName } from './validate-branch-name.mjs';
import { validateSourceIssue } from './validate-source-issue.mjs';

const execFileAsync = promisify(execFile);

export class BranchStartError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'BranchStartError';
    this.exitCode = exitCode;
  }
}

async function runGit(repositoryRoot, args, execFileImpl) {
  return execFileImpl('git', ['-C', repositoryRoot, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

export async function startIssueBranch({
  branchType,
  issueNumber,
  summary,
  repositoryRoot,
  env = process.env,
  execFileImpl = execFileAsync,
  sourceIssueValidator = validateSourceIssue,
  managed,
} = {}) {
  if (managed !== undefined && (typeof repositoryRoot !== 'string' || !path.isAbsolute(repositoryRoot))) {
    throw new BranchStartError('Managed branch start requires an absolute repository root.', 2);
  }
  const root = path.resolve(repositoryRoot);
  const branchName = `${branchType}/issue-${issueNumber}-${summary}`;

  if (managed !== undefined) {
    try { validateBranchName(branchName); }
    catch (error) { throw new BranchStartError(error.message, error.exitCode ?? 1); }
    if (!managed || typeof managed !== 'object'
      || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(managed.repository ?? '')
      || !/^[1-9][0-9]*$/.test(String(managed.repositoryId ?? ''))
      || !/^[A-Za-z0-9_-]{1,128}$/.test(managed.owner ?? '')
      || typeof managed.guardCheckout !== 'string' || !path.isAbsolute(managed.guardCheckout)) {
      throw new BranchStartError('Managed branch start requires an explicit repository identity, owner and guard checkout.', 2);
    }
    // The managed command owns issue verification, fresh hosting observations,
    // the lease and atomic worktree creation. Never fall back to an ordinary switch.
    const command = path.join(path.dirname(fileURLToPath(import.meta.url)), 'managed-workspace.py');
    let result;
    try {
      const { stdout } = await execFileImpl('python3', ['-I', command, '--root', root,
        '--repository', managed.repository, '--repository-id', String(managed.repositoryId),
        '--guard-checkout', managed.guardCheckout, '--branch', branchName, '--owner', managed.owner, 'start'],
      // Do not kill the lease-owning process while its Git child may be active.
      // The managed command bounds its own subprocess observations.
      { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, env });
      result = JSON.parse(stdout);
      const primary = await realpath(root);
      const expected = path.join(`${primary}.worktrees`, branchName.replaceAll('/', '-'));
      if (result.status !== 'started' || result.branch !== branchName || result.owner !== managed.owner
        || result.path !== expected || !/^[0-9a-f]{40}$/.test(result.base ?? '')) throw new Error();
    } catch {
      throw new BranchStartError('Managed branch start could not be confirmed; inspect the workspace before retrying.');
    }
    return result;
  }

  try {
    await runGit(root, ['rev-parse', '--git-dir'], execFileImpl);
  } catch {
    throw new BranchStartError('Branch start failed: repository root is not a Git repository.', 2);
  }

  let currentBranch;
  try {
    ({ stdout: currentBranch } = await runGit(root, ['branch', '--show-current'], execFileImpl));
  } catch {
    throw new BranchStartError('Branch start failed: unable to inspect the current branch.');
  }
  currentBranch = currentBranch.trim();
  if (currentBranch !== 'main') {
    throw new BranchStartError(
      `Branch start failed: start from the main branch, currently on ${currentBranch || 'detached HEAD'}.`,
    );
  }

  let status;
  try {
    ({ stdout: status } = await runGit(root, ['status', '--porcelain'], execFileImpl));
  } catch {
    throw new BranchStartError('Branch start failed: unable to inspect the working tree.');
  }
  if (status.trim()) throw new BranchStartError('Branch start failed: main has uncommitted changes.');

  try {
    await runGit(root, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'], execFileImpl);
    const [{ stdout: localHead }, { stdout: remoteHead }] = await Promise.all([
      runGit(root, ['rev-parse', 'HEAD'], execFileImpl),
      runGit(root, ['rev-parse', 'refs/remotes/origin/main'], execFileImpl),
    ]);
    if (localHead.trim() !== remoteHead.trim()) {
      throw new BranchStartError('Branch start failed: local main is not synchronized with origin/main.');
    }
  } catch (error) {
    if (error instanceof BranchStartError) throw error;
    // An absent origin/main is an existing supported boundary: local work may continue.
  }

  try {
    validateBranchName(branchName);
  } catch (error) {
    throw new BranchStartError(error.message, error.exitCode ?? 1);
  }

  try {
    await sourceIssueValidator(issueNumber, { env, execFileImpl });
  } catch (error) {
    throw new BranchStartError(error.message, error.exitCode ?? 1);
  }

  try {
    await runGit(root, ['switch', '-c', branchName], execFileImpl);
  } catch {
    throw new BranchStartError(`Branch start failed: could not create ${branchName}.`);
  }
  return branchName;
}

const isMainModule = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const managedArgs = args[0] === '--managed' && args.length === 9;
  if ((!managedArgs && args[0] === '--managed') || (args.length !== 3 && !managedArgs)) {
    process.stderr.write(`Usage: ${path.basename(process.argv[1])} <type> <issue-number> <summary>\n`
      + `   or: ${path.basename(process.argv[1])} --managed <root> <repository> <repository-id> <guard-checkout> <owner> <type> <issue-number> <summary>\n`);
    process.exitCode = 2;
  } else {
    try {
      const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
      const branchName = await startIssueBranch({
        branchType: args[managedArgs ? 6 : 0],
        issueNumber: args[managedArgs ? 7 : 1],
        summary: args[managedArgs ? 8 : 2],
        repositoryRoot: managedArgs ? args[1] : path.resolve(scriptDirectory, '..'),
        ...(managedArgs ? { managed: { repository: args[2], repositoryId: args[3], guardCheckout: args[4], owner: args[5] } } : {}),
      });
      process.stdout.write(managedArgs ? `${JSON.stringify(branchName)}\n` : `Created and switched to ${branchName}.\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = error.exitCode ?? 1;
    }
  }
}
