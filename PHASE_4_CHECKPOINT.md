# Phase 4 checkpoint — reviewer management and review

## Status

Phase 4 has a locally implemented reviewer-management foundation, but no
review-form, draft, or review-submission behavior has been implemented or
accepted. Product Phase 3's broad role-matrix and stakeholder acceptance
gates remain open. Native conference authorization remains separate from
legacy workspace behavior.

## Existing foundation

- The legacy schema has edition participants, author/evaluator roles,
  committee seniority, steering chair terms, assignments, bids, paper
  conflicts, and version-like review rows.
- Existing analytics and imports read the legacy workspace-scoped tables.
Migrations 021–022 and a native reviewer API add expiring reviewer invitations,
  acceptance/decline, chair-managed assignments and revocation, and assigned
  paper metadata/PDF access under native conference scope. There is no review
  submission or delegation API.
- Native Phase 3 has published editions/tracks, verified account identity,
  conference lead and assisting chairs, private native submissions, and
  account-bound conflicts.

Migrations 021–022 were applied only to disposable local test databases. The
full backend suite passed **394 tests, 0 failed, 0 skipped** against a fresh
disposable local PostgreSQL database with migrations 001–022. Focused
auth-context cases covered open-author access, valid/expired/mismatched
imported nominations, pinned correct/wrong factor, and active/revoked
chair/reviewer hints in mixed-role contexts. `npm run lint` and
`git diff --check` were clean. The revised authentication path now supports
one-time invitation activation and exact factor binding locally. These results
do not establish hosted Auth or stakeholder acceptance.

## Proposed first increment

Manual invitation and assignment management, conflict checks, and assigned
paper reads are implemented locally. Assignment matching, review submission,
delegation, notifications, and legacy-table writes are not included. Review
form versioning and visibility decisions are required before review drafts
and submissions can be implemented.

## Entry decisions still needed

- Invitation resend and broader appointment removal behavior.
- Whether reviewer availability, expertise, bids, and workload are visible
  to chairs, reviewers, authors, or other reviewers.
- Conflict declaration and resolution states, including possible conflicts.
- Review form versioning, draft ownership, save concurrency, and deadlines.
- Subreviewer approval, counting limits, visibility, and revocation behavior.
- Whether meta-reviewer or area-chair roles are required for the supported
  conference workflow.
- Representative conference size, concurrency, and response targets.

## Verification still required

- Permission matrix across direct API, UI, paper files, search, reports,
  and exports.
- Negative tests for cross-workspace, cross-edition, cross-track, revoked,
  expired, and conflicted access.
- Existing imported data and analytics preservation.
- Stakeholder demonstration and approval against agreed scenarios.
