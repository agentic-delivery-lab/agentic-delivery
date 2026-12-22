<!-- agentic-primitive: {"id":"codex-delivery-workflow-guide","kind":"instruction","enforcement":"instructional","adrs":["ADR-0009","ADR-0012","ADR-0015","ADR-0017","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]} -->

# Codex source issue workflow

The proposed workflow turns an open source issue into an implementation plan,
changes, validation, and a review pull request. Its decision is recorded in
[ADR-0009](../decisions/0009-run-codex-from-source-issues-with-a-budget-boundary.md).
The control-plane, traceability, App, and runner-isolation extensions are
recorded in [ADR-0012](../decisions/0012-use-github-as-the-lifecycle-control-plane.md),
[ADR-0013](../decisions/0013-derive-adr-traceability-from-agentic-primitives.md),
[ADR-0018](../decisions/0018-organization-wide-agentic-delivery-control-plane-distribution-and-versioning.md), and
[ADR-0015](../decisions/0015-isolate-resumable-runner-execution.md).

GitHub is the control plane: native issue types, pinned issue fields,
governance metadata, child-issue lineage, pull requests, and Actions own work
intent and lifecycle. Codex and the self-hosted runner are the execution plane.
Model output is an untrusted transition and orchestration proposal;
deterministic validation approves it before GitHub state changes. A run's
execution state (operation, Actions run identity, exact session, failure
reason, and recoverability) is stored separately, so retries do not silently
advance or corrupt the work item.

## Start and resume

After the workflow is merged and prerequisites are verified, open an issue
through an intake form or the blank-issue fallback. The intake workflow
uses a read-only GPT-6 Luna Low routing turn to interpret the issue and
conversation.
It proposes the native issue type, Lifecycle Stage, Delivery Readiness,
governance labels, and an allowed orchestration pattern. Deterministic code
validates that proposal against the two versioned catalogs and transition table
before changing issue fields or starting delivery. Title words, form headings,
keywords, and regular expressions do not decide the route. Incomplete,
ambiguous, Idea, and Research work remains in maturation; its stage and
readiness are represented by issue fields, not lifecycle labels.

A blank issue can enter iterative refinement: Codex asks one to three focused
questions, and a later repository-writer comment continues the same
conversation and saved session. A refined outcome selects one
delivery-capable parent work type and may contain multiple actionable work
items; those items are conditionally decomposed into at most ten idempotent
children per refinement. The original issue remains the lineage root. A child
that needs further refinement may coordinate its own linked children. An atomic
goal continues without a fixed child checklist. The controller links each
child in GitHub before assigning its native type, so the type event can start
the child's intake with its parent already visible. A generated child without
that link waits for it. After discovery children provide new evidence, a
repository-writer comment can request another refinement wave on the
coordinating parent.

When a child closes or reopens, intake checks its native GitHub parent and
coordinates that immediate parent. Coordination reads the complete linked
child list and requires each child's recorded Done stage and completed GitHub
disposition before requesting human acceptance. A closed issue without that
evidence remains unconfirmed. The controller never closes the parent on the
strength of child closure alone.

Delivery pull requests reference their source issue without a closing keyword.
GitHub records the cross-reference in the timeline. A closing link would close
the source on merge before acceptance, so the controller does not create one.
Use the merged commit on the base branch for durable links to delivered files.

The routing output schema uses only canonical fields and requires every property,
as required by [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs).
The proposal reader still accepts historical `state` aliases; the model is not asked
to emit one. The router may read its isolated evidence file, with the existing file
and network permissions enforcing that boundary.

People do not set lifecycle fields during normal work. The routing model
proposes a stage and readiness value, and the deterministic readiness gate must
pass before GPT-6 Sol High starts Plan mode. After a successful plan, the
controller advances the issue fields through Planning and Execution and
automatically invokes GPT-6 Luna Max for Implement. Refinement, discovery,
research, requirements, architecture, validation, and coordination routes can
stop or complete without invoking an implementer.

The remaining profiles use GPT-6 Luna Medium for refinement, discovery,
research, requirements, and coordination. Planning, architecture decisions,
and semantic review use GPT-6 Sol High. Implementation and its first
verification pass use GPT-6 Luna Max. Preflight checks these exact model and
effort combinations against the runner's Codex catalog and stops before a
model turn if one is unavailable. Automatic profiles do not use GPT-6 Astra
and do not fall back to another model.

The direct `issue_comment` workflow trigger is removed. A supported issue or
pull-request comment/review can enter through the explicit
`@agentic-delivery-lab-invoker-7f3a` invocation boundary after the
GitHub App webhook and deterministic preflight validate its signature, actor,
immutable conversation, source issue, and digest. The mention activates
processing; it does not select the route. Every accepted invocation is
interpreted with the full issue conversation, and the model may propose
`resume`, `refine`, or `hold` regardless of the words used. The deterministic
controller receives only the validated route and does not parse natural-
approved field values is the break-glass path when semantic routing is
unavailable.

Because this repository is public, ordinary `issues` events first pass a small
hosted-runner permission gate. It checks the event actor's repository
permission (or an exact internal automation identity) before the self-hosted
intake runner is allocated. Public users can therefore read and file issues
without consuming the trusted runner or reaching Codex; the normal issue
router still rechecks authorization before any state mutation.

## Conversation invocation operations

The follow-up invocation boundary is implemented by the GitHub App named
`Agentic Delivery Lab Invoker 7F3A` and the production Vercel Function at the configured
webhook URL. The organization-wide App contract registers `issues`, the
pull-request lifecycle observation events, and the conversation events
`issue_comment`, `pull_request_review`, and `pull_request_review_comment`.
Issue events are the lifecycle entry point for every active participant;
pull-request events are signed observations only, while conversation events
still require the explicit invocation mention. Install the App with
selected-repository access only; App access is necessary but does not enroll a
repository without the central participant registry.

The central pull-request observation dispatch workflow checks out the
participant's immutable controller commit from the signed event envelope before
loading its registry and validator. It never follows a moving `main` ref for
observation validation and it has no App private-key or webhook-secret input.
The issue-intake bootstrap uses the `bootstrapCommit` in the controller release
manifest for its trusted authorization and preflight checkout. Direct manual
intake and recovery resolve participant mode and controller pin from the
registry loaded at the fixed bootstrap commit after checking the event
repository ID and expected name. They do not accept a caller-selected
controller SHA. `force_read_only` defaults to `true`. The standalone delivery
workflow resolves policy in a hosted job with contents-read permission only;
its self-hosted delivery job runs only for an active participant with an
effective non-read-only run. Reusable delivery checks out the immutable
controller SHA selected from the registry. Its hosted resolver also verifies
the main-branch caller and source repository, then re-reads participant mode
and the controller pin from the fixed bootstrap registry. The reusable workflow
does not accept those policy values from its caller. Neither path falls back
to a moving `main` ref.

Before the controller checkout, the workflow translates the validated
`read_only_run` output into the legacy `CONTROL_PLANE_MODE` signal. This
dependency-free adapter runs from the exact workflow revision, has no App-key
input, and rejects missing or malformed values. It emits `shadow` for every
read-only run, including manual read-only execution by an active participant.
Current controllers still receive `PARTICIPANT_MODE` and `READ_ONLY_RUN` and
enforce their own policy. This compatibility step changes no enrollment,
controller pin, installed permission or runtime-admission gate. It does not
add organization Issue-field permissions to a legacy token request.

The Vercel ingress mints a repository-scoped read token for origin actor and
source checks, then a separate controller token narrowed to the controller
repository with only Contents write for the `repository_dispatch` handoff.
The runner's publication token follows the organization-wide ADR-0018
Contents, Issues, and Pull requests boundary; Actions `workflows:write` is not
required by the App contract. Origin intake and delivery tokens also request
`issue_fields: read` and `issue_types: read` to validate organization
metadata. These tokens remain narrowed to the originating repository ID; the
repository ID restriction applies to repository resources; organization
catalog reads remain organization-wide. The controller dispatch token requests
only `contents: write`. The Vercel ingress uses these Production environment variables:
`AGENTIC_DELIVERY_WEBHOOK_SECRET`,
`AGENTIC_DELIVERY_APP_ID`, `AGENTIC_DELIVERY_APP_PRIVATE_KEY`,
`AGENTIC_DELIVERY_APP_INSTALLATION_ID`, `AGENTIC_DELIVERY_DISPATCH_SECRET`,
`AGENTIC_DELIVERY_ORGANIZATION`, `AGENTIC_DELIVERY_ORGANIZATION_ID`, and
`AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID`, plus
`AGENTIC_DELIVERY_REPLAY_DATABASE_URL` and `CRON_SECRET`. Treat the webhook
secret, App private key, dispatch secret, pooled database URL, and Cron secret
as secrets; the IDs and organization values are configuration. Use the same
pooled Neon URL in the Vercel production environment and as the central
controller repository's Actions secret `AGENTIC_DELIVERY_REPLAY_DATABASE_URL`.
The `/api/cron/reconcile-webhooks` route runs daily at 00:00 UTC and uses the
App private key plus `CRON_SECRET` to find and redeliver failed webhook events
and incomplete controller receipts.

In the central controller repository's Actions settings, store
`CODEX_DELIVERY_APP_ID` and, optionally,
`CODEX_DELIVERY_APP_INSTALLATION_ID` as repository variables. Store
`CODEX_DELIVERY_APP_PRIVATE_KEY` and `CODEX_DELIVERY_DISPATCH_SECRET` as
Actions secrets. Store `ISSUE_FIELD_BINDINGS_JSON` as a repository Actions
secret as well. Its organization-specific field and option IDs are
configuration rather than credentials, but they must not appear in public
workflow logs. The issue-intake and delivery workflows pass this secret
explicitly through their reusable-workflow calls, and each consuming job
registers every runtime field and option ID for masking before using it.
Remove the old repository variable after the workflow changes use the secret.
Rotate the webhook secret, dispatch secret, and private key through their
respective Vercel or Actions secret stores; never commit them.

The controller repository also needs `AGENTIC_DELIVERY_REPLAY_DATABASE_URL` as
an Actions secret so the self-hosted preflight and hosted finalizer share
durable controller receipts. Keep it at repository scope and pass it only to
the invocation jobs. `ISSUE_FIELD_BINDINGS_JSON` is already a repository
secret; it is not an organization-level setting.

The ingress verifies the webhook signature and delivery ID, checks the exact
actor catalog, and signs the complete version-1 dispatch envelope with the
separate dispatch secret. It sends that envelope as the only top-level
`client_payload` property, named `envelope`, to stay within GitHub's limit of
10 top-level properties. The wrapper contains `json`, opaque JSON text with
the complete signed envelope, and `delivery_id`, a copy used for concurrency.
The normalizer rejects a copied ID that differs from the decoded envelope,
extra container keys, and invalid JSON without printing parser excerpts.
This preserves the sender's property order for the existing HMAC algorithm.
The immutable observation validator reads the registry from the trusted workflow
revision, matching the pre-check; its historical bundled registry cannot define
the current enrollment or controller selection.
Legacy object wrappers and direct envelopes remain readable. Each reusable
delivery job also normalizes its own event file before the immutable participant
resolver or controller reads it; those jobs cannot share temporary files.
The invocation preflight checks the signature and
participant pin with the fixed bootstrap before checking out the selected
controller. It then re-fetches the current comment or review, maps a pull
request to its issue-linked source, and invokes the existing issue intake.
The invocation finalizer runs in a separate job and normalizes the original
GitHub event from the trusted workflow revision. It installs dependencies and
executes the receipt finalizer from that same immutable `github.sha` checkout
under `dispatch-boundary`. Before delivery starts, that trusted revision also
persists the validated origin repository, source Issue, participant controller
commit, and Actions run ID and attempt under the active receipt lease. The
finalizer verifies this identity before completing or retrying the receipt.
The workflow computes the finalizer result from classification, the selected
route, and delivery status, and passes the route explicitly to the finalizer.
Empty, missing and unknown routes cannot complete when delivery is skipped or
transport succeeds. A `hold` can settle only when classification succeeded,
delivery was skipped and the workflow independently reads the exact source
issue as closed. Pull request sources and unavailable or mismatched GitHub
readback remain retryable. Retry settlement returns either retryable or
exhausted from the same store write. Shadow and read-only skips on a successful
supported route remain intentional invocation completion; they do not prove
software delivery or acceptance.
The participant controller pin selects the delivery implementation; it does
not select or replace dispatcher-owned receipt settlement code. This works
even when an older participant pin has no finalizer file.
The observation workflow normalizes the event with its trusted `github.sha`
checkout, verifies the signature and registry pin, and only then checks out
the selected immutable observation reader. That reader verifies the envelope
again and ends after observation validation; it does not fetch a source object,
route work, or change issue state. Both paths write a per-run event file with
the version-1 envelope restored at `client_payload`, so existing pinned
readers keep their input contract and verify the signed envelope again. A
Vercel outage is fail-closed: it cannot authorize an invocation by itself.
Native `@copilot` and other GitHub-managed agent mentions remain outside this
repository-owned invocation contract.

The GitHub `repository_dispatch` payload limit is documented in the
[REST API reference](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event).

A GitHub issue being closed does not establish that its work reached Done.
Intake preserves the recorded lifecycle stage and holds closed issues.
Generated pull requests reference their source without closing it on merge.
The owner can close the source after verifying the requested outcome.

The controller reuses saved changes and a single branch. It never creates a
new task for a comment on missing, completed, running, stale, or inactive
execution state. It never merges the review pull request or closes the source
issue.

At publication, the controller derives a version-1 delivery evidence contract
from saved state, the verified tree, and the audit checkpoint. It stores the
record with the delivery state and publishes a concise projection in the
review pull request. The projection connects the source issue, workflow run,
branch, revision, Codex session, model turns, architecture context, validation,
bounded telemetry and audit checkpoint. It contains no credentials, hidden
reasoning or raw tool output and is replaced idempotently on publication retry.

## Issue communication

Issue comments use three short Markdown formats:

- **Progress update** reports concise, non-blocking work. Rapid updates in the
  same phase are saved but coalesced to avoid flooding the issue timeline.
- **Action required** lists only the questions that need a human
  decision and tells a repository writer to reply with those answers.
- **Delivery paused** names the stopped step, exact cause, and next action. It
  never asks for a field change or a continuation comment. When
  repository validation exhausts its repair attempts, this comment also shows
  the latest redacted validation error. Reading runner-local state is not
  required to identify that failure.

Structured model output remains machine-readable in saved delivery state. The
workflow publishes only the information a person needs to review the result or
take the stated next action. Session IDs, internal ownership terms, raw
protocol JSON, and hidden runner details are not issue instructions.

## Continuation state and session correlation

Persisted state version 6 stores the repository, source issue, stable operation
UUID, proposed budget-policy fingerprint, validation-profile reference, verified
strategy context, resource reservations, delivery
phase, exact Codex session UUID, a waiting comment boundary, consumed comment
IDs, and a separate execution record. The execution record contains the
operation, Actions run ID/attempt/URL, recoverability, and redacted failure
reason; it is evidence, not lifecycle authority. New app-server threads are
persistent (`ephemeral: false`). The
controller saves the returned UUID before the first model turn and resumes
later runs with `thread/resume` for that exact UUID. It does not use
`codex resume --last`, a global newest-session lookup, or a new-thread fallback
when a versioned state is missing or has an unresumable UUID.

The operation UUID is distinct from delivery replay IDs and Codex session IDs.
Its policy fingerprint binds the declared initial bounds and the relevant
controller, client, loop and active-time implementation. A changed fingerprint
requires owner readmission while preserving spent allowance; a missing
fingerprint or operation identity is held, never initialized on resume. Version
3, 4 and 5 readers reject state version 6. Missing or changed strategy context
requires owner readmission; the reader preserves historical formats without
creating context or replenishing allowance on their behalf. Rollback still requires a supported
composition with equivalent resource enforcement. The fingerprint identifies a
proposal and does not approve its bounds or prove all limits are enforced.

The `awaiting-human` execution status is an intentional boundary, not a failed
Actions job. The handoff and its `CONTINUE.md` copy expose the same persisted identity:

```text
Codex session ID: <UUID>
Continuation state: awaiting-human
Issue: #<number>
Manual recovery: codex resume <UUID>
```

The next accepted repository-writer comment is supplied directly to the resumed
turn with
the saved issue brief, progress, implementation plan, remaining tasks, and
validation context. It is consumed by that first resumed turn; any further
implementation turns continue automatically from saved tasks without replaying
the comment or asking the writer to comment again. Comments at or before the
waiting boundary and duplicate event deliveries are ignored. Bot-authored
comments are excluded from issue
snapshots so automation cannot change the planning digest or create a loop.

Legacy state from the historical #17 and #18 runs had no persistent UUID. On
its first eligible recovery, the controller starts one persistent replacement
thread, records that reconstruction in the audit trail, and uses only the new
UUID thereafter.

The controller checks the source issue title, body, and discussion against the
saved planning snapshot before resuming dependent work and before publication.
New, edited, or removed human discussion returns the delivery run to planning
without discarding files. Its own audit comments, bot-authored comments, and
bare `/codex resume` commands do not invalidate the plan. Recognized
natural-language recovery requests have the same control-message treatment.
Other repository-writer comments remain part of the source snapshot, so new requirements
still return the run to planning. These checks are snapshots, not a lock on
issue edits.

## Runner prerequisites

- A dedicated Linux runner with labels `self-hosted`, `linux`, `x64`, `omarchy`.
- Node.js and exact pnpm as defined in `package.json`; workflows use the pinned
  pnpm setup action and frozen installations with lifecycle scripts disabled.
- The centrally pinned Codex CLI release, installed by
  `scripts/setup-runner-codex.mjs` from the official Linux x64 package after
  SHA-256 verification. Every Actions workflow uses this setup script; the
  dedicated tool cache keeps this installation separate from personal tools.
  A weekly release check opens a review pull request for a newer stable release
  after creating a release-specific Task issue. Its pull request references
  that issue and issue #70 for the ongoing maintenance policy. The Task stays
  open until its acceptance is confirmed. Future CLI updates do not depend on
  #70 remaining open. The
  updater creates the release Task and pushes its issue-linked branch with
  `GITHUB_TOKEN`, then opens the PR with a short-lived repository-scoped GitHub
  App token limited to contents read and pull requests write. The PR event
  starts the body, delivery-quality, and ADR checks on the exact head. The
  updater does not change the repository Actions setting that combines token
  based PR creation with review approval. It waits for the exact-head body,
  delivery-quality, portability, and applicable ADR checks to pass, then
  dispatches the no-generation runner smoke. It paginates the pull-request list
  and exact-head check-run evidence. It also paginates open release Task search
  results and stops before issue creation if the search is incomplete, changes
  during pagination, or exceeds GitHub's 1,000-result limit. The Harness skips
  the automatic event only for an internal bot-authored update PR with the
  expected branch, title, and versioned marker; a human cannot suppress review
  by editing the body. Harness starts only after the smoke passes; a
  deterministic failure prevents both runner dispatches. The
  generated PR description separates verified release metadata from checks
  that are pending at creation.
  The delivery-quality `quality` job, ADR validation and portability matrix use
  ephemeral GitHub-hosted runners. This lets their exact-head checks finish
  while Harness uses the single persistent self-hosted Codex runner to wait for
  readiness.
  The runner verifies every configured model/effort pair, ChatGPT login, Plan
  mode, and quota telemetry before a model turn.
  The no-generation smoke check also probes persistent thread start and exact
  resume. Treat the result as release-specific runner evidence; a fresh session
  may require its first model rollout before exact resume can be verified.
  The check records that limitation without spending model quota.
  Harness includes the live PR description, non-Harness check runs for its
  exact reviewed commit, and runner preflight results. It excludes its own
  `review` check only after verifying its workflow-run and job provenance, so
  an unrelated same-name check remains visible. It resumes an interrupted
  thread only when the full evidence fingerprint is unchanged; changed evidence
  gets an isolated thread. Its semantic diff contains every
  changed path with five lines of context, including configuration and
  changelog edits. A diff over 500,000 characters stops before a model turn
  and is reported as inconclusive instead of being silently truncated. Before
  a model turn, Harness waits up to 15 minutes for the expected exact-head
  checks to finish and skips the turn when a required check fails or remains
  unavailable. A completed review is reused only when its full evidence
  fingerprint matches and the required
  exact-head checks passed. Quota snapshots are recorded outside the model
  input before and after a semantic turn. Each snapshot keeps
  returned primary and secondary windows separate, including duration, usage,
  reset time, and safe threshold, rate-limit, and spend-control signals. The
  snapshots show observed usage but cannot attribute a change to one model
  when other Codex clients share the allowance. A failed preflight writes its
  per-window observations and guard signals to the Actions job summary and
  runner log before any semantic model turn starts. Deterministic violations
  skip the semantic turn.
- Harness review sessions use protected, runner-local state at
  `/var/lib/github-runner/.codex/harness-reviews`, outside disposable
  checkouts and Actions artifacts. The thread UUID is saved before the model
  turn; an interrupted review resumes the same thread with a short prompt. A
  completed result is reused without another semantic model turn only when
  the exact semantic evidence fingerprint matches and expected exact-head
  checks are complete. Session files are restricted to `github-runner` and
  become eligible for pruning after 30 days. This state survives workflow jobs
  on the same persistent runner, not replacement of that runner.
- Automatic Harness suppression for a CLI update PR requires the exact
  registered delivery App bot login, the issue-linked updater branch and
  expected title, and the versioned marker. Other bot-authored PRs still run
  Harness. The semantic evidence bundle omits its expected pre-turn
  `not-run` placeholder so the current review does not mistake its own pending
  result for missing evidence.
- ChatGPT login for the installed `codex` executable under that user,
  `github-runner`. Another user's installation/login is not sufficient. For a
  headless runner, use the file-backed credential store so the service does not
  depend on an interactive desktop keyring:

  ```bash
  sudo install -d -o github-runner -g github-runner -m 700 \
    /var/lib/github-runner/.codex
  sudo -H -u github-runner env \
    HOME=/var/lib/github-runner \
    CODEX_HOME=/var/lib/github-runner/.codex \
    /opt/actions-runner/_work/_tool/codex-delivery/<pinned-version>/bin/codex \
    -c 'cli_auth_credentials_store="file"' login --device-auth
  ```

  Complete the device login in a browser, then verify it with the same
  `HOME`, `CODEX_HOME`, and `-c 'cli_auth_credentials_store="file"'` values.
  Never commit, print, copy, or paste the authentication file into an issue.
- Persistent writable state, defaulting to `.codex-delivery` beside
  `RUNNER_WORKSPACE`. Set repository variable `CODEX_DELIVERY_STATE_DIR` to an
  absolute directory outside disposable checkouts if needed. Restrict access
  to the runner service user and back it up as operational data.
- Repository Actions variables `CODEX_DELIVERY_APP_ID` and, optionally,
  `CODEX_DELIVERY_APP_INSTALLATION_ID`; Actions secret
  `CODEX_DELIVERY_APP_PRIVATE_KEY`. Install the central App with selected-
  repository access, repository Metadata read plus Contents, Issues, and Pull
  requests write, and organization Issue Fields and Issue Types read. Do not
  grant Workflows write. Issue intake uses a repository-scoped installation
  token to read the issue and organization issue-field contract and to perform
  validated issue write-back. Delivery uses a repository-scoped token for its
  authorized issue and pull-request operations. The private key and tokens
  stay in memory, are redacted, and are never exposed to Codex. The workflow
  token still supports Actions-level authorization and controller-repository operations;
  it cannot replace the installed App token for organization issue-field
  access.

Run `self-hosted-runner-smoke` with input `codex=true` for a check without a
model turn. The setup step supplies the executable without copying
authentication. Complete the device login as `github-runner`, using the
file-backed store above. The smoke check also runs the actual tool-isolation
probes, without a model turn. It does not prove issue-to-PR operation.
Specify the repository explicitly when dispatching outside its checkout:

```bash
gh workflow run self-hosted-runner-smoke.yml \
  --repo agentic-delivery-lab/agentic-delivery --ref main -f codex=true
```

Before merge, replace `main` with the review pull request's head branch.
The Linux package setup is runner infrastructure; local governance
commands retain their separate cross-platform contract.

Use `node scripts/codex-sandbox-check.mjs` for an opt-in, zero-generation Linux
boundary check. It retains an isolated inspection fixture and checks filesystem
permissions, tool environment, child-process output, and denied external access.
The managed proxy feature must be enabled explicitly; declaring domain rules
alone does not enforce them. Tests have read-only workspace access and private
writable temporary directories. Only dependency installation and audit can use
the public npm registry. Governance validators run from the trusted checkout.
The trusted test wrapper bypasses the proxy only for loopback in the isolated
namespace, so local test servers work without access to runner-host services.

`node scripts/codex-handoff-check.mjs` is an opt-in local check that consumes
subscription allowance. It makes two bounded real model turns, verifies that
GPT-6 Sol High planning remains read-only, then uses GPT-6 Luna Max with the
workspace-write profile to implement the saved plan. Deterministic controller
checks verify the resulting tree.
Do not add it to ordinary CI. An empty app-server environment list disables
filesystem tools; the controller deliberately retains the default local
environment with its named permissions.

## Budget boundary and saved work

The controller checks all returned usage windows and stops at 98 percent
usage. It also stops when Codex reports a rate-limit or spend-control block or
if telemetry cannot be read. Five hours describes the subscription window and
is the normal model-execution boundary, but a secondary window may stop work
first. Preflight evidence records each returned window separately in the
Actions job summary and runner log so the limiting window can be identified.
A turn's 20-minute inactivity watchdog starts after `turn/start` acknowledges
the active turn and resets whenever the turn produces activity. The candidate
controller additionally reserves active time and uses the remaining part of
its 30-minute cumulative allowance as its execution deadline. It limits
controlled tool, Git, REST-write and active GraphQL request timeouts to that
remainder. A client timeout does not prove that GitHub rejected a mutation;
uncertain server outcomes still require readback and reconciliation.
Settlement waits for confirmed owned execution shutdown; an unsettled prior
reservation or backward clock evidence causes an inspection hold. Waiting
between settled attempts does not consume active time. Live interruption and
deadline enforcement evidence is still required for admission. The 5.5-hour
pre-admission controller timeout and 350-minute Actions timeout remain recovery
failsafes. Validation
Dependency preparation reserves a validation attempt before its first install.
A successful preparation checkpoint and its final candidate verification share
that charged attempt. The checkpoint is cleared before verification so an
interruption cannot start the same verification repeatedly. Failed preparation
remains charged across resumes; clarification can continue a prepared third
attempt but cannot allocate a fourth. Validation attempts are capped at three
for the saved operation, including failed or
interrupted attempts. The controller saves the reservation before validation
commands run. Resuming after exhaustion cannot start another allowance, even
after a manual repair.

The saved operation also has a proposed eight-controller-attempt ceiling.
The attempt reservation is saved with active-time admission before execution,
including commit or publication retries that require no model turn. A ninth
attempt holds before publication lookup, push or PR creation. Duplicate and
ignored events do not start an active segment. This counter is distinct from
the gateway's per-delivery replay receipts; linking trusted queued redelivery
to the same operation still requires W10 evidence. The ceiling remains part
of the proposed budget composition, not activated policy.

The candidate operation limit is eight model turns across attempts and
resumes. The controller saves each turn reservation before execution; a
failed or interrupted turn stays charged. A continuation cannot reset either
counter. Missing consumption history causes a hold for owner inspection
instead of a new session or a fresh allowance. These stops require owner
action; a subscription reset does not replenish the operation budget.

These two counters are part of W08 implementation, not admission of a complete
budget policy. Immutable policy pins, live cumulative active-time proof, child
operation enforcement, concurrency and interruption
proof remain required before active admission. On 2026-10-21 the owner withdrew
the universal 100-tool hard-limit requirement because supported stock-Codex
interfaces do not establish that enforcement boundary. Codex remains unmodified;
no replacement hook, broker or native tool counter is introduced. The remaining
proposed bounds are not activated by this change.

The client disables native subagents through the stock `agents.enabled=false`
and `features.multi_agent_v2=false` settings at server startup and on thread
start/resume. It checks effective configuration before either thread request;
enabled or unknown values hold delivery. The legacy `multi_agent=false` setting
is retained for compatibility. This restricts configured native subagent tools;
it does not count arbitrary native tool calls or establish an operation-wide
transport ceiling. Under the owner's keep/drop direction, the unsupported
operation-wide eight-transport-attempt requirement is also withdrawn. Supported
provider retry settings apply to a failed request or stream reconnection, not
the aggregate number of native requests across model/tool interactions. The
eight-controller-attempt limit remains distinct and unchanged. No Codex source
or binary is modified.

Implementation can span multiple model turns within its allowance. A `continue` outcome
records exact remaining implementation tasks and starts the next turn without
human intervention. A `complete` outcome must have no remaining tasks or
questions. Installation, repository verification, audit, commit, push, and
pull-request publication are performed by the workflow after model
implementation and therefore do not belong in the model's remaining task list.
A validation pause keeps an empty completed
task list empty instead of restoring the original plan as unfinished work. If
a structured completion is rejected, the controller preserves its reported
tasks in the handoff instead of showing an older plan.

Quota updates are not reservations. Other clients and in-flight requests may
consume the final reserve. There is no guarantee that arbitrary work completes
in one window. The controller never buys credits, consumes quota resets, or
switches billing or models to continue. It requires telemetry confirming that
no spendable or unlimited credits are available; available credits or missing
credit telemetry pause model execution. Do not enable automatic credit
recharging or add credits while a delivery run is active. Other account clients
and in-flight usage remain outside the controller's control.

Each issue directory retains `state.json`, an append-only `audit.jsonl`, and
the outbox. A working tree, Codex session home, and `CONTINUE.md` exist only
while a run is active or deliberately recoverable after a pause or human-input
boundary. Successful publication or explicit abandonment removes the checkout,
session home, temporary tools, and authentication bridge after the outbox is
flushed. Internal continuation details remain on the runner. A technical pause
states the exact rerun action; an `awaiting-human` state waits for the requested
answer. Comments use the semantic routing boundary, including comments that
contain the legacy `/codex resume` text.
Saved phases distinguish planning, branch creation, implementation,
verification, commit, and publication. Commit/publication retries do not start
a model or require available generation quota. Implementation questions preserve
the current phase and exact Codex session while retaining the existing branch
and work. The controller stops owned processes before committing and checks the
verified tree again.

Publication retries must still match that verified tree, even if somebody has
made another clean commit locally. Invalid saved state is left untouched for
operator inspection. Older state without policy identity or consumption evidence
is held for owner inspection. A source snapshot cannot substitute for those
records or replenish an allowance.

Migrations `0009-operation-resource-budgets.sql`,
`0011-operation-active-time.sql`, and `0012-operation-execution-owner.sql`, with
`OperationBudgetStore`, prepare shared
database counters for model turns, validation and controller attempts and a
fenced active-time reservation. Starting a segment charges one controller
attempt and records its owner and database start time in the same statement.
Remaining time uses the database clock; settlement requires confirmed shutdown.
The withdrawn native-transport resource is not a counter or configured
allowance. Initialization requires explicit known consumption, including
settled active time. Migration 0011 leaves active time unknown for pre-existing
ledger rows; initialization holds until a trusted settled value is available.
Initialization binds one operation to its native repository,
source Issue, controller, policy, approved-context and runtime fingerprints.
Another UUID cannot reset the same Issue. Reservations require the exact live
controller receipt lease and run attempt, matching active-time owner, and
positive database-clock time remaining. A single statement records a unique
request and conditionally charges the bounded counter before execution can be
authorized. Concurrent requests cannot exceed the compiled limits; an uncertain
response stays charged and replaying its key never authorizes execution twice.
The ledger has no expiry that can replenish the software allowance. A durable
singleton execution-owner row serializes this account across operation
identities. It has no expiry and is released only after confirmed shutdown,
active-time settlement and attempt-issued credential revocation. The row also
records the active segment, so start and release serialize on the same row.
A lost release response may have committed; exact owner readback must confirm
that this operation no longer owns the account and its segment is settled
before the caller proceeds. Recovery requires a renewed live
receipt for the same source Issue and immutable pins, plus confirmed shutdown
and credential revocation. One database statement settles any open segment and
transfers the owner to the renewed run fence only when the confirmed previous
owner and segment still match the budget and owner rows. A later owner or
segment holds the transfer.
Receipt expiry alone never clears the previous owner. Retrying after a lost
response under that same fence does not charge the segment twice.
Recovery reads the original operation identity and consumption from the
durable record when the local checkpoint is unavailable. It checks the source
and pinned hashes, rejects incomplete consumption or segment records, and binds
the ownership transfer to the recovered operation ID. This read does not
authorize execution or reconstruct a missing Codex session.

Real GitHub Actions delivery now holds with `OPERATION_ADMISSION_HOLD`
before a new operation identity, App token, model process or protected write.
An active participant mode or environment assertion cannot approve the proposed
policy. The hold writes admission and terminal receipts; a readable saved
checkpoint retains its identity and consumption without byte changes. An
unknown fresh operation stays unknown. Offline fixture tests remain available.
The hold must be replaced by actual trusted durable/context/runtime admission
and its evidence, rather than removed to make an activation pass.

These adapters and migrations are source-only. They are not wired into live
routing or controller reservations, and the migrations have not been applied
to a hosted database. Runtime integration of the account execution owner and
active time,
the renewed-fence recovery caller, and all-phase admission still require
separate implementation and evidence. The
withdrawn universal tool budget has no SQL resource or admission gate.
Disposable PostgreSQL tests prove SQL counter, active-time and fencing behavior,
not Neon transport, runtime interception or activation.

The isolated Linux host helper keeps a private, synchronized journal outside
the disposable execution root. Before token issuance, the trusted controller
records the exact operation, scope digest and receipt fence. It records a
known issued token before starting a transient systemd user unit. Recovery
checks the exact unit invocation and control group, stops it, verifies that
the group is empty, and revokes the recorded token before returning evidence.
An unknown issuance, missing unit identity, failed revocation or ambiguous
shutdown holds the account. A reboot proves the old processes ended but does
not prove token revocation. A lost revocation response requires reconciliation.

The host directory and user manager must be controlled by the trusted operator
and inaccessible to task sandboxes. A task must not be able to start other
host units, move processes out of its control group, or read the journal.
Commands passed to the host must not contain credentials. The helper does not
establish those isolation properties, admit a runtime or authorize an action.
The recovery adapter binds its evidence to the exact durable operation and
previous receipt fence before requesting a transfer under the renewed fence.
The existing Actions admission hold remains in place until the complete
composition is independently qualified and approved.

Migration 0013 and the protected-action runner add one-use reservations for
GitHub writes and Git pushes. The controller assigns a stable action ID across
retries. The request key binds that ID to the operation, and the ledger records
the action kind and a digest of its target and exact payload. Changing the payload cannot
reuse the ID. The runner requires the live owner and receipt fence, then passes
the earlier of the active-time and receipt deadlines to the executor. A lost
response or failed execution retains the reservation for reconciliation. The
caller must authorize the action independently and honor the abort signal.
This source does not admit a runtime or connect the runner to live writes.

The current runner acquires its local account lock before App-token minting and saved-state admission. New-task comments are ignored without requesting credentials. The controller persists its local active-time and attempt reservation before token minting; credential acquisition and preflight reads use the remaining execution deadline. Preflight failures and ignored inactive-source comments share the same token cleanup scope. They cannot post failure comments before preflight authorization completes. Unknown token-issuance responses or failed revocation retain the checkpoint and local lock and require operator reconciliation before another mint. Revocation has a separate bounded cleanup timeout so exhaustion does not prevent cleanup. Runtime paths are removed only after this attempt prepared them. The durable database owner described above is not yet wired into this runner.

Version-2 attempt receipts include configured limits only for a matching policy fingerprint. Held outcomes carry a controller-owned failure class, stop reason and an interactive-operator recovery instruction. Provider error text is excluded. Unknown policy limits remain null; receipt diagnostics cannot authorize readmission or replenish consumption. Existing version-1 journal files remain historical observations.

Each owned attempt also writes private version-2 records under
`operation-receipts/`, validated by
`docs/architecture/operation-attempt-receipt.schema.json`. Execution admission
records the checked controller gates before model startup. Terminal records
follow owned shutdown, time settlement and attempt-issued GitHub token revocation; uncertain
cleanup records a hold and preserves recovery inputs. A published candidate
is not accepted software. Admission failure prevents model execution and
publication; terminal journal failure prevents disposal of the recovery tree.
Pre-credential budget holds preserve the original state and record unknown
identity or consumption as null, without creating a fresh allowance.

These are attempt observations, not full activation decisions. Approved
context remains null pending W12 and tool consumption remains unknown.
Shutdown flags apply only to this attempt's owned execution, not another
reservation owner. Journals reject public or redirected directories on POSIX,
use exclusive temporary files, sync each file and atomically rename it. They
also sync the directory where Node supports that operation; Windows ACL and
production storage durability require their own admission evidence. Revocation
confirmation covers attempt-issued App tokens, including tokens replaced by
refresh; it does not claim revocation of operator-provided credentials. Failed
revocation holds the attempt and keeps its recovery tree and account lock.
The hold persists across resumption before another token can be minted; a new
provider instance cannot erase an earlier cleanup uncertainty.

State version 6 publishes delivery evidence version 3, adding the exact native
source-Issue binding, immutable authority/tooling pins, selected context IDs
and context-data digest. It retains historical evidence versions 1 and 2.
The record includes the
operation UUID, native repository ID, proposal-policy fingerprint, controller,
model-turn and validation consumption, and the active-time reservation at the
publication checkpoint. Tool consumption remains explicitly `null` as unknown
telemetry; it must not be presented as zero or a configured tool ceiling. The
proposal-policy version is now `1.0.0-proposed.12`. Saved operations with an
older fingerprint require readmission without resetting spent allowance. The
policy status remains proposed. The checkpoint does not claim final shutdown, settled total
time, merge acceptance or milestone completion. Historical version-1 evidence
remains readable for older state. State 5 cannot omit its operation record,
and state 6 cannot omit its approved-context provenance. Marker and payload versions must agree.

The source-only durable controller adapter accepts an independently admitted
scope and receipt fence from a trusted host caller. It reserves model turns,
validation attempts, GitHub mutations and Git pushes against the durable
ledger. It checks the selected context and validation profile before protected
work. New operations cannot adopt an existing ledger row. Recovery requires
the exact previous host evidence and a renewed fence. Settlement and owner
release require confirmed shutdown and credential revocation.
If the transfer response is lost, recovery may confirm the exact live fence
and settled segment by readback. An active or mismatched owner remains held.

Before a durable session starts, the host must attest the exact operation,
receipt fence, actor and runtime digest. The runtime manifest binds the
controller, policy, selected context, validation profile, executable hashes,
Node version and platform. The host must independently verify owner approval,
the complete immutable runtime and configuration closure, and read-only mounts.
File hashes alone do not establish these properties. The controller checks the
files and invokes Codex by its verified absolute path. Version-3 receipts record
the selected context and host-supplied runtime digest without approving it.
Earlier holds retain version-2 receipts when no context has been bound.

The CLI does not construct this host admission. Actions delivery remains
held before execution. The isolated controller fixture uses a substitute store
and shutdown proof. It does not establish a deployed runtime, live credential
revocation, or approval of the new proposal fingerprint.

The source host adapter journals issuance before requesting the single scoped
GitHub App token and records the returned token before starting Codex. The
token is never passed to the Codex service. A transient systemd user unit
connects the app-server protocol through a gated pipe. Its trusted helper
checks effective namespaces, privileges, read-only runtime paths and writable
attempt directories before executing the admitted binary. The host must
provision a dedicated private Codex home, bound by the signed host record.
It persists credential rotation across attempts and is never deleted by
controller cleanup. Nested namespaces remain available for the Codex tool
sandbox. The controller retains the
checkpoint and journal outside the service's writable view. Unknown issuance,
launch or revocation remains held for reconciliation. The local systemd
fixture uses a synthetic token and substitute revocation. Host provisioning,
real token revocation and production execution remain unqualified and disabled.
The optional native Codex fixture runs a sandboxed command without a model
turn and checks workspace writes and denial of the separate auth file.

Codex startup and protocol failures publish only allowlisted error codes, HTTP
status codes, and fixed diagnostic hints. For example, a recognized workspace
routing failure is recorded as a fixed category. Raw errors and additional
details may contain authentication data, so the controller does not copy them
into logs or issue comments. Inspect unexpected failures locally as the runner
operator; never paste credential-bearing output into the audit trail.

Failed-turn diagnostics include `diagnostic_message` (absent, empty,
non-string, recognized, or unrecognized), `additional_details` (absent, null,
empty, non-string, or present), fixed `terminal_source` and
`diagnostic_source` values, the count of correlated retry notifications, and
`failure_duration_ms` from the turn-start request to failure. Retry
notifications are capped at 99 and elapsed time at 24 hours. When both a
terminal completion error and a correlated error notification are available,
the safe summary reports each under source-prefixed fields, keeping each error
code paired with its own HTTP status and shape metadata. A later generic
notification does not replace an earlier specific correlated code. An
unrecognized message means its content remains withheld, so this shape alone
does not identify the root cause.

If issue posting fails, the outbox remains in state for another attempt. A
hard process kill may leave `account.lock`; inspect the referenced run and
confirm that no Codex process is still active before removing that exact lock.
Do not delete issue workspaces to clear a lock. Retain lifecycle state and
audit history until the review pull request is merged or the work is abandoned;
archive or remove completed state deliberately, according to the runner's
retention policy.

## Review boundary

The controller restricts its own publication to its recorded feature branch;
that is not protection against other credentials. The dedicated publication
credential creates the review pull request so its required checks are started.
A human reviews the source issue, changed files, and checks, and separately
authorizes the merge. The repository is public, but branch protection and the
required-check ruleset still need an authorized post-merge activation and live
verification.

Internal pull requests also run the read-only Harness Architecture Review. The
deterministic layer compares the merge-base-to-head diff with the official base
ADRs, provisional head changes, the domain register, and the evidence contract.
The semantic layer uses a bounded GPT-6 Sol High review turn when quota and runner
evidence are available. Preflight checks the exact model-effort profile against
the runner catalog. A known unsupported pair is reported by name without raw
runner errors; other initialization failures stay redacted. Deterministic
violations fail; semantic concerns and inconclusive runtime evidence remain
cited review findings. The review workflow does not comment, modify, merge or
close anything.

For each semantic run, the evidence bundle fetches the current pull-request
title and body through the workflow's read-only pull-request permission. The
event supplies the repository and pull-request number; its title and body are
not reused because a rerun can carry an older event snapshot. If GitHub cannot
return the current description, the bundle marks it unavailable instead of
falling back to stale text. The description is untrusted input, is filtered for
known credentials, and includes at most 10,000 body characters. The versioned
delivery-evidence marker is extracted separately from the full current body,
so a long description cannot hide a marker beyond that text cap.

The linked source issue is fetched with the read-only issue permission. Its
sanitized projection includes current labels so the reviewer can verify ADR
governance metadata instead of relying on an incomplete event snapshot.

When quota telemetry stops semantic review, the Actions summary records whether
the stop happened during preflight or an active review turn. It retains every
known safe cause category and reports at most 32 triggering windows, 32 context
windows, and 32 server-block records, prioritizing active server blocks. The
projection sets `truncated` when these limits or safety filters omit bucket
details. The summary includes usage, duration, reset times, and a next eligible
time only when window reserve is the sole stop cause and the exhausted windows
make it possible to calculate one. Active server rate limits and spend controls
always suppress that time.
Provider limit names, account identifiers, and raw error details are not
published. An `inconclusive` result means no semantic conclusion was reached;
it does not change the deterministic review result.

The optional `semantic.quotaDiagnostics` object has its own SemVer
`schemaVersion`, initially `1.0.0`. Version 1 codes, stop phases, and display
labels are registered in `scripts/lib/quota-diagnostics.mjs`; producer,
projection, schema, and summary formatter use that shared contract. A minor
version may add optional fields or codes; the schema permits unknown properties
and consumers ignore them. Corrections that do not change the contract
increment the patch version. Removing fields or changing their meaning
increments the major version. Consumers support compatible versions with major
version 1 and must not interpret an unsupported major version as version 1.

To retry after a quota stop, open the latest Harness Architecture Review run
for the pull request head and inspect its Actions summary. Wait until the
reported next eligible UTC time. If no time can be derived, check the current
subscription quota for the same account, confirm any reported server block has
cleared, and wait until all exhausted windows have reset below the 98% reserve.
Then use **Re-run all jobs** on that run. The retry starts a fresh read-only
semantic review on the same pull-request head; it does not resume a saved model
session. If it stops again, use the new sanitized summary to identify the
window or server flag before deciding whether further recovery is needed.

Review generated workflow and test changes before approving their execution.
Review PR CI runs repository code directly as the runner service account; it
does not inherit the model-tool sandbox. Contributors with repository write
access remain trusted to change workflows. Do not grant workflow approval to
unreviewed code simply because the controller's own sandbox checks passed.

## Intake routing failures

Intake holds when conversation reading, semantic routing or deterministic
proposal validation fails. Its `metadata.routingFailure` records the observed
stage, a fixed reason code and a next-action identifier. Conversation read
failures require restoring authorized access. Semantic failures require
inspecting routing diagnostics and unresolved governance gates. Rejected
proposals require resolving the proposal and any governance gates before
rerunning intake. An exception does not prove that Codex is unavailable.

These routing failure comments and result metadata omit raw exception messages.
Shadow intake records the same safe diagnostics without posting a comment or changing issue fields.
These diagnostics grant no retry, field-mutation or delivery authority. Runtime
acceptance of this W22 proposal still requires an admitted Control Plane profile.

## Missing operation checkpoint

Before profile selection or model/token work, the controller checks checkpoint
presence without treating filesystem inspection errors as absence. A checkpoint
must be a regular file. If it is missing while any file or directory survives
in the operation namespace, admission holds. This includes workspaces, partial
journals and unknown files. Existing
artifacts stay intact; new admission and terminal receipts record unknown
identity and consumption. An operator must reconcile the original operation
before readmission. The controller does not reconstruct counters from receipts
or create a replacement UUID in this case.

This is a local recovery guard. Loss of the entire state directory still cannot
be distinguished from first use by this guard. The source-only durable ledger
must be admitted and integrated with operation admission to close that remaining
W08 gap; this change does not deploy or activate it. Enforcement of the retained
bounds and compatible state/evidence release admission remain separate requirements.

## Managed local workspaces

The `scripts/managed-workspace.py` command provides a Linux operator path for
linked worktrees. It loads the accepted Customizations guard from commit
`4ead1fea75312cf96ee0e6bf4eb70df0530ad059` and verifies its SHA-256 before
execution. Supply the trusted Customizations checkout containing that commit,
the primary checkout, native GitHub repository name and ID, issue-linked branch,
and the task's unique owner ID. Keep the owner ID with the task's evidence. The ID is an operator-supplied
coordination label, not authentication. Run the command only as an authorized
local operator. The guard does not protect against a process that ignores the
lease protocol.

The `start` operation verifies the source issue, fresh default tip and clean
primary before creating an owner-locked sibling worktree. `run -- <command>`
holds the shared lease and passes its descriptor to the direct child as
`AGENTIC_WORKSPACE_LEASE_FD`. Managed descendants must retain the descriptor
or settle before the child exits. Uncoordinated consumers remain outside the
lease protocol.

The existing branch starter also exposes the managed start explicitly.
Run `node scripts/start-issue-branch.mjs --managed <root> <repository> <repository-id> <guard-checkout> <owner> <type> <issue-number> <summary>`.
It returns the worktree path and owner as JSON. Use the same values with the
managed `run` and `finish` commands. A failed or unconfirmed start requires
inspection before retrying. The ordinary branch starter remains available for
unmanaged work and does not provide workspace leases.

After the pull request merges, `finish --pull-request <number>` checks the
exact merged head, workflow activity, remote branch absence and the local guard
under an exclusive lease. It removes only the owned clean worktree and
integrated branch. Git's ordinary branch deletion checks remain active. Branch deletion relies
on participating writers holding the lease and a fresh tip check. Git does not
provide an expected-tip option for `branch -d`. A retained tracking ref must be reachable from the freshly
observed default before it is deleted. A changed or unknown state holds cleanup.
Host service exceptions require an explicit owner-private
`--service-monitors` file with exact identities and reasons as defined by the
guard. No exception is inferred. Remote branches still present are preserved
for guarded hosting cleanup. Nonparticipating processes can race local
filesystem checks; the exclusive lease coordinates participating sessions only.

Use the `check` subcommand with the same root, repository, repository ID and
guard checkout, omitting the task branch and owner. It observes the primary
checkout, linked worktrees, local and tracking refs, stashes and native remote
heads without fetching or changing them. It returns a nonzero exit status for
an incomplete or non-clean state. Ignored files also hold the check, so a clean
result covers the full local worktree. A read-only Git connectivity check
also rejects dangling symbolic refs omitted by the normal ref inventory.
The result is a point-in-time
observation and requires other writers to remain stopped.

This command does not enroll the Actions runner or replace its operation
admission hold. Runner integration, profile installation and end-to-end
qualification remain separate acceptance work under Architecture #7 and
Control Plane #105.

## Host-owned runtime approval

The source-only host adapter verifies two independent Ed25519 signatures. The
owner signs the exact runtime manifest, its complete immutable root list and
expiry. The host signs the exact operation, receipt fence, actor, recovery mode,
journal and execution roots, isolation and immutability confirmations, and the owner-approval digest.
The host must independently establish isolation and immutable backing storage
without writable aliases before signing. Read-only bind mounts alone cannot
prove that their backing files are immutable. Neither a
manifest digest nor a repository variable grants admission.

The Linux controller reads `owner.pub`, `host.pub`, `runtime.json` and
`operation.json` from the fixed
`/etc/agentic-delivery/runtime-authority` directory. The host operator must
provision distinct public keys and signed records on root-owned read-only
mounts. Each record is a JSON object with base64 `payload` and `signature`
fields. The payload is the exact UTF-8 output of JavaScript JSON serialization.
The host must mount the full approved runtime and configuration closure
read-only, including nested mounts. The controller must run without root,
effective, permitted, inheritable or ambient capabilities or privilege
escalation. The manifest must include the resolved Python, systemctl and
systemd-run executables. The owner-approved closure also covers their
libraries, systemd configuration and other runtime dependencies. The trusted
host must verify the controller and its bootstrap before starting it. The
systemd user manager can see a different mount namespace from the controller.
The supervised service therefore checks the identities of the approved roots
and their nested mounts, and rechecks approved file hashes before executing
Codex. This supplements the host's independent verification of immutable
backing. The verifier is passed from the controller rather than resolved again
in the user manager's namespace.

The source-only adapter can be constructed after obtaining the durable store,
exact scope and receipt fence. No production entry calls it. Before connecting
it to delivery, the trusted host must journal token issuance and launch every
execution inside the supervised unit. The ordinary CLI does not do this. The
trusted controller must run outside the supervised execution unit. Shutdown confirmation uses the existing host
journal to stop the exact unit and revoke its recorded token. Uncertain
shutdown or revocation holds the operation. Recovery transfers only the
previous owner under a renewed fence after host confirmation. A missing
execution checkpoint still requires operator reconciliation.

This source adapter does not provision keys, mounts, signed records, a
supervised launcher or production storage. The Actions admission hold remains
in force until the actual host and queued execution path are separately
qualified and authorized.
