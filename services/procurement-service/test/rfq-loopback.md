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

Each loopback child receives an explicit synthetic `RASTA_PROVINCE_PROFILE`.
The web process reads the same JSON without injecting grants into `webServerEnv()`.
Both fixtures use `provinceId: "test"`. Their `modules` arrays are
`["procurement", "rfq"]` and `["procurement"]`. The child checks that the
procurement configuration parsed successfully before serving requests.
Gateway enforcement always runs from the local build.
The web discovery route tests also exercise an aggregation-only profile.
Bare discovery then opens the organization's windows for demand readers. Explicit buyer and supplier
views and direct RFQ detail requests return 404 before session lookup or any gateway call. An issued
window keeps its status while its RFQ identifier and link stay hidden on the list,
the window page and the linked demand page.

The pinned session determines the visible tabs and the first permitted read.
Demand readers can see windows and buyer RFQs. Issuers can see buyer RFQs and
suppliers can see invitations when RFQ is enabled. Auditor and system administrator
roles exclude discovery even with a second grant. Switching organizations drops the
old tab and cursor. The service still checks object access and invitations.

The web route suite passes `WEB_PROCUREMENT_DEMAND_ROLES` through the server
environment parser. The provisional RFQ policy mirrors the service's comma-separated
`PROCUREMENT_RFQ_ISSUER_ROLES` and `PROCUREMENT_SUPPLIER_ROLES` with
`WEB_PROCUREMENT_RFQ_ISSUER_ROLES` and `WEB_PROCUREMENT_SUPPLIER_ROLES`.
Unset values default to `ORGANIZATION_ADMIN` and `SUPPLIER` respectively.
Overrides replace the defaults. An empty list, unknown role or excluded role
disables both RFQ views and closing while preserving authorized aggregation reads.
Keep each web setting aligned with its service counterpart.

The RFQ server tests supply the issuer, supplier and aggregation settings role
arrays through a synthetic `webServerEnv()` snapshot. Once any of these grants
is present, missing or invalid grants stay disabled even if process values
would grant access. A supplier grant for `UNION_ADMIN` permits invitation
discovery but never quotation access in that organization (ADR-066).
The demand-only web schema still needs the provisional role reader. Verify the
real grant schema and profile loader together when integrating Core.

A synthetic token grants a configured demand role in A and a configured supplier
role in B. The suite checks both list and detail organization headers, stale
links and cursors, and the Persian demand links with RFQ enabled and disabled.
Replaced grants, lost membership and excluded roles prevent protected reads.
The close action rechecks the issuer grant even for an already signed form.

The portal, procurement service and rewards share the profile schema in
`packages/contracts/src/common/procurement-profile.ts`. It preserves opaque
IDs such as `region:01` and `ناحیه:۰۱` verbatim. Empty IDs, whitespace, controls,
format characters and unpaired surrogates invalidate the profile. Each of the
two required keys must occur exactly once, including equivalent JSON escapes.
Duplicate keys disable discovery, RFQ routes, window and RFQ workers, and rewards
regardless of their order. The selection
must contain at least one known module and no duplicates or unknown modules.
`rfq` requires `procurement`. `return-shipments` requires both `parts` and
`inventory`. Missing dependencies invalidate the entire selection.

Only a valid selection containing both `procurement` and `rfq` enables RFQ
links and automatic closure. Historical windows retain their stored links
for re-enablement. Closing still requires a separate issuer check.

**Integration blocker.** The pinned core loader is absent from this clone.
Check all fixtures in
`packages/contracts/src/common/__tests__/procurement-profiles.json` against
that loader on the combined branch. Pass each `duplicateKeys` string verbatim
so the loader sees the original keys. Rebuild the gateway and repeat both journeys.

## Running locally

Run in Bash from the repository root with installed workspace dependencies.
Use the installed generated procurement client. Rebuild the gateway after changing its sources.

```bash
export COREPACK_ENABLE_NETWORK=0 npm_config_offline=true
timeout --kill-after=20s 12m pnpm --filter @rasta/sealing --filter '@rasta/api-gateway...' --workspace-concurrency=2 run build
(cd apps/web && timeout --kill-after=20s 12m pnpm exec jest --runInBand --runTestsByPath src/test/procurement/rfq-loopback.integration.ts --testRegex='rfq-loopback\.integration\.ts$' --verbose)
```

The test intercepts the supported selectors below the Prisma tenant extension.
It simulates invitation joins, locks and temporary idempotency claims. Redis rate limiting,
the database clock, supplier standing, Kafka and scheduled work use fixtures. Only the
invited supplier with the supplier role can obtain a standing response. Stale submissions
and withdrawals must reach revision checking one millisecond before close (409)
and fail on the window at equality
and one millisecond later (422). A successful write fails the test. The RFQ stays
published across all three cases to isolate the clock check from the close sweeper.

The test observes serialized responses, headers and request URLs at both HTTP hops
before the portal can filter data. It checks rendered HTML, login redirects, error
envelopes, web console calls and both child output streams for synthetic prices,
line totals, answers, notes and ciphertext markers. Both services must emit logs.
The quotation routes contain `quotations`, so errors may echo the route but never a quotations field.
Observations stay in memory. No request headers are copied into the observations.

## Blocking finding on the local gateway

**Evidence: executed. Acceptance blocked.** With RFQ disabled, the rebuilt
gateway forwarded all 12 authenticated API probes to procurement. Expect 12
gateway refusals (403) and zero procurement arrivals. Three lists and two
authorized details returned 200. Another buyer and an uninvited supplier got
404 for detail. Stale submission and withdrawal returned 409. Issuance under
`/v1/aggregations/AGG-2/rfq`, close and cancel returned 403 downstream.
This checkout has no gateway changes since `cf41c6b` and no province profile
loader in the gateway or shared packages. Rebuild with the integrated core
and repeat both profiles before acceptance.

**STATUS SELF-CHECK** All 17 enabled cases passed, including invitations,
organization changes, role refusals and deadline boundaries. Sealed data checks
passed. Anonymous, buyer, invited and uninvited disabled page checks passed
without gateway traffic. Adversarial review found that a downstream role
refusal can satisfy a status-only check. Independent entry counters include
aborted requests at each hop and are checked after draining the child. Enabled
probes exercise both counters. The simulated lock matches organization and RFQ
ID together. Only refusal paths exercise writes. No gateway changes.

## Module profile test evidence

Code `ad0fdfb25c26bffc7a6415aaff7599510cc8fc38`, tree
`4e7ebdc97bbf22e2b71845732ece691bf3507860`, from clean
`e902f313255fadb409caa722b4dc382fc9c6b77d`. The web and procurement changes
cover 13 files (+122/-81). This record follows separately. UTC on 2026-12-16.

| Check                 | UTC finish | Exit | Result                                                                     |
| --------------------- | ---------- | ---- | -------------------------------------------------------------------------- |
| Loopback              | 07:37:43   | 1    | 24 passed, 9 failed. Teardown expected 0 procurement arrivals, received 12 |
| Web                   | 07:38:10   | 0    | 314/314                                                                    |
| Web typecheck         | 07:38:18   | 0    | Clean                                                                      |
| Procurement           | 07:38:26   | 0    | 162/162                                                                    |
| Procurement typecheck | 07:38:41   | 0    | Clean                                                                      |
| ESLint                | 07:38:56   | 1    | 4 errors and 4 warnings in two web tests                                   |
| Updated web tests     | 07:39:46   | 0    | 105/105 subset after transport and type fixes                              |
| Web typecheck         | 07:39:52   | 0    | Clean                                                                      |
| ESLint                | 07:40:01   | 0    | Both corrected files                                                       |
| Procurement compile   | 07:40:09   | 0    | Installed Prisma client                                                    |

The local gateway build passed. Loopback used the command under Running locally.
The three downstream 403 responses count toward Jest passes but none of the
12 probes were refused at the gateway. No timeouts or skips. Combined verification,
real infrastructure, full workspace gates and coverage remain unverified.

```bash
bounded() { timeout --kill-after=20s 12m "$@"; }
bounded pnpm --filter @rasta/api-gateway run build
(cd apps/web && bounded pnpm exec jest --runInBand --runTestsByPath src/server/demands.spec.ts src/server/rfqs.spec.ts 'src/app/procurement/demands/[id]/withdraw-actions.spec.tsx' 'src/app/procurement/discovery/[id]/close-actions.spec.tsx' src/app/procurement/discovery/routes.spec.tsx src/app/procurement/discovery/discovery.spec.tsx src/app/procurement/demands/demands.spec.tsx src/app/procurement/demands/demand-actions.spec.ts)
(cd services/procurement-service && bounded pnpm exec jest --runInBand --runTestsByPath src/config/env.spec.ts src/demand/aggregation-read.spec.ts src/demand/demand.state-machine.spec.ts src/rfq/early-rejection.spec.ts src/rfq/rfq.state-machine.spec.ts)
(cd apps/web && bounded pnpm exec jest --runInBand --runTestsByPath 'src/app/procurement/demands/[id]/withdraw-actions.spec.tsx' src/app/procurement/discovery/routes.spec.tsx)
(cd apps/web && bounded pnpm run typecheck)
(cd services/procurement-service && bounded pnpm run typecheck && bounded pnpm exec tsc -p tsconfig.json)
mapfile -t files < <(git diff --name-only e902f31 ad0fdfb)
bounded pnpm exec eslint "${files[@]}"
```

## Two-hop test evidence

Tested `5029f1d0c1e7638ad4afdd34fdf36d1b4cdbb8b3`, tree
`59f921cc27ebc9c55e66fc0caa64a2fab5aa83f8`, against clean base
`1450b4ab7b2ac96813c631fe7b1af21822d175ee`. The web loopback changed
+96/-34 lines and the procurement fixture +6/-1. No untracked files.
This record follows separately. Times below are UTC on 2026-12-16.

| Check                 | UTC finish | Exit | Result                                                 |
| --------------------- | ---------- | ---- | ------------------------------------------------------ |
| Gateway build         | 06:38:52   | 0    | 8 packages                                             |
| Initial loopback      | 06:42:47   | 1    | 19 passed, 11 failed, missing fixture lock fixed       |
| ESLint                | 06:44:13   | 0    | Both test files                                        |
| Procurement           | 06:44:20   | 0    | 183/183                                                |
| Final loopback        | 06:44:29   | 1    | 24 passed, 9 failed, teardown received 12 instead of 0 |
| Web                   | 06:44:31   | 0    | 175/175                                                |
| Web typecheck         | 06:44:41   | 0    | Clean                                                  |
| Contracts             | 06:44:42   | 0    | 21/21                                                  |
| Gateway proxy         | 06:44:47   | 0    | 12/12                                                  |
| Procurement typecheck | 06:44:53   | 0    | Clean                                                  |
| Gateway typecheck     | 06:45:01   | 0    | Clean                                                  |

Build and loopback used the commands under Running locally. The remaining
commands match the earlier profile checks below with both procurement groups
in one invocation and the runbook included in the format check.

```bash
(cd services/procurement-service && focused_jest src/access/access.spec.ts src/quotation/quotation.spec.ts src/rfq/{early-rejection,rfq-close.sweeper,rfq.state-machine}.spec.ts src/prisma/tenant-scope.spec.ts src/shared/{idempotency,refusal,body-parser}.spec.ts src/demand/{aggregation-window.sweeper,demand.state-machine}.spec.ts)
bounded pnpm exec prettier --check "${files[@]}" services/procurement-service/test/rfq-loopback.md
```

No skips or timeouts. Coverage unmeasured. Only terminal summaries retained.
Independent review, real infrastructure and integrated CI evidence remain pending.

## Earlier profile test evidence

Tested `7c090dcb015e201528fb88bb68163fbe49f305e9`, tree
`87863aa915f60271d830603e7a165ced7697cdf5`, against clean base
`8df329f1f85c49a9ba409edea116d6f0fd048c66`. The two files in `files` below
changed by +157/−43 and +13/−2 respectively. No untracked files. This record
follows separately. On 2026-12-16 UTC, 18 focused suites passed (380 tests).
The loopback added 15 passes and 9 failures plus the zero-arrival assertion
failure in teardown. No skips or timeouts. Coverage unmeasured. Only terminal
summaries retained. Earlier runs of the same suite are excluded from totals.

| Check                       | Start–end UTC     | Exit | Result                                   |
| --------------------------- | ----------------- | ---- | ---------------------------------------- |
| Local gateway build         | 05:56:51–05:57:08 | 0    | 8 packages                               |
| Procurement checks          | 05:57:50–05:57:59 | 0    | 99/99                                    |
| Web checks                  | 05:58:11–05:58:18 | 0    | 164/164                                  |
| Gateway typecheck           | 06:01:46–06:01:58 | 0    | Clean                                    |
| Contracts                   | 06:02:27–06:02:33 | 0    | 21/21                                    |
| Gateway proxy               | 06:02:34–06:02:44 | 0    | 12/12                                    |
| Initial format and lint     | 06:03:04–06:03:18 | 1    | Web 36:32 consistent-type-imports, fixed |
| State machines and sweepers | 06:03:10–06:03:16 | 0    | 84/84                                    |
| Final loopback              | 06:04:46–06:04:56 | 1    | 15/24, 9 upstream arrivals               |
| Final format and lint       | 06:04:51–06:05:04 | 0    | Both test files                          |
| Web typecheck               | 06:05:55–06:06:06 | 0    | Clean                                    |
| Procurement typecheck       | 06:05:56–06:06:13 | 0    | Clean                                    |

Build and loopback commands appear above. The final output filter used Bash
`pipefail` to preserve Jest failures. Additional commands use the `bounded`,
`focused_jest` and `files` definitions under Earlier local evidence.

```bash
(cd services/procurement-service && focused_jest src/access/access.spec.ts src/quotation/quotation.spec.ts src/rfq/early-rejection.spec.ts src/prisma/tenant-scope.spec.ts src/shared/{idempotency,refusal,body-parser}.spec.ts)
(cd apps/web && focused_jest src/app/procurement/discovery/{discovery,routes}.spec.tsx src/server/{rfqs,gateway}.spec.ts)
(cd packages/contracts && focused_jest src/events/procurement-{quotation,rfq}.spec.ts)
(cd services/api-gateway && focused_jest src/proxy/proxy.service.spec.ts)
(cd services/procurement-service && focused_jest src/demand/{aggregation-window.sweeper,demand.state-machine}.spec.ts src/rfq/{rfq-close.sweeper,rfq.state-machine}.spec.ts)
bounded pnpm exec prettier --check "${files[@]}" && bounded pnpm exec eslint "${files[@]}" --max-warnings=0
(cd services/api-gateway && bounded pnpm run typecheck)
(cd apps/web && bounded pnpm run typecheck)
(cd services/procurement-service && bounded pnpm run typecheck)
```

## Earlier submission refusal evidence

Tested `c0e29ec91b4f01ab59bc969db9943f82602e5c4a`, tree
`928795f1ee056fbcd8e14c3196554a562de56f0f`, against clean local base
`f83054062242705e3962aa2a66c2ef1420f638b2`. Only the web loopback (+90/−37)
and procurement fixture (+15) changed. No untracked files. This record follows
in a documentation commit. The adversarial diff review used that local base because
`origin/main` was unavailable in the isolated clone.

On 2026-12-16 UTC, 684 focused tests passed across 29 suites. No failures, skips
or timeouts in these Jest runs. Coverage was not measured. The unaffected suites
ran before the fixture edits. Counts exclude the nine baseline cases and an
intermediate 14-case run. Only terminal summaries are retained.

| Check                         | Start–end UTC     | Exit | Result                                                           |
| ----------------------------- | ----------------- | ---- | ---------------------------------------------------------------- |
| Gateway build                 | 05:40:01–05:40:05 | 0    | Compiled                                                         |
| Gateway Jest                  | 05:40:50–05:41:04 | 0    | 171/171, 6 suites                                                |
| Procurement Jest              | 05:40:59–05:41:18 | 0    | 192/192, 12 suites                                               |
| Web Jest                      | 05:41:18–05:41:36 | 0    | 286/286, 8 suites                                                |
| Gateway typecheck             | 05:42:21–05:42:31 | 0    | Clean                                                            |
| Event contracts               | 05:42:22–05:42:25 | 0    | 21/21, 2 suites                                                  |
| Initial ESLint                | 05:43:39–05:43:58 | 1    | Web loopback 29:41, `@typescript-eslint/consistent-type-imports` |
| Procurement typecheck         | 05:43:55–05:44:12 | 0    | Clean                                                            |
| Web loopback                  | 05:44:40–05:44:48 | 0    | 14/14, 1 suite                                                   |
| ESLint after type-only import | 05:44:41–05:44:53 | 0    | Both files clean                                                 |
| Web typecheck                 | 05:44:54–05:45:02 | 0    | Clean                                                            |
| Prettier                      | 05:45:05–05:45:07 | 0    | Both files clean                                                 |

Commands use the offline environment, `bounded`, `focused_jest` and `files`
definitions in the earlier evidence below.

```bash
(cd services/api-gateway && bounded pnpm run build)
(cd services/api-gateway && focused_jest src/config/routes.spec.ts src/http/{error-path,gateway-hardening}.spec.ts src/proxy/{proxy.service,proxy.internal-header,rate-limit-scope}.spec.ts)
(cd services/procurement-service && focused_jest src/access/access.spec.ts src/demand/{aggregation-window.sweeper,demand.state-machine}.spec.ts src/quotation/quotation.spec.ts src/rfq/{early-rejection,rfq-close.sweeper,rfq.state-machine,supplier-standing.client}.spec.ts src/prisma/tenant-scope.spec.ts src/shared/{idempotency,refusal,body-parser}.spec.ts)
(cd apps/web && focused_jest src/app/procurement/discovery/{discovery,routes}.spec.tsx src/server/{rfqs,gateway,demands}.spec.ts src/app/procurement/demands/demands.spec.tsx src/app/procurement/demands/demand-actions.spec.ts src/server/demand-commands.contract.spec.ts)
(cd packages/contracts && focused_jest src/events/procurement-{quotation,rfq}.spec.ts)
(cd apps/web && focused_jest src/test/procurement/rfq-loopback.integration.ts --testRegex='rfq-loopback\.integration\.ts$')
for package in services/api-gateway services/procurement-service apps/web; do
  (cd "$package" && bounded pnpm run typecheck)
done
bounded pnpm exec eslint "${files[@]}"
bounded pnpm exec prettier --check "${files[@]}"
```

### Adversarial review and blockers

Compared PUT with withdrawal under the same roles and clock boundaries. Buyer and
wrong-role requests returned 403. The uninvited supplier received 404 even when the
price times quantity exceeded signed bigint, preventing a quantity probe. The invited
supplier received 422 for that total and 400 for an invalid revision. Repeating stale
requests with the same key preserved the refusal. Both hops recorded all five PUT
refusal statuses. No seeded content appeared in the inspected channels.

The profile blocker above and infrastructure limits below still apply. The test
supplies capabilities and synthetic standing. No successful write or live integration
was attempted. Full web lint, repository builds and CI were outside this focused run.
The earlier unrelated lint finding below remains unverified on this revision.

## Earlier local evidence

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
| 18   | Yes     | A decimal string price within bigint overflows on three units and returns 422.    |
| 19   | No      | Existing Persian pages rendered without new copy.                                 |
| 20   | Yes     | Both servers close and IPC drains before the test checks clean exit.              |
| 21   | Yes     | Fresh ports, keys and in-memory records per run.                                  |
| 22   | No      | Test-only addition without a production fix.                                      |
