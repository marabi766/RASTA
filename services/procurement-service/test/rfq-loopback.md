# RFQ discovery through the gateway

This opt-in suite renders the Persian discovery list and detail server pages in Node.
The web client talks over HTTP to the built gateway and the procurement Nest application.
Each run creates an ephemeral loopback issuer, RSA key pair, services and fixture data.
The same signed subject has different roles across organizations. The portal session,
Next redirect boundary and unrelated shell components are test doubles. The real gateway
and procurement guards, read projections and quotation command checks run in a child process.

Run in Bash from the repository root with installed workspace dependencies.
Rebuild the gateway after changing its sources. Generation requires no database.

```bash
pnpm --filter @rasta/sealing --filter '@rasta/api-gateway...' --workspace-concurrency=2 run build
(cd services/procurement-service && pnpm db:generate)
(cd apps/web && timeout --kill-after=20s 12m pnpm exec jest --runInBand --runTestsByPath src/test/procurement/rfq-loopback.integration.ts --testRegex='rfq-loopback\.integration\.ts$')
```

The test intercepts the supported selectors below the Prisma tenant extension.
It simulates invitation joins, locks and temporary idempotency claims. Redis rate limiting,
the database clock, Kafka and scheduled work use fixtures. A stale withdrawal must reach
revision checking one millisecond before close (409) and fail on the window at equality
and one millisecond later (422). A successful write fails the test. The RFQ stays
published across all three cases to isolate the clock check from the close sweeper.

## Local evidence

Base `6753f3eb08a4d6e7d78e5d02df21567f0c99f0bf`, 2026-12-16 UTC.
Prisma 6.19.3 generated locally. All seven focused runs exited 0, with 344 tests
in 20 suites, no skips and no coverage measurement. The loopback run passed 8/8
in 6.769 s. Reproduce the other six groups below in the same shell.

```bash
focused_jest() { timeout --kill-after=20s 12m pnpm exec jest --runInBand --runTestsByPath "$@"; }
(
  cd services/procurement-service || exit 1
  focused_jest src/quotation/quotation.spec.ts src/rfq/{early-rejection,key-provider,rfq-close.sweeper,rfq.state-machine,supplier-standing.client}.spec.ts # 104 passed, 9.313 s
  focused_jest src/shared/idempotency{,-replay-wait}.spec.ts src/prisma/tenant-scope.spec.ts # 41 passed, 5.687 s
  focused_jest src/demand/{aggregation-window.sweeper,demand.state-machine}.spec.ts # 32 passed, 2.334 s
  focused_jest src/access/access.spec.ts # 23 passed, 2.625 s
)
(cd packages/contracts && focused_jest src/events/procurement-{rfq,quotation}.spec.ts) # 21 passed, 1.771 s
(cd apps/web && focused_jest src/app/procurement/discovery/{routes,discovery}.spec.tsx src/server/{rfqs,demands,demand-commands.contract}.spec.ts) # 115 passed, 5.462 s
```

The quotation/RFQ group finished at 04:59:21 UTC. The final loopback run
finished before package checks started at 05:09:11 UTC. In procurement and web,
`pnpm typecheck` and `NEXT_TELEMETRY_DISABLED=1 CIRCLE_NODE_TOTAL=2 pnpm build`
exited 0 by 05:12:02 UTC. Procurement `pnpm lint` and focused ESLint passed.
The initial web package lint exited 134 at 05:12:12 UTC with
`Reached heap limit Allocation failed - JavaScript heap out of memory`.

Earlier fixture failures were corrected before the final run. Startup probing exposed
`participant.stop is not a function`. Four read assertions hit the disclosure guard
on the numeric substring. Two assertions then assumed the supplier API hid
`aggregationId` and expected 403 for foreign detail (received 404). Both projections
include the identifier, while the portal shows the link only to buyers. The wrong role
receives 403 on the supplier list. The web test now uses the approved credential
transport and keeps test token generation under `src/test`.

## Blocking finding outside RFQ

In apps/web, `NODE_OPTIONS=--max-old-space-size=3584 timeout --kill-after=20s 12m pnpm lint`
ran 05:12:24–05:14:07 UTC and exited 1 with 12 errors, 0 warnings on unchanged files.
The missing rule is `@next/next/no-sync-scripts` at src/app/layout.tsx:70.
Accessibility failures are in src/app/fleet-insights/FleetInsightsScreen.tsx (63, 74),
src/app/work-report/page.tsx (49, 56, 63) and src/ui/form/JalaliDateInput.tsx
(142, 195, 209, 223, 239, 241). Full web lint remains blocked.

## Pending evidence

`quotation.int-spec.ts` requires migrated PostgreSQL and a separate owner connection
for cleanup. This run cannot establish real locks, transaction rollback, audit or
outbox persistence, successful writes or committed replay. Browser login, cookie
switching and CSRF require a separate browser run. No production behavior changed.

## STATUS SELF-CHECK

| Item | Applies | Evidence                                                                          |
| ---- | ------- | --------------------------------------------------------------------------------- |
| 1    | Yes     | Deadline tests require specific refusals. Transport errors fail.                  |
| 2    | No      | No recovery flow or lost response retry.                                          |
| 3    | No      | No stored forms or queued commands.                                               |
| 4    | Yes     | Same key, actor and stale revision repeat the refusal. No stored success.         |
| 5    | No      | No concurrent insert path simulated.                                              |
| 6    | Yes     | Revision 2 against 1 before close reaches OPTIMISTIC_LOCK_FAILED.                 |
| 7    | Yes     | Wrong role and uninvited supplier denied at every deadline.                       |
| 8    | Yes     | Empty lists require null nextCursor. Direct IDs checked independently.            |
| 9    | Yes     | Supplier list denial distinguished from empty authorized list.                    |
| 10   | Yes     | Saved invitation context switched from ORG-B to ORG-C.                            |
| 11   | Yes     | Missing and tampered bearer rejected. Unsupported fixture operations throw.       |
| 12   | Yes     | Compare list, detail, HTML and refusal data against seeded quotation markers.     |
| 13   | Yes     | Second buyer, uninvited supplier and nonmember of an invited organization denied. |
| 14   | No      | No analytics or aggregate disclosure changes.                                     |
| 15   | No      | Fixture refuses domain writes and publishes no events.                            |
| 16   | No      | No new text input.                                                                |
| 17   | No      | No changes to length validation.                                                  |
| 18   | No      | Synthetic price is a string used for disclosure checks only.                      |
| 19   | No      | Existing Persian pages rendered without new copy.                                 |
| 20   | Yes     | Child disconnect closes both servers and the test checks clean exit.              |
| 21   | Yes     | Fresh ports, keys and in-memory records per run.                                  |
| 22   | No      | Test-only addition without a production fix.                                      |
