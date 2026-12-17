<!-- agentic-primitive: {"id":"delivery-state-domain-language","kind":"customization","enforcement":"semantic","adrs":["ADR-0003","ADR-0018","ADR-0019"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]} -->

# Domain language

## Domain vision

This repository defines a reliable way for people and coding agents to deliver changes together. Its domain model makes governance rules, review boundaries and reusable agent instructions explicit so that a future contributor can understand what is being changed, why it is being changed and when a decision becomes official.

The canonical model vocabulary is stored in [`ubiquitous-language.yml`](ubiquitous-language.yml). Use the registered term and definition when discussing a modeled concept in documentation, agent instructions, issue or pull-request communication, and domain-bearing code.

The control plane is GitHub: Issues, native issue types, pinned Lifecycle Stage
and Delivery State fields (currently exposed as the legacy Delivery Readiness
field), governance metadata, pull requests, and
deterministic Actions own work state. The execution plane is Codex and the
self-hosted runner: it performs bounded operations and records execution state
but cannot decide or apply lifecycle transitions.

Conversation events can request a delivery run only after they pass the
versioned invocation boundary. The boundary identifies the activation mention,
supported GitHub event, automation actor, source context, and deterministic
authorization before Actions dispatches work. A mention activates processing;
it does not choose a semantic route or bypass the lifecycle and readiness
gates.

Issue type answers what the issue represents. Lifecycle Stage answers where it
is in its lifecycle. Delivery State records the orthogonal authorization or
hold gate (currently exposed as Delivery Readiness), while governance metadata
records cross-cutting controls. The runner's
execution state records resumable operations and is not a replacement for any
of those GitHub values.

The source-issue `Codex session` and pull-request `architecture review
session` are separate records with different owners and resume conditions. A
semantic review fingerprint identifies the evidence behind a reusable Harness
result. It includes exact-head check outcomes and verified workflow identity,
but excludes run-specific IDs, links and timestamps so a deterministic rerun
with the same evidence can reuse a completed result. An interrupted review
thread resumes only for the same full fingerprint; changed evidence gets an
isolated thread and state directory. Expired state, including the directory
selected for the current review, is pruned before reuse. Transient runner
preflight status, quota counters and the Harness review check itself are also
excluded. The review-session identity includes the Codex CLI version and model
profile.

## Repository boundary

The repository currently hosts two transitional bounded contexts. `agentic-delivery-governance` covers repository rules and reusable delivery primitives for proposing, reviewing, validating and recording work. `agentic-delivery-control-plane` covers the organization-aware executable controller, its signed event boundary, participant enrollment, lifecycle contracts, orchestration policy and controlled GitHub write-back. The latter is intentionally being extracted into the permanent Control Plane boundary; it must not absorb Architecture Authority or canonical Primitive implementation.

The existing `control plane` term names GitHub's authoritative work-state
surfaces. The executable implementation is called the `delivery controller` so
that the two meanings are not silently conflated across the extraction.

The control plane owns `quota diagnostics` as a runtime record of quota
telemetry and its safe causes. The governance context consumes the sanitized
projection as `review quota evidence` in a Harness result or Actions summary.
That evidence explains why semantic review could not conclude; it is not a
semantic conclusion, deterministic validation, or participant evidence
contract.

The proposed `Project planning context` is an untrusted projection of an
approved organization Project item and its linked source Issue identity. It
can carry distinct portfolio grouping, sequence, and planned dependencies;
it cannot invoke delivery, authorize execution, or replace Issue-owned work
state. The offline contract remains provisional until Architecture Authority
Issue #11 and ADR-0023 have completed their reviewed Architecture release
path, and the human topology decision in Architecture #15 is recorded. A
`Project planning selection policy` is a versioned allowlist whose digest
checks integrity, not approval; a separately reviewed immutable release must
supply the policy and expected digest. No live Project read or write path is
enabled by this proposal.

A `repository validation profile` belongs to the delivery controller. It binds
validation commands and required source inputs to a participant repository
identity. An `agent profile` defines an agent role; a `capability profile` defines
permitted capabilities. A repository validation profile does not grant either
role or capability authority. Its version and digest identify the proposed
commands; approved source provenance, read-only mounts and runtime admission
remain separate checks under ADR-0009 and ADR-0018.

`Runtime admission` independently confirms that the exact host runtime,
configuration and isolation are approved for the operation. The runtime
fingerprint alone does not grant permission.

Participant compatibility with the delivery evidence contract is declared as
SemVer in release and participant metadata. The integer `schemaVersion` inside
each current delivery evidence record identifies its record format major; it
is separate from the SemVer compatibility value. Controller-local Harness
schemas can use their own SemVer field while they remain inside the control
plane.

Do not assume that a registered meaning applies outside its bounded context. Add another bounded context only when a model has a distinct purpose or a term needs a meaning that would conflict with the existing context. Describe translations at the boundary when two contexts must interact.

## Changing the model

Treat language as part of the domain model. Include a register update in the same change set when work:

- introduces a modeled concept that has no registered term;
- uses a registered term with a conflicting meaning;
- changes the meaning or preferred name of a term; or
- introduces a bounded context or a translation between contexts.

State the affected bounded contexts and terms in architecture-decision work. Review the change against relevant ADRs and update code, documentation, tests and agentic primitives that express the changed model. A significant or cross-cutting model change requires the repository's architecture-decision process.

An `avoid` entry names wording that can hide or confuse the intended meaning. It is review guidance within that term's context, not a repository-wide forbidden-word rule. Exact names from external systems, identifiers and quotations may remain unchanged. Explain their context or map them to the local term when the difference could be ambiguous.

## Enforcement boundary

`scripts/validate-domain-language.mjs` checks the structure of the canonical register. CI also checks that the register, this documentation, agent instructions and the reusable skill remain linked. These checks can detect malformed data, duplicate names and broken references.

Automation cannot prove that prose or code expresses the intended model. Agents and human reviewers must check semantic consistency, ambiguity and context. The repository deliberately does not scan all text for forbidden words.

Agentic primitives carry a small `primitive reference` comment naming their
governing ADRs and bounded contexts. The generated traceability index is
derived from those comments; it is not a second editable decision map and its
presence does not load complete ADRs into a model context.

## Sources

- [Eric Evans, *Domain-Driven Design Reference* (2015)](https://www.domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf): Bounded Context, Ubiquitous Language and Continuous Integration.
- [ADR-0001: Use MADR and GitHub Issues for architectural decisions](../decisions/0001-use-madr-for-architecture-decisions.md).
- [ADR-0002: Use plain language for human-agent communication](../decisions/0002-use-plain-language-for-human-agent-communication.md).
- [ADR-0003: Use context-scoped ubiquitous language](../decisions/0003-use-context-scoped-ubiquitous-language.md).
- [ADR-0004: Use trunk-based delivery with short-lived feature branches](../decisions/0004-use-trunk-based-delivery.md).
- [ADR-0005: Use Conventional Commits with Gitmoji](../decisions/0005-use-conventional-commits-with-gitmoji.md).
- [ADR-0006: Curate a human-readable changelog](../decisions/0006-curate-a-changelog.md).
- [ADR-0012: Use GitHub as the lifecycle control plane](../decisions/0012-use-github-as-the-lifecycle-control-plane.md).
- [ADR-0013: Derive ADR traceability from agentic primitives](../decisions/0013-derive-adr-traceability-from-agentic-primitives.md).
- [ADR-0015: Isolate resumable runner execution](../decisions/0015-isolate-resumable-runner-execution.md).
- [ADR-0016: Require structured pull request descriptions](../decisions/0016-require-structured-pull-request-descriptions.md).
- [ADR-0017: Use an explicit agent-invocation boundary for conversation-driven delivery](../decisions/0017-use-an-explicit-agent-invocation-boundary.md).
- [ADR-0018: Organization-wide Agentic Delivery control-plane distribution and versioning](../decisions/0018-organization-wide-agentic-delivery-control-plane-distribution-and-versioning.md).
- [ADR-0019: Canonicalize the orthogonal delivery-state field](../decisions/0019-canonicalize-delivery-state-field.md).
