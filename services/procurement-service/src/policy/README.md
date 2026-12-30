# Purchase order policy authority

[ADR-070 §6](../../../../docs/adr/ADR-070-procurement-service-boundary-and-lifecycle.md)
and [PR 11–12](../../../../docs/adr/ADR-070-implementation-plan.md) separate policy activation
from approval of a particular purchase. The eight policy routes remain in the
[planned API](../../../../docs/api/procurement-service.planned.openapi.json).
Policy activation does not issue or approve a purchase order.

## Isolated HTTP execution

`IsolatedPolicyModule.register` composes the three GET routes with draft, submit,
approve, reject and retire commands. The caller supplies disposable storage, authentication,
configuration, logging and a local transport for the signed organization lookup.
The module starts no order approval flow or outbox relay. The HTTP tests use the
same in-memory rows for commands, scoped reads, idempotency, audit and outbox.
They cannot establish PostgreSQL locking, rollback or migration safety.

Keep the isolated module out of `AppModule`. Its `POLICY_STORAGE_READY` flag remains
false and no policy write controller is registered there. Keep the published API
unchanged until the activation checks below pass.

The organization list filters by workflow, permitted author or buyer and optional
status before fetching one extra row. Even a platform administrator selects an
organization for this list. The separate platform queue fixes the status to
`PENDING_PLATFORM_APPROVAL`. Both return only policy views and a nullable cursor.
Clients pass the cursor back unchanged. The buyer breaks ties between identical
policy IDs within a workflow. Detail returns 404 for zero or multiple visible
matches because its URL identifies only a policy ID.

## Decisions available to procurement

- `PurchaseOrderPolicies` takes the actor and selected organization from verified request
  context. The store must supply trusted records, IDs, policy sequence and database time.
  Only `PolicyView` may be returned to a policy reader. Keep actor evidence private.
- Only a union admin in scope or a platform admin can draft for a buyer. The author's
  organization submits. Approval and rejection require a platform admin distinct from
  both the author and the submitter. Rejection also requires a reason.
  Replacing the active policy produces two changes for one buyer and workflow.
- A union admin in the author organization or a platform admin can retire the active
  policy at its current row version. New approval rounds then fail with
  `APPROVAL_POLICY_REQUIRED` until another policy is active. Earlier snapshots keep their steps.
- Apply `listScope()` before counting or paging. Match the workflow and either an authorized
  author organization or an authorized governed organization, each equal to the selected
  organization. Only the platform queue spans organizations, limited to pending policies.
- The hierarchy client signs the union scope or the buyer itself for a platform author.
  A 200 must echo the forwarded correlation ID in `x-correlation-id`. The same buyer ID
  and hierarchy version can appear in answers to requests signed for different scopes.
  A confirmed outside answer blocks use and lets reconciliation suspend a pending or active
  union policy. The provider's `Organization not found` 404 body must match the requested
  path and forwarded correlation ID. A returned correlation header must also agree.
  Missing or conflicting evidence, outages and denied service tokens result in
  `UPSTREAM_UNAVAILABLE` and leave the policy and its version untouched.
- The buyer's issuer can obtain an immutable copy of the active steps for a new approval
  round. Keep the policy sequence separate from the optimistic row version. Amount bounds
  are positive rial strings. Repeated authority pairs remain separate steps.

## Internal writes and events

`PolicyCommands.execute` accepts a validated idempotency request and a draft, submission,
approval, rejection or retirement. The claim is scoped to the acting organization and
binds the actor and command. Replay checks current access and the original audit record.
Only the policy ID and resulting row version are returned. The separate `reconcile`
entry point requires a local system context for the buyer.

Remote checks precede the transaction. After locking the claim, the repository locks
the buyer and workflow with a PostgreSQL transaction advisory lock, including when
there is no active row. Under READ COMMITTED it compares the candidate and, for an
approval, the previous active row or its absence. New confirmations cannot regress
below the buyer's highest recorded hierarchy version, even after retirement. A newer
confirmation increments the row version. An identical confirmation writes nothing.
The draft stores ordered steps once as JSON with string rial bounds. Lifecycle updates
never rewrite these steps. The nullable active marker has a unique buyer/workflow index.

Every changed row appends audit evidence and enqueues `PURCHASE_ORDER_POLICY_CHANGED`
on `rasta.procurement.v1`, keyed by buyer. Its payload contains only `organizationId`,
`policyId`, `policyVersion`, `version`, `hierarchyVersion` and `status`. Replacement
records retirement before activation. Both changes and the command receipt commit
together. These events grant no authority to issue or pay.

## Reconciliation after organization moves (D-041)

The RFQ profile starts a scheduled worker only for buyers explicitly listed in
`PROCUREMENT_POLICY_RECONCILE_BUYERS` (comma-separated, empty by default). Keep
the list empty until the storage and service permissions below are approved.
For each enrolled buyer, pending and active union policies form the durable work
list. Each tick visits one buyer in rotation and reads one page in policy version
order. A pass ends at the highest eligible policy version seen at its start.
New submissions cannot indefinitely delay a retry. Restarting repeats the scan.

`PROCUREMENT_POLICY_RECONCILE_INTERVAL_MS` defaults to 5000 (500–300000).
`PROCUREMENT_POLICY_RECONCILE_BATCH_SIZE` defaults to 20 (1–100).
`PolicyReconciliation.handle` validates an organization move and requests at most
one extra page midway through an interval. An ancestor move may affect descendants
absent from the event. The event selects neither buyer nor hierarchy version.
Duplicate and reordered hints never reset progress. Periodic passes continue
without hints, including after a lost wake-up or unavailable hierarchy lookup.

Each check uses the buyer's system context and a fresh correlation ID. The command
re-reads hierarchy with the union's signed scope and compares the row under lock.
Temporary failures and conflicts defer the check to the next pass. Neither the
handler nor the sweep can approve a policy or issue an order.

## What isolated tests establish

- Organization-service admits signed `procurement-service` requests on
  `GET /v1/organizations/{id}`. The [provider contract](../../../organization-service/test/construction-hierarchy-contract.int-spec.ts)
  checks the signed organization, descendants, foreign and upward lookups, the
  correlation header and denial on unrelated routes. The [consumer tests](policy-hierarchy.client.spec.ts)
  check how the client handles incomplete or conflicting evidence.
- [Policy storage](../../prisma/migrations/20261217090000_approval_policy),
  [approval requests](../../prisma/migrations/20261219170000_purchase_order_approval_request)
  and [purchase order evidence](../../prisma/migrations/20261229150000_purchase_order_evidence)
  each include forward and reverse SQL. The [PostgreSQL tests](../../test/approval-policy.int-spec.ts)
  exercise tenant isolation, immutable terms, audit references, competing replacements
  and transaction rollback. Rehearse reversal in reverse dependency order on a
  disposable, empty database, using one transaction per reverse script. Reapply the
  migrations and compare the schema. Preserve all history when a reversal is refused.

## Activation checks for PR 11

1. Verify the signed lookup between deployed services and confirm the buyer ID,
   hierarchy version and correlation ID. Confirm the storage rollout and recovery
   plan with the owner before enrolling any buyer.
2. Register and authorize the RUN-006 group, topic, dead-letter topic and monitoring
   before binding an `EventConsumer` on `rasta.organization.v1` to
   `PolicyReconciliation.handle`. Verify delivery, replay and recovery independently
   of the scheduled sweep.
3. Check all five commands (including retirement) and three reads against the
   planned contract before registering them in `AppModule`. Verify authentication,
   CSRF, object checks, DTO validation, idempotency, refusal audit, isolation,
   retries and concurrent replacement over HTTP with PostgreSQL.

## Separate issuance gates

The [isolated approval module](../purchase-order/isolated-approval.module.ts) exercises
the purchase order flow separately. Require completed evaluation and a human choice
of one qualified whole-order winner. Bind independent approval to the RFQ version,
quotation, rank, required justification, matrix digest, exact sealed amount and
policy snapshot. Check each step's live role, organization, distinct person and
conflicts. Before locking, verify supplier standing, identity membership and audit
receipts with their owners. Under lock, compare all inputs and consume the
approved request exactly once with issuance. A policy decision alone cannot
authorize an order or financial effect.
