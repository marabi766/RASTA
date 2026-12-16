# Purchase order policy authority

[ADR-070 §6](../../../../docs/adr/ADR-070-procurement-service-boundary-and-lifecycle.md)
and [PR 11–12](../../../../docs/adr/ADR-070-implementation-plan.md) separate policy activation
from approval of a particular purchase. The eight policy routes remain in the
[planned API](../../../../docs/api/procurement-service.planned.openapi.json).
No HTTP handler, worker or order issuer commits the decisions in this directory.

## Decisions available to procurement

- `PurchaseOrderPolicies` takes the actor and selected organization from verified request
  context. The store must supply trusted records, IDs, policy sequence and database time.
  Only `PolicyView` may be returned to a policy reader. Keep actor evidence private.
- Only a union admin in scope or a platform admin can draft for a buyer. The author's
  organization submits. Activation requires a platform admin distinct from both people.
  Replacing the active policy produces two changes for one buyer and workflow.
- Apply `listScope()` before counting or paging. Match the workflow and either an authorized
  author organization or an authorized governed organization, each equal to the selected
  organization. Only the platform queue spans organizations, limited to pending policies.
- The hierarchy client signs the union scope or the buyer itself for a platform author.
  A confirmed outside answer blocks use and lets reconciliation suspend a pending or active
  union policy. The provider's `Organization not found` 404 body must match the requested
  path and forwarded correlation ID. A returned correlation header must also agree.
  Missing or conflicting evidence, outages and denied service tokens result in
  `UPSTREAM_UNAVAILABLE` and leave the policy and its version untouched.
- The buyer's issuer can obtain an immutable copy of the active steps for a new approval
  round. Keep the policy sequence separate from the optimistic row version. Amount bounds
  are positive rial strings. Repeated authority pairs remain separate steps.

## Blockers to enabling PR 11

1. Organization-service must authorize procurement for `GET /v1/organizations/{id}`.
   Its provider tests must cover signed self and descendant lookups, foreign scope,
   and denial. Require the exact ID and hierarchy version on success.
2. Procurement needs durable policy and step storage, immutable evidence and a single
   active policy per buyer and workflow. Perform remote checks before the transaction.
   Lock that slot, compare the preflight records including the previous active row,
   fence changes by tenant, workflow, ID, state and version, and retire and activate
   atomically. Persist audit, idempotency outcome and outbox with the command.
3. Connect an idempotent organization move consumer and a reconciliation sweep (D-041).
   Use the event only to schedule checks. Re-read the hierarchy and guard against
   concurrent changes before recording suspension. Retry unavailable lookups.
4. Bind the eight routes with existing authentication, CSRF, object checks, validated
   DTOs, idempotency, refusal audit and API tests. Verify isolation, retry and concurrent
   replacement against storage before promoting the planned contract.

## Separate issuance gates

Require completed evaluation and a human choice of one qualified whole-order winner.
Bind independent approval to the RFQ version, quotation, rank, required justification,
matrix digest, exact sealed amount and policy snapshot. Check each step's live role,
organization, distinct person and conflicts. Before locking, verify supplier standing,
identity membership and audit receipt chain with their owners. Under lock, compare all
inputs and consume the approved request exactly once with issuance. Until those checks
and persistence exist, no policy result authorizes an order or financial effect.
