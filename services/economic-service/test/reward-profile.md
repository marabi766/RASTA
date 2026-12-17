# Provincial reward verification

## Personal reward history consistency

Base `90743a3a83ec8699a22405bf0eac65941a2a83f3`. The service reads the balance
and newest grants in one repeatable-read transaction. The web reader checks
unique grant IDs before removing them. Recent points may equal or fall below
the cumulative balance because older grants can fall outside the 25-row window.
An inconsistent response withholds the entire standing. Awards remain disabled.

### STATUS SELF-CHECK

Reviewed both queries and the display projection against the base. Both reads
use the acting organization and authenticated user. Checked stale tenant data,
mixed owners, duplicate IDs with changed points, totals of 5 and 29 against 30,
exact equality after a tenant switch, a full truncated window, and null versus
zero. The display model excludes identities and credit fields. No change to
rule writes, idempotency, authorization or event processing.

### Focused evidence

Synthetic gateway, Nest/Supertest and storage doubles on 2026-12-17 UTC.
All commands used `timeout --kill-after=20s 12m`. Final runs exited 0 with
no tests skipped. Local logs use `.git/rewards-<label>.log`.

```bash
# apps/web
# web-final 00:45:23–00:45:27, 48 passed
pnpm exec jest --runInBand --runTestsByPath src/app/rewards/page.spec.tsx
# web-type-final 00:45:23–00:45:31
pnpm typecheck
# web-lint-final 00:45:12–00:45:23
pnpm exec eslint src/server/rewards.ts src/app/rewards/page.spec.tsx

# services/economic-service
# service 00:44:37–00:44:48, 66 passed
pnpm exec jest --runInBand --runTestsByPath src/reward/reward.controller.spec.ts src/consumers/reward-profile.spec.ts
# service-type 00:44:38–00:45:16
pnpm typecheck
# service-lint 00:44:53–00:45:07
pnpm exec eslint src/reward/reward.service.ts src/reward/reward.controller.spec.ts
```

Before the fix, the same web Jest command returned 7 failed and 41 passed
(`red`, 00:42:38–00:42:44, exit 1). The first ESLint run flagged
`zod/coercion-boundary` (`web-lint`, 00:44:17–00:44:29, exit 1). Moving
the display projection after successful validation resolved it.

### Pending evidence

The transaction double verifies scope and isolation options. Concurrent
commits in PostgreSQL still need integration evidence. Full builds, E2E,
independent review and CI remain outside this focused local verification.

## Provincial awards unavailable pending eligible events

Base `ffd8ca8f25aa8ecfa0538190224477267e01b691`. Selecting rewards permits authorized
historical reads. Stored rule status remains historical data. No rule writes (including
deactivation), subscriptions or grants are available. Both current triggers belong to
excluded sources. Approval of an eligible event must include scoped subscriptions,
owner confirmation under [ADR-061](../../../docs/adr/ADR-061-event-provenance.md)
and a [cutover plan](../../../docs/runbooks/reward-evaluation-cutover.md) that excludes
retained fleet and maintenance records. A profile change alone cannot enable awards.

### STATUS SELF-CHECK

Reviewed changes against the base, including both grant callers, direct rule services,
all rule routes, retained receipts, startup and shutdown. Tested both legacy event types
across restart, duplicate delivery, re-emission and mismatched tenant. No group creation,
owner requests, claims, processed markers, transactions, rule lookup, credits or outbox
writes occurred. A retained successful receipt cannot bypass the 403. The test-only
`LegacyRewardService` preserves positive engine and idempotency controls.

### Focused evidence

Synthetic inputs, Nest/Supertest, broker, owner and storage doubles in
`services/economic-service` on 2026-12-16 UTC. Each command used
`timeout --kill-after=20s 12m` and exited 0.

```bash
# 10:50:08, 32.610s
pnpm typecheck
# 10:50:13, 9.917s, 42 passed
pnpm exec jest --runInBand --runTestsByPath src/consumers/reward-profile.spec.ts src/reward/reward.controller.spec.ts
# 10:52:25, 12.377s, 624 passed
pnpm exec jest --runInBand --runTestsByPath src/reward/{correctness,grant-failure,participation,recognition,rule-engine}.spec.ts src/consumers/{reward-trigger.dead-letter,reward-trigger.refusal,invalid-payload.dead-letter,zod3-diagnostics.golden}.spec.ts src/config/env.spec.ts src/prisma/tenant-scope-coverage.spec.ts src/events/events.spec.ts src/shared/{idempotency,idempotent-routes}.spec.ts src/access/access.spec.ts src/provenance/{confirm,source-facts.client}.spec.ts
# 10:52:51, 18.432s, 0 errors, 1 pre-existing unused suppression in test/api-helpers.ts
pnpm exec eslint $(git diff --name-only --relative -- '*.ts') test/legacy-rewards.fixture.ts
# 10:52:56, 28.797s, after narrowing the integration fixture
pnpm exec tsc -p tsconfig.test.json
# 10:53:24, 7.270s
pnpm exec tsc -p tsconfig.json
```

### Remaining evidence

Database and Kafka integration, E2E, full build and repository-wide gates were outside
the isolated run. No coverage percentage was measured.

## Earlier verification (superseded for provincial award eligibility)

Base `eb3c876f022fdb852744b6412f7c14303beabbe1`. The commit containing this record includes
the new profile spec and this file. Use `git show --stat <commit>` for the complete change list.
The [cutover runbook](../../../docs/runbooks/reward-evaluation-cutover.md) defines backlog handling.

## STATUS SELF-CHECK

Reviewed both callers of `grantFor`, the reward write, application factories and shutdown.
The reward group stays idle without valid opt-in, including when both procurement and RFQ are enabled.
Both settlement factories still start with an invalid profile. A direct settlement reward attempt
returns before rule lookup. Mismatched tenants, missing confirmation and unavailable owners yield
no grant. Three deliveries of one confirmed fact produce one points grant, one balance update and
one outbox event with zero monetary credit. No changes to authentication, ledger, APIs or event schemas.

## Offline evidence

Commands ran in `services/economic-service` on 2026-12-16 UTC with synthetic inputs, mocked broker
startup, in-memory Prisma and source doubles. Each line below ran under `timeout --kill-after=20s 12m`.
All listed checks exited 0. No coverage percentage was measured.

```bash
# 08:32:13, 9.101s, 220 passed
pnpm exec jest --runInBand --runTestsByPath src/config/env.spec.ts src/consumers/{invalid-payload.dead-letter,zod3-diagnostics.golden,reward-trigger.dead-letter,reward-trigger.refusal}.spec.ts src/provenance/{confirm,source-facts.client}.spec.ts src/reward/{rule-engine,grant-failure}.spec.ts
# 08:34:37, 4.970s, 13 passed
pnpm exec jest --runInBand --runTestsByPath src/consumers/reward-profile.spec.ts
# 08:32:06, 28.515s
pnpm typecheck
# 08:32:35, 37.524s, 0 errors and 18 warnings before the test-only edits
pnpm lint
# 08:33:14, 14.321s
pnpm build
# 08:34:38, 6.993s, clean after removing the non-null assertion
pnpm exec eslint src/consumers/reward-profile.spec.ts
# 08:36:25, 25.284s, final test tree
pnpm exec tsc -p tsconfig.test.json
# 08:36:51, 6.974s
pnpm exec eslint test/{helpers,outbox-shutdown.int-spec,participation-breakdown.int-spec,recognition.int-spec}.ts
```

At 08:34:09 the new provider test failed once with `KafkaConnectionConfigError` (exit 1).
The fixture now uses TLS settings and a random synthetic SASL credential. At 08:35:06 and 08:35:10,
disabling the grant guard and startup guard separately each caused 10 failures with the profile
command plus `-t 'stays dormant'` (exit 1 each, three filtered out). Both files were restored byte for byte.

## Mixed profiles on d5776d7

On 2026-12-16 UTC, the reward profile spec alone initially failed 5 cases and passed 15
(09:39:09–09:39:14, exit 1). The old parser rejected parts, insurance and Persian IDs,
accepted RFQ without procurement and prevented the restart scenario.

Economic, procurement and web now share the contract parser in this checkout. Self-review
covered all 32 module subsets, malformed selections, disabled settlement grants and restart
with shared in-memory state. Replaying a retained fact with the same and a new event ID
produced one owner check, evaluation, points grant, balance update and outbox event.

The same timeout and synthetic inputs as above apply. Each command below exited 0.

```bash
# packages/contracts
pnpm build # 09:40:07–09:40:09
pnpm exec jest --runInBand --runTestsByPath src/common/procurement-profile.spec.ts # 09:40:20–09:40:22, 47 passed
pnpm typecheck # 09:40:28–09:40:36
pnpm exec eslint src/common/procurement-profile{,.spec}.ts # 09:41:52–09:41:56
# services/economic-service
pnpm typecheck # 09:40:36–09:41:09
pnpm exec jest --runInBand --runTestsByPath src/config/env.spec.ts src/consumers/{reward-profile,reward-trigger.dead-letter,reward-trigger.refusal}.spec.ts src/provenance/confirm.spec.ts src/reward/{grant-failure,rule-engine}.spec.ts # 09:41:30–09:41:39, 178 passed
pnpm exec eslint src/config/env.ts src/consumers/reward-profile.spec.ts # 09:41:56–09:42:06
pnpm exec tsc -p tsconfig.json # 09:42:06–09:42:18
# services/procurement-service
pnpm typecheck # 09:41:09–09:41:25
pnpm exec jest --runInBand --runTestsByPath src/app.module.rfq.spec.ts src/demand/aggregation-read.spec.ts src/rfq/rfq-enabled.guard.spec.ts # 09:41:39–09:41:47, 34 passed
# apps/web
pnpm typecheck # 09:41:25–09:41:37
```

In `apps/web`, `pnpm exec jest --runInBand --runTestsByPath src/server/rfqs.spec.ts src/app/procurement/discovery/routes.spec.tsx`
passed 121 and failed 3 (09:41:47–09:41:53, exit 1). The routes suite alone reproduced
3 failures with 75 passes (09:42:18–09:42:22, exit 1). Supplier detail also reads
`/quotations/mine`, missing from the expected request sequence.

The route fixtures now supply a 204 for an absent quotation. On a mixed Persian profile,
the tests check the supplier's authenticated, uncached detail and receipt GETs with the
new tenant pin. Switching back to a buyer permits only the detail GET. No runtime web
code changed. Follow-up checks in `apps/web` on the same UTC date and timeout exited 0.

```bash
pnpm exec jest --runInBand --runTestsByPath src/app/procurement/discovery/routes.spec.tsx # 09:43:55–09:43:59, 78 passed
pnpm typecheck # 09:44:05–09:44:11
pnpm exec eslint src/app/procurement/discovery/routes.spec.tsx # 09:44:11–09:44:21
pnpm exec prettier --check src/app/procurement/discovery/routes.spec.tsx # 09:44:21–09:44:23
```

## Pending integration

Core commit `4065b44` is unavailable here. Compare identifier constraints and module rules
on the integrated tree. PostgreSQL, Kafka offsets, concurrent replay, monetary posting,
integration and E2E checks remain unverified here.

## Reward API profile enforcement

Base `f2e98f761032dc8284b30a6a7530a91d205c1fbe`. The commit containing this section
adds `src/reward/reward.controller.spec.ts`, changes its controller and explicitly selects
rewards in the seven integration fixtures listed below. No new ADR. See
[API §6.10](../../../docs/06-api-architecture.md) and
[economic architecture §10.8](../../../docs/10-economic-architecture.md).

### STATUS SELF-CHECK

Reviewed the local delta against the starting HEAD (`origin/main` unavailable).
All six reads, three creates and the update require the same opt-in as grants, including
participation and recognition. A retained receipt cannot bypass current access checks.
The settlement caller still uses the gated grant path. Roles, auditor exclusion, tenant
filters, credit disclosure, transaction and audit paths are unchanged. Tested missing,
invalid, duplicate and procurement-only profiles with zero Prisma, legacy replay or
reservation calls. Enabled probes covered two tenants, a forged organization header,
mixed auditor roles, driver restrictions and changed replay actor or body.

Local evidence on 2026-12-16 UTC in `services/economic-service`. The HTTP suite uses
synthetic identities, Nest guards, the real idempotency store and an in-memory Prisma
double. Each command used `timeout --kill-after=20s 12m`. The initial concurrent probe
failed with `read ECONNRESET`. Sequential requests reproduced the defect before the fix
(10:06:04–09, controller suite with `-t 'procurement only'`, exit 1, one failed, six
filtered out). Personal rewards returned 200 and retained replay returned 201.
Final commands below exited 0 with no Jest skips. Coverage was not measured.

```bash
pnpm exec jest --runInBand --runTestsByPath src/reward/reward.controller.spec.ts # 10:07:07–11, 8 passed
pnpm typecheck # 10:07:15–51
pnpm exec eslint src/reward/reward.controller{,.spec}.ts test/{api-edge-cases,api-ledger-governance,idempotent-canonical-bodies,refusals,reward-rule-canonical,rule-change-audit,wire-serialisation}.int-spec.ts # 10:07:21–38
pnpm exec jest --runInBand --runTestsByPath src/consumers/reward-profile.spec.ts src/shared/idempotent-routes.spec.ts src/access/access.spec.ts src/reward/participation.spec.ts src/reward/recognition.spec.ts # 10:07:46–53, 198 passed
pnpm exec tsc -p tsconfig.json # 10:07:56–10:08:03
node ../../scripts/copy-prisma-client.mjs # 10:08:11
```

**Acceptance blockers.** Offline compilation reused the generated client. Full build
with client generation, database integration, Kafka, E2E, independent review and
combined-tree CI remain unverified. No live services or Docker were used.

## Mixed inventory profiles

### STATUS SELF-CHECK

Reviewed the delta from `857e99a208aa31f250ca4c4015e3ac937e67bbe5` including
untracked-file status. Use `git show --stat` on the commit adding this section for
the six paths. The shared parser validates the entire selection before economic,
procurement or web checks its own module. Tested all 128 subsets of the seven local
modules, repeated names and unknown entries. The province ID is preserved verbatim.
It grants no organization access. Incomplete return selections with a rewards flag
cannot open the API, read retained receipts or trigger grants. Mixed-profile tests
cover tenant mismatch, unavailable and unconfirmed sources, role restrictions and
replay after restart. Three deliveries produced one owner-confirmed grant, one points
update and one outbox event with zero credit. No changes to audit, CSRF, disclosure,
ledger or idempotency logic.

### Local evidence

Synthetic fixtures, HTTP guards, simulated broker, owner and Prisma as above.
2026-12-16 UTC, each command prefixed with `timeout --kill-after=20s 12m`.
Before the parser change the contract Jest command below exited 1 at 10:17:37–39
(41 failed, 110 passed, empty modules accepted and inventory returned undefined).
The economic Jest command restricted to `src/consumers/reward-profile.spec.ts`
exited 1 at 10:17:44–49 (4 failed, 24 passed, including a failed retained replay).
Final commands all exited 0 with 879 Jest passes, zero skips and no coverage run.

```bash
# packages/contracts
pnpm exec prettier --write src/common/procurement-profile{,.spec}.ts # 10:18:10–11
pnpm build # 10:18:15–18
pnpm exec jest --runInBand --runTestsByPath src/common/procurement-profile.spec.ts # 10:18:21–23, 151
pnpm typecheck # 10:18:29–40
pnpm exec prettier --check src/common/procurement-profile{,.spec}.ts # 10:20:42–43
pnpm exec eslint src/common/procurement-profile{,.spec}.ts # 10:20:43–49

# services/economic-service
pnpm exec jest --runInBand --runTestsByPath src/consumers/reward-profile.spec.ts src/reward/reward.controller.spec.ts src/config/env.spec.ts src/consumers/reward-trigger.{dead-letter,refusal}.spec.ts src/prisma/tenant-scope-coverage.spec.ts src/events/events.spec.ts src/shared/{idempotency,idempotent-routes}.spec.ts src/access/access.spec.ts src/reward/{grant-failure,correctness}.spec.ts src/provenance/confirm.spec.ts # 10:18:30–45, 512
pnpm typecheck # 10:19:38–10:20:26
pnpm exec prettier --check src/{consumers/reward-profile,reward/reward.controller}.spec.ts # 10:20:44–46
pnpm exec eslint src/{consumers/reward-profile,reward/reward.controller}.spec.ts # 10:20:46–54
pnpm exec tsc -p tsconfig.json # 10:21:02–15
node ../../scripts/copy-prisma-client.mjs # 10:21:19

# services/procurement-service
pnpm exec jest --runInBand --runTestsByPath src/app.module.rfq.spec.ts src/config/env.spec.ts src/rfq/rfq-enabled.guard.spec.ts src/demand/aggregation-read.spec.ts # 10:19:39–53, 138
pnpm typecheck # 10:20:05–31

# apps/web
pnpm exec jest --runInBand --runTestsByPath src/app/procurement/discovery/routes.spec.tsx # 10:19:58–10:20:04, 78
pnpm typecheck # 10:20:18–35
```

### Acceptance blockers

The pinned core schema is absent from this clone. The local shared contract accepts a
leading Unicode letter or number followed by letters, numbers, dots, underscores or
hyphens. The parts and inventory requirement for return shipments follows the ownership
and reservation flow in [RUN-005](../../../docs/06-api-architecture.md). Compare these
assumptions, including ID limits and module names, against core on the combined tree
and use its schema directly there. Full workspace checks, Prisma generation, live
database and Kafka integration, E2E, independent review and CI remain unverified.
