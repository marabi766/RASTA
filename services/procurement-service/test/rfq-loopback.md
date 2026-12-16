# RFQ discovery through the gateway

This opt-in suite renders the Persian discovery list and detail server pages in Node.
The web client talks over HTTP to the built gateway and the procurement Nest application.
Each run creates an ephemeral loopback issuer, RSA key pair, services and fixture data.
The same signed subject has different roles across organizations. A bare detail link
passes through the Persian login page, login handler, local PKCE exchange, callback
and encrypted session reader. Next cookie delivery, redirects and unrelated shell
components are test doubles. Each organization change starts a fresh sign-in.
The real gateway and procurement guards, read projections and quotation command
checks run in a child process.

## Profile coverage

The loopback supplies both procurement and RFQ capabilities on the server environment
fixture. The web discovery route tests also exercise an aggregation-only profile.
Bare discovery then opens the organization's windows. Explicit buyer and supplier
views and direct RFQ detail requests return 404 before any gateway call. An issued
window keeps its status while its RFQ identifier and link stay hidden on the list,
the window page and the linked demand page.

**Integration blocker.** This branch lacks the coordinator's profile changes
(`4065b44`, `4c393b7`). The provisional `server/rfq-capability.ts` binding expects
validated server capabilities for both `procurement` and `rfq`. Without that binding
RFQ remains disabled. Verify the coordinator's actual export and exercise both
profiles without the environment fixture before accepting the combined build.

## Running locally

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

The test observes serialized responses, headers and request URLs at both HTTP hops
before the portal can filter data. It checks rendered HTML, login redirects, error
envelopes, web console calls and both child output streams for seeded price, answer
and ciphertext markers. Both services must emit logs. The public withdrawal path
contains `quotations`, so errors may echo that route but never a quotations field.
Observations stay in memory. No request headers are copied into the observations.

## Local evidence

Tested code `4f3b6ced2f07974f625699e24fc4e33de0b1643d`,
tree `730c49be67df5c82e8de685b0021fe7614e10479`, on clean base
`6e7408e7f400671645346375717d925eb6da00f7` in the isolated provincial fork.
The code commit changed only `apps/web/src/test/procurement/rfq-loopback.integration.ts`
(+195/−35) and `services/procurement-service/test/rfq-loopback.ts` (+32/−2).
No untracked files. The following documentation commit records these results only.

All times are UTC on 2026-12-16. The four final Jest runs passed 345 tests in
20 suites with zero skips. Coverage was not measured. This table records the
terminal summaries. Raw logs and synthetic HTTP payloads were not saved.

| Check                       | Start–end         | Exit | Result                       |
| --------------------------- | ----------------- | ---- | ---------------------------- |
| Gateway build               | 05:19:34–05:19:39 | 0    | Compiled                     |
| Web loopback                | 05:24:55–05:25:04 | 0    | 9/9, 1 suite, 6.987 s        |
| ESLint on both test files   | 05:24:56–05:25:10 | 0    | Clean                        |
| Web typecheck               | 05:26:10–05:26:24 | 0    | Clean                        |
| Procurement typecheck       | 05:26:11–05:26:37 | 0    | Clean                        |
| Procurement Jest            | 05:26:35–05:26:54 | 0    | 200/200, 12 suites, 15.868 s |
| Web Jest                    | 05:26:37–05:26:50 | 0    | 115/115, 5 suites, 9.593 s   |
| Event contracts             | 05:27:00–05:27:02 | 0    | 21/21, 2 suites, 0.798 s     |
| Web build                   | 05:27:01–05:28:35 | 0    | Compiled                     |
| Procurement build           | 05:27:05–05:27:12 | 0    | Prisma 6.19.3 and TypeScript |
| Prettier on both test files | 05:27:17–05:27:19 | 0    | Clean                        |
| Procurement lint            | 05:27:48–05:28:11 | 0    | Clean                        |

Commands below use the installed offline workspace, generated client and same
loopback command shown above. Run from the repository root in Bash.

```bash
export COREPACK_ENABLE_NETWORK=0 npm_config_offline=true
bounded() { timeout --kill-after=20s 12m "$@"; }
focused_jest() { bounded pnpm exec jest --runInBand --runTestsByPath "$@"; }
bounded pnpm --filter @rasta/api-gateway run build
(cd apps/web && focused_jest src/test/procurement/rfq-loopback.integration.ts --testRegex='rfq-loopback\.integration\.ts$')
files=(apps/web/src/test/procurement/rfq-loopback.integration.ts services/procurement-service/test/rfq-loopback.ts)
bounded pnpm exec eslint "${files[@]}"
(cd apps/web && bounded pnpm typecheck)
(cd services/procurement-service && bounded pnpm typecheck)
(cd services/procurement-service && focused_jest src/quotation/quotation.spec.ts src/rfq/{early-rejection,key-provider,rfq-close.sweeper,rfq.state-machine,supplier-standing.client}.spec.ts src/shared/idempotency{,-replay-wait}.spec.ts src/prisma/tenant-scope.spec.ts src/demand/{aggregation-window.sweeper,demand.state-machine}.spec.ts src/access/access.spec.ts)
(cd apps/web && focused_jest src/app/procurement/discovery/{routes,discovery}.spec.tsx src/server/{rfqs,demands,demand-commands.contract}.spec.ts)
(cd packages/contracts && focused_jest src/events/procurement-{rfq,quotation}.spec.ts)
(cd apps/web && bounded env NEXT_TELEMETRY_DISABLED=1 CIRCLE_NODE_TOTAL=2 pnpm build)
(cd services/procurement-service && bounded env NEXT_TELEMETRY_DISABLED=1 CIRCLE_NODE_TOTAL=2 pnpm build)
bounded pnpm exec prettier --check "${files[@]}"
(cd services/procurement-service && bounded pnpm lint)
```

Two earlier loopback attempts on intermediate edits exited 1. At 05:23:06–05:23:20
Jest reported `Exceeded timeout of 5000 ms for a hook.` during teardown. The test
now awaits child exit and stream completion separately. At 05:23:52–05:24:00
`expectNotDisclosed` matched `quotations` in the withdrawal error path. The field
and value checks above distinguish this public path from quotation content.
Neither attempt counts as a pass.

### Security review

The buyer sees the invitation list in the API. The invited supplier receives the
foreign RFQ without invitees. Both projections include `aggregationId`. Only the
buyer page renders the aggregation link. An old buyer context gives the invited
supplier only its own view. Switching to an uninvited supplier or another buyer
conceals the detail. Missing or tampered tokens return 401, a nonmember request
returns 403, and a wrong role receives 403 on the supplier list. Each deadline
probe repeats the invited refusal with the same idempotency key. No seeded
quotation values surfaced in the checked channels. No financial operation ran.

## Blocking finding outside RFQ

The base revision recorded the following package-wide lint failure. This run
checked both changed files and did not rerun full web lint.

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
switching and CSRF require a separate browser run. Independent review, the combined
journey check and required CI gates remain pending. No production behavior changed.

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
| 10   | Yes     | Fresh sessions switch B to C and A to B or E with saved context.                  |
| 11   | Yes     | Missing and tampered bearer rejected. Unsupported fixture operations throw.       |
| 12   | Yes     | Inspect HTML, both HTTP hops, redirects, refusal data and logs for seeded values. |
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
