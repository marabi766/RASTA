# Order completion and purchase points

This worker is off by default. It requires both `parts` and `rewards` in the same province.
Set `MARKETPLACE_SERVICE_URL` to the trusted internal marketplace origin, with no user info, query or fragment.
The owner must serve the signed, buyer-scoped purchase evidence route. Apply the generated broker policy
and topic limits before enabling the dedicated `economic-service.purchase-reward` group.

- `ECONOMIC_PURCHASE_REWARD_MODE=OFF` leaves the group unsubscribed.
- `RESERVE` freezes the decision and consumes cap space without posting spendable points.
  Use an isolated tenant for rehearsals. Switching modes does not backfill frozen decisions.
- `POINTS` is accepted for configuration compatibility. The order-completion worker currently follows
  the same reservation path as `RESERVE`. Its `purchasePostingAvailable` flag remains false.
  The worker needs an approved points rule, history effective at completion and an evaluation cutover
  to reserve eligible points. New drafts remain inactive.

A new group reads retained marketplace events from the beginning. Review the cutover and retained
orders before enabling it. An order completed before cutover requires separate backfill review.
The event is only a signal. The marketplace receipt establishes the purchaser. A matching settled
transaction, exact IRR amounts, no open dispute or outstanding return, and period caps are required.
Replaying an order with a different delivery ID keeps the first evaluation. A reservation produces
no grant, spendable points, wallet credit or `REWARD_GRANTED` event. The completion worker alone
cannot establish the final refund outcome.

Keep prior grants separate from reservations. Settlement reconciliation can offset confirmed prior
grants using evidence of an applied reversal. Record compensation and its audit in the same transaction.
Replaying the reversal must leave the balance unchanged. The offline purchase simulation in
`scripts/province-purchase-flow.test.mjs` exercises an isolated posting and its reversal across
restart. It does not enable live grants or convert existing reservations.

Monitor consumer lag and the economic dead-letter topic. Resolve missing or conflicting evidence
and review the source before retrying. To pause new evaluations set the mode to OFF and drain
the worker. Do not clear offsets, erase evaluations or automatically convert reservations to grants.
Subsequent returns and cash compensation require separate reconciliation.
