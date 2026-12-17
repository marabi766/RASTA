import { defineConfig } from '@playwright/test';

/**
 * End-to-end configuration.
 *
 * ## Why there is no browser project yet
 *
 * `apps/web` and `apps/admin` are empty directories. A browser scenario would
 * have to drive a page that does not exist, so the only honest browser test
 * today is one that tests its own fixture. The `economic-api` project below
 * drives the same stack through the same gateway with API calls (`src/actor.ts`)
 * — real tokens, real routing, real database, real broker, nothing mocked.
 *
 * When `apps/web` lands, add a second project here:
 *
 * ```ts
 * {
 *   name: 'web',
 *   testDir: './specs/web',
 *   use: { ...devices['Desktop Chrome'], baseURL: process.env.E2E_WEB_URL },
 * }
 * ```
 *
 * and run `pnpm exec playwright install chromium` in CI. Nothing in `src/`
 * assumes the absence of a UI, and the token and event helpers are shared.
 *
 * ## Why no `--pass-with-no-tests`, anywhere
 *
 * Playwright fails a run that matches no tests, and that default is kept
 * deliberately. An E2E stage that reports green while executing nothing is the
 * exact failure this whole task exists to close (PROJECT_MEMORY § 22).
 */
const provincial = process.env.RASTA_PROVINCIAL_E2E === 'true';

export default defineConfig({
  testDir: './specs',
  testMatch: '**/*.e2e-spec.ts',

  globalSetup: './global-setup.ts',

  /**
   * One worker, and no parallelism inside a file.
   *
   * These scenarios assert on wallet balances for two seeded organizations.
   * Two workers holding funds on the same wallet at the same time would make
   * every balance assertion a race, and the fix — asserting only on deltas —
   * would weaken exactly the assertion that matters. The concurrency proof
   * lives where it belongs, in `wallet-concurrency.int-spec.ts`, which runs a
   * hundred parallel withdrawals on purpose.
   */
  workers: 1,
  fullyParallel: false,

  /**
   * No retries. A financial scenario that passes on the second attempt has
   * found a race, and retrying it turns that finding into noise
   * (docs/10 § 10.12).
   */
  retries: 0,

  // A settlement waits on the outbox relay poll and a Kafka round trip.
  timeout: 120_000,
  expect: { timeout: 15_000 },

  forbidOnly: !!process.env.CI,

  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never' }], ['github']]
    : [['list'], ['html', { open: 'never' }]],

  use: {
    // No traces. An API trace records every request's headers and bodies — the
    // bearer token, a password grant and the token it returns — and the HTML
    // report CI uploads on failure embeds the trace (Codex r5 on #241).
    // Authenticated calls no longer go through Playwright at all (`src/http.ts`),
    // so a trace would hold only the anonymous ones; it stays off so that a
    // credential added to a Playwright request later cannot reach the artifact.
    trace: 'off',
    // Every assertion in this suite is about an HTTP status, a JSON body or a
    // Kafka header. Screenshots and video would be empty files, and there is no
    // page that could show a token.
    screenshot: 'off',
    video: 'off',
  },

  projects: [
    { name: 'procurement-api', testDir: './specs/procurement' },
    {
      name: 'economic-api',
      testDir: './specs/economic',
    },
    {
      name: 'marketplace-api',
      testDir: './specs/marketplace',
      // After the economic project, because a marketplace order settles
      // through economic-service: if the financial critical path is broken,
      // the failure should name itself there rather than surfacing as an order
      // that never completed.
      dependencies: ['economic-api'],
    },
    {
      name: 'document-api',
      testDir: './specs/document',
      // No dependency on the other two. document-service shares no data with
      // them and settles no money, so ordering it behind a financial suite
      // would only mean a ledger failure hid a storage one.
    },
    {
      name: 'audit-api',
      testDir: './specs/audit',
      // Last, and dependent on the three that produce the events it records.
      // audit-service is a terminal sink: it writes nothing of its own and can
      // only return evidence another service published (ADR-053 § 1, path A).
      // Running it first would mean asserting on an empty store, and running it
      // in parallel would make "the record arrived" a race with the run that
      // creates it.
      dependencies: ['economic-api', 'marketplace-api', 'document-api'],
    },
    {
      name: 'identity-audit-api',
      testDir: './specs/identity',
      // No dependency on the other four. This project's evidence is found by
      // its own correlation id, not by "the store is non-empty" the way
      // `audit-api` is, and it shares no wallet, order or document with
      // anything else here (AUD-004 Phase C1).
    },
    {
      name: 'construction-api',
      testDir: './specs/construction',
      // No dependency on the others. construction-service moves no money and
      // shares no row with them; its lifecycle is found by its own project id
      // and correlation id (CON-001).
    },
    {
      name: 'harness',
      testDir: './specs/harness',
      // The harness's own transport guarantees (Q-155): its Playwright API
      // contexts refuse redirects. Loopback servers only, no dependency.
    },
    {
      name: 'contract-api',
      testDir: './specs/contract',
      // After the construction project: a contract exists only because a tender
      // was awarded (ADR-068), so a broken tender flow should name itself there
      // rather than surface as a draft that never appeared. It provisions its own
      // organizations, people and tenders and shares no row with that project.
      dependencies: ['construction-api'],
    },
  ].filter(({ name }) =>
    provincial
      ? name !== 'contract-api' && name !== 'construction-api'
      : name !== 'procurement-api',
  ),
});
