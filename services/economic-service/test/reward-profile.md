# Provincial reward verification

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

## Pending integration

This checkout lacks a shared profile loader. The web and procurement validators reject the
`rewards` module. Align the allowlists before using a common profile. PostgreSQL, Kafka,
concurrent replay, monetary posting, integration and E2E checks remain unverified here.
