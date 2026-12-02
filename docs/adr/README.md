# Architecture Decision Records (ADRs)

We record architecture decisions for the supabase CLI using the MADR (Markdown Any Decision Records) format.

## What is an ADR?

An Architecture Decision Record (ADR) captures important architectural decisions along with their context and consequences.

Each ADR describes:

- **What decision was made** — the technical choice
- **Why it was made** — the problem and rationale
- **What trade-offs were accepted** — the consequences
- **What alternatives were considered** — why others didn't work

ADRs are concise (1-2 pages), version-controlled in Git, and used for onboarding and decision continuity.

## Why we use ADRs

For a CLI serving as the entry point to Supabase, architectural decisions affect developer experience, performance, testing strategy, observability, and error handling — for both human and LLM consumers. Recording these decisions prevents repeated debates and makes trade-offs explicit.

## File naming and status

**Naming convention**: `NNNN-short-title.md`

**Status lifecycle**:

```
proposed → accepted → deprecated / superseded by [NNNN]
```

## How to create a new ADR

1. Assign the next number (e.g., `0002-*`)
2. Use the MADR template below
3. Set status to `proposed`
4. Open a PR for team review
5. Update status to `accepted` once consensus is reached

When an ADR becomes outdated, mark it as `deprecated` or reference the superseding ADR.

## ADR index

| ID   | Title                                                                                                          | Status     |
| ---- | -------------------------------------------------------------------------------------------------------------- | ---------- |
| 0000 | [Use ADR to Record Decisions](0000-use-adr-to-record-decisions.md)                                             | accepted   |
| 0001 | [CLI DX Architecture: The 7 Pillars](0001-cli-dx-architecture-pillars.md)                                      | accepted   |
| 0002 | [CLI Product Metrics](0002-cli-product-metrics.md)                                                             | accepted   |
| 0003 | [Self-Documenting CLI & Documentation Strategy](0003-self-documenting-cli.md)                                  | accepted   |
| 0004 | [CLI Design Goals & Development Workflows](0004-cli-design-goals-and-workflows.md)                             | accepted   |
| 0005 | [OpenAPI-Driven Code Generation for CRUD Commands](0005-openapi-driven-code-generation.md)                     | proposed   |
| 0006 | [Environment Management & Variable Resolution](0006-environment-management.md)                                 | proposed   |
| 0007 | [Real-time Progress in Command Handlers](0007-realtime-progress-in-command-handlers.md)                        | proposed   |
| 0008 | [Authentication & Token Management](0008-authentication-and-token-management.md)                               | proposed   |
| 0009 | [Configuration Schema & Validation](0009-configuration-schema-and-validation.md)                               | proposed   |
| 0011 | [CLI Release & Distribution Strategy](0011-cli-release-and-distribution-strategy.md)                           | accepted   |
| 0013 | [Live E2E Tests Bypass the Replay Server](0013-live-e2e-bypasses-replay-server.md)                             | accepted   |
| 0014 | [macOS Code Signing & Notarization](0014-macos-code-signing-and-notarization.md)                               | accepted   |
| 0015 | [Managed Stack Contract Fixtures](0015-managed-stack-contract-fixtures.md)                                     | superseded |
| 0016 | [Legacy Port Completion and Go CLI Authority Scope](0016-legacy-port-completion-and-go-cli-authority-scope.md) | superseded |
| 0017 | [Simplified Managed Stack Architecture](0017-simplified-managed-stack-architecture.md)                         | superseded |
| 0018 | [Sparse Config Subtraction](0018-sparse-config-subtraction.md)                                                 | proposed   |
| 0019 | [Raw API-Response Passthrough on API-Sourced Config](0019-config-api-response-passthrough.md)                  | accepted   |
| 0020 | [Config Naming Vocabulary](0020-config-naming-vocabulary.md)                                                   | accepted   |
| 0021 | [ProjectConfig Convergence Semantics](0021-projectconfig-convergence-semantics.md)                             | accepted   |
| 0022 | [Config Diff Classification and Managed Surface](0022-config-diff-classification-and-managed-surface.md)       | accepted   |
| 0023 | [Config Pull Write Strategy and Scope Resolution](0023-config-pull-write-strategy-and-scope-resolution.md)     | accepted   |
| 0024 | [Top-Level `pull` Orchestration](0024-top-level-pull-orchestration.md)                                         | accepted   |
| 0025 | [Ephemeral Postgres for Schema Tooling](0025-ephemeral-postgres-for-schema-tooling.md)                         | superseded |
| 0026 | [Slim Image and Native Artifact Mirrors](0026-slim-artifact-mirrors.md)                                        | proposed   |
| 0027 | [CLI Tracing Conventions](0027-cli-tracing-conventions.md)                                                     | proposed   |
| 0028 | [Release Branches and Maintenance Lines](0028-release-branches-and-maintenance-lines.md)                       | accepted   |
| 0029 | [Native Postgres Privilege Step-Down](0029-native-postgres-privilege-step-down.md)                             | proposed   |
| 0030 | [Hotfix Releases](0030-hotfix-releases.md)                                                                     | accepted   |
| 0031 | [Go CLI Removal](0031-go-cli-removal.md)                                                                       | accepted   |
| 0032 | [Config Value Precedence](0032-config-value-precedence.md)                                                     | proposed   |
| 0033 | [Target Selection and Hosted-Mutation Consent](0033-target-selection-and-hosted-mutation-consent.md)           | proposed   |
| 0034 | [Config Diagnostics Print No Source Text](0034-config-diagnostics-print-no-source-text.md)                     | accepted   |
| 0035 | [Config Entry-Point Pairing](0035-config-entry-point-pairing.md)                                               | accepted   |
| 0036 | [A Shared Execution Layer for CLI Commands](0036-a-shared-execution-layer-for-cli-commands.md)                 | proposed   |

## Template

```markdown
# NNNN. Title

**Status**: proposed
**Date**: YYYY-MM-DD

## Problem Statement

What problem are we trying to solve? Provide context about why this decision matters.

## Decision

What is the decision? State it clearly and concisely.

## Rationale

Why did we choose this approach?

## Consequences

### Positive

- Benefit 1

### Negative

- Trade-off 1

## Alternatives Considered

1. **Alternative A**: Why we didn't choose this

## Related Decisions

- ADR NNNN: Related decision

## See Also

- External link or reference
```

> **Note**: Additional sections (Implementation Notes, Open Questions, Verification Checklist) may be added as needed.
