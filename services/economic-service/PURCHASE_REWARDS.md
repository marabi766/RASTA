# Order completion and purchase points

This worker is off by default. It requires both `parts` and `rewards` in the same province.
Set `MARKETPLACE_SERVICE_URL` to the trusted internal marketplace origin, with no user info, query or fragment.
The owner must serve the signed, buyer-scoped purchase evidence route. Apply the generated broker policy
and topic limits before enabling the dedicated `economic-service.purchase-reward` group.

- `ECONOMIC_PURCHASE_REWARD_MODE=OFF` leaves the group unsubscribed.
- `RESERVE` freezes the decision and consumes cap space without posting spendable points.
  Use an isolated tenant for rehearsals. Switching modes does not backfill frozen decisions.
- `POINTS` posts only eligible non-monetary grants within the reservation transaction.
  This requires an approved active points rule and status history effective at completion,
  and a configured evaluation cutover. New drafts remain inactive. No wallet postings are enabled.

A new group reads retained marketplace events from the beginning. Review the cutover and retained
orders before enabling it. An order completed before cutover requires separate backfill review.
The event is only a signal. The marketplace receipt establishes the purchaser. A matching settled
transaction, exact IRR amounts, no open dispute or outstanding return, and period caps are required.
Duplicate source keys do not pay twice, even if the delivery ID changes. A successful grant creates
the corresponding balance update and REWARD_GRANTED outbox event atomically.

Monitor consumer lag and the economic dead-letter topic. Resolve missing or conflicting evidence
and review the source before retrying. To pause new evaluations set the mode to OFF and drain
the worker. Do not clear offsets, erase evaluations or automatically convert reservations to grants.
Subsequent returns and cash compensation require separate reconciliation.
