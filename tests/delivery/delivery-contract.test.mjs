import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { parseRepositoryYaml } from '../../scripts/lib/yaml.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');

async function text(relativePath) {
  return (await readFile(path.join(repositoryRoot, relativePath), 'utf8')).replace(/\r\n/g, '\n');
}

test('delivery tooling uses pnpm and portable ESM entry points', async () => {
  for (const relativePath of [
    'CHANGELOG.md', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version',
    'commitlint.config.mjs', 'scripts/start-issue-branch.mjs', 'scripts/validate-branch-name.mjs',
    'scripts/validate-commit-range.mjs', 'scripts/validate-gitmoji.mjs', 'scripts/validate-source-issue.mjs',
    'scripts/validate-changelog.mjs', 'scripts/validate-main-history.mjs', 'scripts/validate-config-files.mjs',
    'scripts/validate-pull-request-body.mjs',
    'scripts/authorize-issue-event.mjs',
    'scripts/lib/toolchain.mjs', 'scripts/lib/yaml.mjs', '.agents/skills/delivery-workflow/SKILL.md',
    '.agents/skills/delivery-workflow/agents/openai.yaml',
    '.github/workflows/delivery-quality.yml', '.github/workflows/issue-intake.yml',
    '.github/workflows/pull-request-body.yml', '.github/rulesets/require-pull-request-body.json',
    '.github/workflows/codex-delivery.yml', '.github/workflows/agent-invocation.yml', 'config/agent-actors.json', 'config/participants.yml', 'config/issue-metadata.yml', 'config/orchestration-policy.yml',
    '.github/workflows/agent-observation.yml',
    'api/github/webhook.mjs', 'scripts/issue-intake.mjs', 'scripts/lib/agent-invocation.mjs', 'scripts/prepare-agent-invocation.mjs', 'scripts/lib/issue-routing.mjs', 'scripts/lib/issue-metadata.mjs',
    'scripts/lib/orchestration-policy.mjs', 'scripts/lib/primitive-selection.mjs', 'scripts/validate-automation-templates.mjs', 'automations/AGENTS.md', 'automations/templates/manifest.json', 'automations/templates/manifest.v1.schema.json', 'automations/templates/review-delivery-queue.automation.md', 'automations/templates/prepare-validation-evidence.automation.md', 'tests/helpers/organization-issue-forms.mjs',
    'config/github-app-contract.json', 'config/event-catalog.yml', 'config/primitive-selection.yml', 'schemas/event-catalog.v1.schema.json', 'schemas/github-app-contract.v1.schema.json', 'schemas/github-app-contract.v2.schema.json', 'schemas/primitive-selection.v1.schema.json', 'schemas/github-inventory.v1.schema.json', 'scripts/lib/event-catalog.mjs', 'scripts/lib/resolve-delivery-participant.mjs', 'scripts/validate-github-app-contract.mjs',
    '.github/workflows/agentic-delivery-quality.yml',
    '.github/workflows/agentic-delivery-architecture-review.yml',
    'docs/delivery/operations/onboarding.md',
    'docs/delivery/operations/upgrades.md',
    'docs/delivery/operations/rollback.md',
    'docs/delivery/operations/credential-rotation.md',
    'docs/delivery/operations/incident-recovery.md',
    'README.md',
  ]) await access(path.join(repositoryRoot, relativePath));

  const packageJson = JSON.parse(await text('package.json'));
  assert.equal(packageJson.packageManager, 'pnpm@12.10.0');
  assert.equal(packageJson.scripts['branch:start'], 'node scripts/start-issue-branch.mjs');
  assert.equal(packageJson.scripts['lint:branch'], 'node scripts/validate-branch-name.mjs');
  assert.equal(packageJson.scripts['lint:commits'], 'node scripts/validate-commit-range.mjs');
  assert.equal(packageJson.scripts['github-app:check'], 'node scripts/validate-github-app-contract.mjs');
  assert.equal(packageJson.scripts['public-governance:check'], 'node scripts/validate-public-governance.mjs');
  assert.match(packageJson.scripts.test, /^node --test/);
  for (const dependency of ['@commitlint/cli', '@commitlint/config-conventional', 'gitmojis', 'yaml']) {
    assert.ok(packageJson.devDependencies[dependency]);
  }

  const workflow = await text('.github/workflows/delivery-quality.yml');
  for (const phrase of [
    'pull_request:', 'push:', 'branches: [main]', 'fetch-depth: 0', 'issues: read',
    'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
    'pnpm/setup@84cb39b217b10273981911c288cd62326dc7c6d2', 'runtime: node@24', 'cache: true', 'install: false',
    'node scripts/validate-toolchain.mjs', 'pnpm install --frozen-lockfile --ignore-scripts',
    'node scripts/validate-pull-request-branch.mjs', 'node scripts/validate-pull-request-title.mjs',
    'node scripts/validate-commit-range.mjs', 'node scripts/validate-main-history.mjs', 'pnpm test',
    'node scripts/validate-changelog.mjs', 'node scripts/validate-config-files.mjs', 'pnpm audit --audit-level=high',
    'ubuntu-latest', 'macos-latest', 'windows-latest',
  ]) assert.ok(workflow.includes(phrase), `missing delivery workflow contract: ${phrase}`);
  for (const obsolete of ['npm ci', 'run: npm audit', 'npx commitlint', 'ruby -e', 'validate-changelog.rb', 'validate-source-issue.sh']) {
    assert.ok(!workflow.includes(obsolete), `obsolete workflow reference: ${obsolete}`);
  }
  const intake = await text('.github/workflows/issue-intake.yml');
  assert.ok(intake.includes('node scripts/issue-intake.mjs'));
  assert.ok(intake.includes('ISSUE_FIELD_BINDINGS_JSON'));
  assert.ok(intake.includes('CODEX_DELIVERY_STATE_DIR'));
  assert.ok(intake.includes('lifecycle_stage'));
  assert.ok(intake.includes('readiness'));
  const delivery = await text('.github/workflows/codex-delivery.yml');
  assert.ok(delivery.includes('workflow_call:'));
  assert.ok(delivery.includes('ref: ${{ needs.resolve.outputs.controller_commit }}'));
  assert.ok(delivery.includes('required: true'));
  assert.ok(intake.includes('controller_commit: ${{ steps.invocation.outputs.controller_commit || steps.participant.outputs.controller_commit }}'));
  assert.ok(!intake.includes('inputs.controller_commit'));
  assert.equal((intake.match(/ref: main/g) ?? []).length, 0);
  assert.ok(intake.includes('ref: ${{ steps.invocation.outputs.controller_commit || steps.participant.outputs.controller_commit }}'));
  assert.ok(intake.includes('Validate the selected controller commit'));
  const release = JSON.parse(await text('config/controller-release.json'));
  assert.equal(release.version, '0.2.0-draft.68');
  assert.equal(release.commit, 'f3b3bf1ab60f62ebafa44c38c7ce56e908900227');
  assert.match(release.bootstrapCommit, /^[0-9a-f]{40}$/);
  assert.ok(intake.includes(`ref: ${release.bootstrapCommit}`));
  assert.ok(!delivery.includes('types: [opened]'));
  const consumerContract = parseRepositoryYaml(await text('.github/workflows/agentic-delivery-quality.yml'), 'consumer contract workflow');
  assert.ok(consumerContract.on.workflow_call);
  assert.equal(consumerContract.on.workflow_call.inputs.controller_commit.required, true);
  assert.equal(consumerContract.jobs['control-plane-contract'].permissions, undefined);
  const consumerContractText = await text('.github/workflows/agentic-delivery-quality.yml');
  assert.ok(consumerContractText.includes('repository: agentic-delivery-lab/agentic-delivery'));
  assert.ok(consumerContractText.includes('validate-github-app-contract.mjs'));
  assert.ok(consumerContractText.includes('[[ "$CONTROLLER_COMMIT" =~'));
  assert.ok(!consumerContractText.includes('secrets: inherit'));
  const architectureReview = await text('.github/workflows/agentic-delivery-architecture-review.yml');
  assert.ok(architectureReview.includes('workflow_call:'));
  assert.ok(architectureReview.includes('architecture_commit:'));
  assert.ok(architectureReview.includes('affected_identifiers:'));
  assert.ok(architectureReview.includes('architecture-content-digest.mjs'));
  assert.ok(architectureReview.includes('ARCHITECTURE_DIGEST'));
  assert.ok(architectureReview.includes('agentic-delivery-lab/agentic-delivery-architecture'));
  assert.ok(architectureReview.includes('validate-architecture-release.mjs'));
  assert.ok(architectureReview.includes('validate-conformance-request.mjs'));
  assert.ok(architectureReview.includes('run: pnpm architecture:check\n        working-directory: architecture'));
  assert.ok(!architectureReview.includes('secrets: inherit'));
  const architectureWorkflow = parseRepositoryYaml(architectureReview, 'architecture review workflow');
  const architectureJob = architectureWorkflow.jobs['architecture-contract'];
  assert.equal(architectureJob.env.pnpm_config_pm_on_fail, 'ignore');
  const verifyArchitectureManager = architectureJob.steps.find(step => step.name === 'Verify the pinned Architecture package manager');
  assert.equal(verifyArchitectureManager['working-directory'], 'architecture');
  assert.match(verifyArchitectureManager.run, /test "\$\(pnpm --version\)" = "\$expected"/);
  const invocation = parseRepositoryYaml(await text('.github/workflows/agent-invocation.yml'), 'agent invocation workflow');
  assert.deepEqual(invocation.on.repository_dispatch.types, ['agent_invocation']);
  assert.equal(invocation.jobs.intake.uses, './.github/workflows/issue-intake.yml');
  assert.equal(invocation.jobs.intake.with.agent_invocation, true);
  const intakeText = await text('.github/workflows/issue-intake.yml');
  assert.ok(intakeText.includes('Normalize the wrapped event for the pinned controller reader'));
  assert.ok(intakeText.includes('steps.normalized-event.outputs.event_path || github.event_path'));
  const observation = parseRepositoryYaml(await text('.github/workflows/agent-observation.yml'), 'agent observation workflow');
  assert.deepEqual(observation.on.repository_dispatch.types, ['agent_observation']);
  assert.equal(observation.jobs.validate.permissions, undefined);
  const observationText = await text('.github/workflows/agent-observation.yml');
  const observationSteps = observation.jobs.validate.steps;
  const observationStepIndex = (name) => observationSteps.findIndex((step) => step.name === name);
  const boundaryCheckout = observationSteps.find((step) => step.name === 'Check out the workflow revision for dispatch normalization');
  const setupNode = observationSteps.find((step) => step.name === 'Set up pnpm and Node.js');
  const normalizeObservation = observationSteps.find((step) => step.name === 'Normalize the wrapped event for the pinned controller reader');
  const trustedValidation = observationSteps.find((step) => step.name === 'Verify the signed event and registry pin before pinned checkout');
  const pinValidation = observationSteps.find((step) => step.name === 'Validate the trusted controller pin');
  const pinnedCheckout = observationSteps.find((step) => step.name === 'Check out the validated pinned observation reader');
  const pinnedValidation = observationSteps.find((step) => step.name === 'Recheck with the immutable pinned observation validator');
  assert.equal(boundaryCheckout.with.ref, '${{ github.sha }}');
  assert.equal(setupNode.uses, 'pnpm/setup@84cb39b217b10273981911c288cd62326dc7c6d2');
  assert.match(setupNode.uses, /^pnpm\/setup@[0-9a-f]{40}$/);
  assert.equal(setupNode.with['package-json-file'], 'dispatch-boundary/package.json');
  assert.equal(normalizeObservation.id, 'normalized-event');
  assert.equal(trustedValidation.env.CONTROLLER_EVENT_PATH, '${{ steps.normalized-event.outputs.event_path }}');
  assert.equal(trustedValidation.env.CODEX_DELIVERY_DISPATCH_SECRET, '${{ secrets.CODEX_DELIVERY_DISPATCH_SECRET }}');
  assert.match(trustedValidation.run, /node dispatch-boundary\/scripts\/validate-observation-event\.mjs dispatch-boundary/);
  assert.equal(pinValidation.env.CONTROLLER_COMMIT, '${{ steps.trusted-validation.outputs.controller_commit }}');
  assert.equal(pinnedCheckout.with.ref, '${{ steps.trusted-validation.outputs.controller_commit }}');
  assert.equal(pinnedValidation.env.CONTROLLER_EVENT_PATH, '${{ steps.normalized-event.outputs.event_path }}');
  assert.ok(observationStepIndex(boundaryCheckout.name) < observationStepIndex(normalizeObservation.name));
  assert.ok(observationStepIndex(normalizeObservation.name) < observationStepIndex(trustedValidation.name));
  assert.ok(observationStepIndex(trustedValidation.name) < observationStepIndex(pinValidation.name));
  assert.ok(observationStepIndex(pinValidation.name) < observationStepIndex(pinnedCheckout.name));
  assert.ok(observationStepIndex(pinnedCheckout.name) < observationStepIndex(pinnedValidation.name));
  assert.doesNotMatch(observationText, /github\.event\.client_payload.*controller\.commit/);
  assert.ok(observationText.includes('run: pnpm install --frozen-lockfile --ignore-scripts\n        working-directory: dispatch-boundary'));
  assert.ok(observationText.includes('pnpm --dir controller install --frozen-lockfile --ignore-scripts'));
  assert.ok(observationText.includes('path: controller'));
  assert.ok(observationText.includes('node controller/scripts/validate-observation-event.mjs dispatch-boundary'));
  assert.ok(!observationText.includes('ref: main'));
  assert.ok(!observationText.includes('CODEX_DELIVERY_APP_PRIVATE_KEY'));
  assert.ok(!observationText.includes('AGENTIC_DELIVERY_WEBHOOK_SECRET'));
  assert.ok(observationText.includes('CODEX_DELIVERY_DISPATCH_SECRET: ${{ secrets.CODEX_DELIVERY_DISPATCH_SECRET }}'));

  const docs = await text('docs/delivery/README.md');
  assert.ok(docs.includes('pnpm branch:start'));
  assert.ok(docs.includes('pnpm lint:branch'));
  assert.ok(docs.includes('npx get-pnpm 12.10.0'));
  assert.ok(docs.includes('curl -fsSL https://get.pnpm.io/install.sh'));
  assert.ok(docs.includes('Invoke-WebRequest https://get.pnpm.io/install.ps1'));
});

test('repository uses the organization pull request template and required-check contract', async () => {
  for (const relativePath of [
    '.github/pull_request_template.md',
    'pull_request_template.md',
    'docs/pull_request_template.md',
    '.github/PULL_REQUEST_TEMPLATE',
    'PULL_REQUEST_TEMPLATE',
    'docs/PULL_REQUEST_TEMPLATE',
  ]) {
    await assert.rejects(
      access(path.join(repositoryRoot, relativePath)),
      (error) => error?.code === 'ENOENT',
    );
  }

  for (const relativePath of ['docs/delivery/README.md', 'docs/delivery/organization-metadata.md']) {
    const document = await text(relativePath);
    assert.ok(document.includes('agentic-delivery-lab/.github/blob/main/.github/pull_request_template.md'));
    assert.ok(document.includes('no local pull request template override'));
    assert.ok(document.includes('Validate pull request body'));
  }

  const ruleset = JSON.parse(await text('.github/rulesets/require-pull-request-body.json'));
  assert.equal(ruleset.enforcement, 'active');
  assert.deepEqual(ruleset.bypass_actors, []);
  assert.deepEqual(ruleset.conditions.ref_name.include, ['~DEFAULT_BRANCH']);
  const requiredChecks = ruleset.rules.find((rule) => rule.type === 'required_status_checks');
  assert.ok(requiredChecks);
  assert.deepEqual(requiredChecks.parameters.required_status_checks, [
    { context: 'Validate pull request body' },
  ]);

  const actors = JSON.parse(await text('config/agent-actors.json'));
  assert.equal(actors.mention, '@agentic-delivery-lab-invoker-7f3a');
  assert.deepEqual(actors.human_permissions, ['write', 'maintain', 'admin']);
  assert.deepEqual(actors.events.issue_comment, ['created', 'edited']);
});

test('consumer delivery instructions use pnpm and reference Authority ADR-0007', async () => {
  const agents = await text('AGENTS.md');
  const skill = await text('.agents/skills/delivery-workflow/SKILL.md');
  const adr = await text('docs/decisions/0007-use-issue-linked-conventional-branch-names.md');
  for (const source of [agents, skill]) {
    assert.ok(source.includes('pnpm'));
    assert.ok(!source.includes('npm run branch:start'));
  }
  assert.match(adr, /canonical-source:/);
  assert.match(adr, /0423533176ad6239fe5d828736605b5a6360293c/);
  assert.match(adr, /Authority reference/);
  assert.doesNotMatch(adr, /## Decision Outcome/);
  const decisions = await text('docs/decisions/README.md');
  assert.ok(decisions.includes('(0008-use-pnpm-with-delayed-dependency-adoption.md)'));

  const workflowDocument = parseRepositoryYaml(await text('.github/workflows/delivery-quality.yml'), 'delivery workflow');
  assert.ok(workflowDocument.jobs.portability);
  assert.deepEqual(workflowDocument.jobs.portability.strategy.matrix.os, ['ubuntu-latest', 'macos-latest', 'windows-latest']);
});

test('Codex delivery reserves time for a recoverable outer shutdown', async () => {
  const workflowDocument = parseRepositoryYaml(await text('.github/workflows/codex-delivery.yml'), 'Codex delivery workflow');
  assert.equal(workflowDocument.jobs.deliver['timeout-minutes'],350);
  assert.equal(workflowDocument.on.workflow_dispatch.inputs.force_read_only.default, true);
  assert.equal(workflowDocument.jobs.deliver.needs, 'resolve');
  assert.match(workflowDocument.jobs.deliver.if, /needs\.resolve\.outputs\.read_only_run == 'false'/);

  const controller = await text('scripts/codex-delivery.mjs');
  assert.match(controller,/5\.5 \* 60 \* 60_000/);
});
