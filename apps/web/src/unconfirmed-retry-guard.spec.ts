/**
 * @jest-environment node
 */

/**
 * FU-173: every write action keeps an unresolved send unresolved
 * (`server/unconfirmed-retry.ts`). Found, not listed: every runtime export of
 * every `'use server'` module discovery finds (`test/server-action-discovery.ts`)
 * is called as a retry of an `UNCONFIRMED` send — and of one still `IN_PROGRESS`
 * — with no session, so its first gate refuses and nothing is sent. An action
 * that holds the rule answers `UNCONFIRMED` under the first send's correlation
 * id; one that bypasses it answers its own refusal and fails here.
 *
 * A module that keeps its unresolved sends by a mechanism of its own is listed
 * in `OWN_MECHANISM` with the file that does it; a new module is in neither
 * list and so is held to the shared rule. The form-only notification acknowledgement
 * and purchase lookup are exercised by exact export through redirects and gateway requests.
 * Store-backed modules account for every
 * static and runtime export by name, including reconciliation exemptions.
 */

import { z } from 'zod';

import { signContribution } from '@/app/procurement/demands/contribution-origin';
import { CONTRIBUTION_FIELD } from '@/app/procurement/demands/demand-form-state';
import type { UnresolvedAttempt, UnresolvedRequest } from '@/server/unresolved-request';
import type { SupplierBaseline } from '@/server/supplier-commands';
import { mintCreateStamp } from '@/server/project-create-replay';
import { mintDemandStamp } from '@/server/demand-replay';
import { mintSubmissionId } from '@/server/submission';
import { pageHref } from '@/server/page-context';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { assetRegistrationRequest, driverCreationRequest } from '@/server/create-request';
import { EMPTY_REGISTER_ASSET_FORM } from '@/lib/asset-form-fields';
import { EMPTY_CREATE_DRIVER_FORM } from '@/lib/driver-fields';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { topUpSnapshot } from '@/server/top-up-request';
import { actingAccessToken } from '@/test/session-token';
import type * as PendingModule from '@/server/unresolved-request';
import type * as ProjectsModule from '@/server/project-commands';
import type * as DemandsModule from '@/server/demand-commands';
import type * as NeedsModule from '@/server/project-need-commands';
import type * as SuppliersModule from '@/server/supplier-commands';
import type * as RewardsModule from '@/server/rewards';
import type * as RecordsModule from '@/server/asset-records';
import type { WebSession } from '@/server/session';

jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual('@/server/unresolved-request'),
}));
jest.mock('@/server/project-commands', () => ({
  ...jest.requireActual('@/server/project-commands'),
}));
jest.mock('@/server/demand-commands', () => ({
  ...jest.requireActual('@/server/demand-commands'),
}));
jest.mock('@/server/project-need-commands', () => ({
  ...jest.requireActual('@/server/project-need-commands'),
}));
jest.mock('@/server/supplier-commands', () => ({
  ...jest.requireActual('@/server/supplier-commands'),
}));
jest.mock('@/server/rewards', () => ({
  ...jest.requireActual('@/server/rewards'),
}));
jest.mock('@/server/asset-records', () => ({
  ...jest.requireActual('@/server/asset-records'),
}));

const pending = jest.requireMock<typeof PendingModule>('@/server/unresolved-request');
const projects = jest.requireMock<typeof ProjectsModule>('@/server/project-commands');
const demands = jest.requireMock<typeof DemandsModule>('@/server/demand-commands');
const needs = jest.requireMock<typeof NeedsModule>('@/server/project-need-commands');
const suppliers = jest.requireMock<typeof SuppliersModule>('@/server/supplier-commands');
const rewards = jest.requireMock<typeof RewardsModule>('@/server/rewards');
const records = jest.requireMock<typeof RecordsModule>('@/server/asset-records');
let storeSession: WebSession | null = null;
const lookupSession = jest.fn(async () => storeSession);
jest.mock('@/server/current-session', () => ({
  currentSession: () => lookupSession(),
  missingSessionReason: async () => 'NO_SESSION',
}));

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  DIRECT_REFUSALS,
  expectedSessionRefusal,
  directFormArgs,
  INSURANCE_ACTIONS,
  PROVINCE_DESTINATION,
  PROVINCE_PLAN,
  REQUEUE_STATUS,
} from './test/direct-form-actions';
import {
  actionKey,
  coveredActions,
  discoverServerActions,
  exportedNames,
  runtimeExports,
} from './test/server-action-discovery';

jest.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

type Action = (...args: unknown[]) => Promise<unknown>;

const REPO_ROOT = join(__dirname, '../../..');
const DISCOVERED = discoverServerActions(REPO_ROOT, join(__dirname, '..'));

/* eslint-disable @typescript-eslint/no-require-imports */
const CASES = DISCOVERED.modules.flatMap((module) =>
  runtimeExports(module, require(join(REPO_ROOT, module)) as Record<string, unknown>).map(
    ({ key, exported, label, value }) => ({
      module,
      key,
      exported,
      label,
      action: value as Action,
    }),
  ),
);
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Modules whose unresolved sends are kept by a mechanism of their own, each with the file that does it. They are not let off the outcome:
 *
 *   - `PREVIOUS_STATE`: the form's previous state, like the shared rule. Their
 *     states have no `IN_PROGRESS` (the writer's is answered as `UNCONFIRMED`),
 *     so only the `UNCONFIRMED` retry is checked — and it must stay `UNCONFIRMED`.
 *   - `SERVER_STORE`: a record in `server/unresolved-request.ts`, reserved before
 *     the dispatch and kept by every refusal of a retry; the page draws the held
 *     request from it, so the previous state carries nothing (PR-830 r2: verified).
 */
const OWN_MECHANISM: Readonly<
  Record<string, readonly ['PREVIOUS_STATE' | 'SERVER_STORE', string]>
> = {
  'apps/web/src/app/contracts/[id]/contract-actions.ts': [
    'PREVIOUS_STATE',
    'lib/unresolved-contract-command.ts',
  ],
  'apps/web/src/app/contracts/[id]/statement-actions.ts': [
    'PREVIOUS_STATE',
    'lib/unresolved-statement.ts',
  ],
  'apps/web/src/app/inventory/inventory-actions.ts': [
    'PREVIOUS_STATE',
    'lib/unresolved-inventory.ts',
  ],
  'apps/web/src/app/marketplace/[productId]/place-order-actions.ts': [
    'PREVIOUS_STATE',
    'place-order-form-state.ts (withRetryNote)',
  ],
  'apps/web/src/app/returns/return-actions.ts': ['PREVIOUS_STATE', 'lib/unresolved-return.ts'],
  'apps/web/src/app/tenders/[id]/bid-actions.ts': ['PREVIOUS_STATE', 'lib/unresolved-bid.ts'],
  'apps/web/src/app/tenders/[id]/owner-actions.ts': [
    'PREVIOUS_STATE',
    'lib/unresolved-tender-command.ts',
  ],
  'apps/web/src/app/transactions/[id]/actions.ts': ['PREVIOUS_STATE', 'lib/unresolved-dispute.ts'],
  'apps/web/src/app/procurement/demands/demand-actions.ts': [
    'SERVER_STORE',
    'server/unresolved-request.ts',
  ],
  'apps/web/src/app/projects/actions.ts': ['SERVER_STORE', 'server/unresolved-request.ts'],
  'apps/web/src/app/projects/[id]/need-add-actions.ts': [
    'SERVER_STORE',
    'server/unresolved-request.ts',
  ],
  'apps/web/src/app/wallet/actions.ts': ['SERVER_STORE', 'server/top-up-request.ts'],
  'apps/web/src/app/assets/actions.ts': ['SERVER_STORE', 'server/create-request.ts'],
  'apps/web/src/app/drivers/actions.ts': ['SERVER_STORE', 'server/create-request.ts'],
  'apps/web/src/app/suppliers/supplier-actions.ts': [
    'SERVER_STORE',
    'server/supplier-unresolved.ts',
  ],
};

/** Every SERVER_STORE export has a named role; adding or renaming any export fails closed. */
const SERVER_STORE: Readonly<
  Record<
    string,
    { writes: readonly string[]; exemptions: Readonly<Record<string, string>>; tests: string }
  >
> = {
  'apps/web/src/app/assets/actions.ts': {
    writes: ['submitRegisterAsset'],
    exemptions: {
      releaseUnresolvedAssetRegistration:
        'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/assets/actions.spec.ts',
  },
  'apps/web/src/app/drivers/actions.ts': {
    writes: ['submitCreateDriver'],
    exemptions: {
      releaseUnresolvedDriverCreation:
        'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/drivers/actions.spec.ts',
  },
  'apps/web/src/app/projects/actions.ts': {
    writes: ['submitCreateProject'],
    exemptions: {
      releaseUnresolvedCreate: 'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/projects/actions.spec.ts',
  },
  'apps/web/src/app/projects/[id]/need-add-actions.ts': {
    writes: ['submitAddNeed'],
    exemptions: {
      releaseUnresolvedNeed: 'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/projects/[id]/need-actions.spec.ts',
  },
  'apps/web/src/app/procurement/demands/demand-actions.ts': {
    writes: ['submitDemandRequest', 'submitContributionRequest'],
    exemptions: {
      releaseUnresolvedDemand: 'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/procurement/demands/demand-actions.spec.ts',
  },
  'apps/web/src/app/suppliers/supplier-actions.ts': {
    writes: [
      'submitRegisterSupplier',
      'submitQualificationRequest',
      'submitApproveQualification',
      'submitRejectQualification',
      'submitSuspendSupplier',
      'submitReinstateSupplier',
    ],
    exemptions: {
      readMoreSupplierCredentials:
        'Signed cursor and supplier baseline read documents only. No reservation or domain write.',
      readSupplierRegistration:
        'Reads the signed registration receipt through POST without repeating registration or releasing the hold.',
      readSupplierSuspension:
        'Reads a held suspension or reinstatement receipt without another decision or release.',
      readQualificationSubmission:
        'A signed lookup reads the original applicant’s receipt through POST without submitting or releasing the pending request.',
      readQualificationDecision:
        'Reads the original reviewer’s private receipt through POST without deciding again, reserving a new request or releasing the hold.',
      reconcileSupplierWrite: 'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/suppliers/supplier-actions.spec.ts',
  },
  'apps/web/src/app/wallet/actions.ts': {
    writes: ['submitTopUp'],
    exemptions: {
      recheckTopUp:
        'Signed reconciliation of an existing payment only. The owner may post a verified credit, but this never submits a new top-up or releases its hold. Retry and hold tests in app/wallet/payment-history.spec.tsx.',
      releaseUnresolvedTopUp: 'Explicit reconciliation; compare-and-delete, no domain write.',
    },
    tests: 'app/wallet/actions.spec.ts',
  },
};

function checkStoreExports(module: string, names: readonly string[]): void {
  const entry = SERVER_STORE[module];
  expect(entry).toBeDefined();
  const accounted = [...entry.writes, ...Object.keys(entry.exemptions)];
  expect(new Set(accounted).size).toBe(accounted.length);
  expect([...names].sort()).toEqual([...accounted].sort());
  for (const write of entry.writes)
    expect(Object.hasOwn(STORE_BEHAVIOURS[module] ?? {}, write)).toBe(true);
  for (const reason of Object.values(entry.exemptions)) expect(reason.trim()).not.toBe('');
}

it('FU-191: discovers every SERVER_STORE export before classifying its named role', () => {
  for (const [module, [mechanism]] of Object.entries(OWN_MECHANISM)) {
    if (mechanism !== 'SERVER_STORE') continue;
    // Compare labels too: this assertion runs unchanged on #880, whose CASES dropped non-submit exports.
    const expected = runtimeExports(
      module,
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require(join(REPO_ROOT, module)) as Record<string, unknown>,
    );
    expect(
      CASES.filter((entry) => entry.module === module)
        .map(({ label }) => label)
        .sort(),
    ).toEqual(expected.map(({ label }) => label).sort());
  }
});

it('checks every SERVER_STORE module and every static/runtime export by name', () => {
  const modules = Object.keys(OWN_MECHANISM).filter(
    (module) => OWN_MECHANISM[module][0] === 'SERVER_STORE',
  );
  expect(Object.keys(SERVER_STORE).sort()).toEqual(modules.sort());
  for (const module of modules) {
    checkStoreExports(module, DISCOVERED.exports[module]);
    checkStoreExports(
      module,
      CASES.filter((entry) => entry.module === module).map(({ exported }) => exported),
    );
    for (const entry of CASES.filter((entry) => entry.module === module))
      expect(typeof entry.action).toBe('function');
    // Dedicated suites cover details; the matrix below also executes every named write.
    expect(existsSync(join(__dirname, SERVER_STORE[module].tests))).toBe(true);
  }
});

it.each([
  'export async function performWrite() {}',
  'export default async function write() {}',
  'const x = async () => {}; export { x as submitEscape };',
  'const x = async () => {}; export { x as performWrite };',
  'export * from "./other";',
])('refuses an unaccounted SERVER_STORE export: %s', (addition) => {
  const actionModule = 'apps/web/src/app/wallet/actions.ts';
  const names = exportedNames(
    `'use server'; export async function submitTopUp() {} ${addition}`,
    'actions.ts',
  );
  expect(() => checkStoreExports(actionModule, names)).toThrow();
});

/**
 * The action's own leading arguments (ids), then the previous state, then the form —
 * posting the held request's key, so the attempt runs (PR-880 r1 F1: another key
 * sends nothing).
 */
function retry(
  { action, key }: (typeof CASES)[number],
  previous: { submissionId?: string },
): Promise<unknown> {
  const ids = Array.from({ length: Math.max(0, action.length - 2) }, (_, i) => `ID_${i + 1}`);
  const form = new FormData();
  if (previous.submissionId) form.set('submission', previous.submissionId);
  // Insurance also has a trailing, optional onRefusal parameter. Function.length
  // includes it, but callers still post previous state and the form in slots 3–4.
  if (key === actionKey(INSURANCE_ACTIONS, 'submitInsuranceReview'))
    return action('ID_1', null, previous, form);
  return action(...ids, previous, form);
}

const UNCONFIRMED = {
  kind: 'UNCONFIRMED',
  correlationId: 'COR-FIRST',
  submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
};
const IN_PROGRESS = {
  kind: 'IN_PROGRESS',
  submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
  values: {},
  retryAfterSeconds: 1,
  correlationId: 'COR-WAIT',
};

function signedSubmission(role = 'OPERATOR'): {
  session: WebSession;
  submissionId: string;
  form: FormData;
} {
  const subject = 'guard-user';
  const session: WebSession = {
    subject,
    username: 'guard',
    organizationId: 'ORG_GUARD',
    accessToken: actingAccessToken('ORG_GUARD', [role], { sub: subject }),
    accessTokenExpiresAt: 2000000000,
    refreshToken: 'test-refresh',
    csrfToken: 'guard-csrf',
    issuedAt: 1900000000,
  };
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  });
  storeSession = session;
  const submissionId = mintSubmissionId(session);
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, submissionId);
  return { session, submissionId, form };
}

const ACKNOWLEDGEMENTS = CASES.filter(
  ({ module, exported }) =>
    module === 'apps/web/src/app/activity-center/actions.ts' && exported === 'markNotificationRead',
);
const PURCHASE_LOOKUPS = CASES.filter(
  ({ module, exported }) =>
    module === 'apps/web/src/app/rewards/actions.ts' && exported === 'findPurchasePoints',
);
// These reads take FormData first. Keep an explicit list, so a new action must
// still pass the shared write retry tests until its own signature is reviewed.
const REWARD_RECEIPT_READS = [
  'submitIssuanceOutcomes',
  'submitIssuanceReceipt',
  'submitIssuanceStatements',
  'submitPurchaseDetails',
  'submitPurchaseEvaluations',
  'submitPurchaseOutcomes',
  'submitPurchaseReceipt',
  'submitPurchaseReceipts',
  'submitPurchaseReversalDetails',
  'submitPurchaseReversalLookups',
] as const;

// These exports take the form or a lookup reference directly. They never accept
// previous UI state. Preserve the shared retry invariant for every other action.
const DIRECT = new Map<string, unknown>([
  [
    actionKey('apps/web/src/app/assets/[id]/record-actions.ts', 'preflightPolicy'),
    { history: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/cancel-actions.ts', 'checkRfqCancel'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/close-actions.ts', 'checkRfqClose'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/evaluation-actions.ts',
      'checkEvaluation',
    ),
    { status: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/opening-actions.ts', 'checkRfqOpening'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/aggregations/[id]/issue-actions.ts',
      'checkRfqIssue',
    ),
    null,
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/aggregations/[id]/issue-actions.ts',
      'loadRfqSuppliers',
    ),
    { kind: 'REFUSED' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/quotation-status-actions.ts',
      'checkQuotationStatus',
    ),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'purchaseHistoryAction'),
    { kind: 'forbidden' },
  ],
  ...Array.from(
    DIRECT_REFUSALS.keys(),
    (key) => [key, expectedSessionRefusal(key, 'NO_SESSION')] as const,
  ),
  [PROVINCE_PLAN, false],
  [PROVINCE_DESTINATION, null],
  [REQUEUE_STATUS, { kind: 'UNAVAILABLE' }],
  [
    actionKey('apps/web/src/app/assets/[id]/insurance-actions.ts', 'submitPolicyVerification'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/assets/[id]/insurance-actions.ts', 'submitPolicyVerifications'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/demands/[id]/withdraw-actions.ts',
      'submitWithdrawalStatus',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/selection-actions.ts',
      'submitRfqApprovalPreview',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/selection-actions.ts',
      'submitRfqApprovalReceiptLookup',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/selection-actions.ts',
      'submitRfqApprovalRequest',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/approvals/actions.ts', 'submitDecision'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/approvals/actions.ts',
      'submitDecisionReceipt',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/approvals/actions.ts', 'submitNextMatch'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/approvals/actions.ts', 'submitReview'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  ...REWARD_RECEIPT_READS.map(
    (name) =>
      [
        actionKey('apps/web/src/app/rewards/actions.ts', name),
        { kind: 'REFUSED', reason: 'NO_SESSION' },
      ] as const,
  ),
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitIssuanceRevocations'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitPurchaseReversalLookup'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitIssuanceLookup'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitPurchaseStatementRefresh'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitPurchaseStatements'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitPendingRefund'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitPostedRefund'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitUnpostedRefund'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitRecognitionRule'),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
]);
const DIRECT_CASES = CASES.filter(({ key }) => DIRECT.has(key));
it.each(DIRECT_CASES)(
  '$label refuses an unauthenticated direct call without dispatch',
  async ({ action, key }) => {
    lookupSession.mockClear();
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected dispatch'));
    try {
      const form = new FormData();
      const args = directFormArgs(key, form) ?? Array.from({ length: action.length }, () => form);
      expect(await action(...args)).toEqual(DIRECT.get(key));
      expect(network).not.toHaveBeenCalled();
      expect(lookupSession).toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  },
);

// A held mutation must never be treated as a review or trigger a directory lookup.
describe.each([
  { key: PROVINCE_PLAN, name: 'checkProvincePlan', refusal: false },
  { key: PROVINCE_DESTINATION, name: 'openProvinceDestination', refusal: null },
])('$name', ({ key, name, refusal }) => {
  it.each([UNCONFIRMED, IN_PROGRESS])(
    'refuses a $kind retry before session lookup or dispatch',
    async (previous) => {
      const entry = DIRECT_CASES.find((candidate) => candidate.key === key);
      if (!entry) throw new Error('Missing platform read ' + name);
      lookupSession.mockClear();
      const network = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected dispatch'));
      try {
        expect(await retry(entry, previous)).toBe(refusal);
        expect(lookupSession).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
      } finally {
        network.mockRestore();
      }
    },
  );
});

it.each([
  ['submitReceiptPolicies', 'fetchReceiptPolicies'],
  ['submitReceiptPolicyRecovery', 'recoverReceiptPolicyVerification'],
  ['submitRenewalRecovery', 'recoverInsuranceRenewal'],
  ['submitReviewedRenewalRecovery', 'recoverReviewedInsuranceRenewal'],
  ['submitNewSaleRecovery', 'recoverInsuranceNewSale'],
  ['submitNewSaleChoice', 'recoverInsuranceSaleChoice'],
  ['submitReviewedNewSaleRecovery', 'recoverReviewedInsuranceNewSale'],
  ['refreshInsuranceComparison', 'freshInsuranceComparison'],
] as const)(
  '%s refuses invalid CSRF and write retry keys before any lookup',
  async (exported, read) => {
    const key = actionKey(INSURANCE_ACTIONS, exported);
    const entry = DIRECT_CASES.find((candidate) => candidate.key === key);
    const args = DIRECT_REFUSALS.get(key);
    if (!entry || !args) throw new Error(`Missing direct insurance action: ${exported}`);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected dispatch'));
    const reads = {
      fetchReceiptPolicies: jest
        .spyOn(records, 'fetchReceiptPolicies')
        .mockResolvedValue(undefined),
      recoverReceiptPolicyVerification: jest
        .spyOn(records, 'recoverReceiptPolicyVerification')
        .mockResolvedValue(undefined),
      recoverInsuranceRenewal: jest
        .spyOn(records, 'recoverInsuranceRenewal')
        .mockResolvedValue(undefined),
      recoverReviewedInsuranceRenewal: jest
        .spyOn(records, 'recoverReviewedInsuranceRenewal')
        .mockResolvedValue({ kind: 'UNAVAILABLE' }),
      recoverInsuranceNewSale: jest
        .spyOn(records, 'recoverInsuranceNewSale')
        .mockResolvedValue(undefined),
      recoverInsuranceSaleChoice: jest
        .spyOn(records, 'recoverInsuranceSaleChoice')
        .mockResolvedValue(undefined),
      recoverReviewedInsuranceNewSale: jest
        .spyOn(records, 'recoverReviewedInsuranceNewSale')
        .mockResolvedValue({ kind: 'UNAVAILABLE' }),
      freshInsuranceComparison: jest
        .spyOn(records, 'freshInsuranceComparison')
        .mockResolvedValue(undefined),
    };
    try {
      const { session, form } = signedSubmission();
      const invoke = async (): Promise<unknown> => {
        const result = await entry.action(...args(form));
        if (read === 'recoverInsuranceNewSale') {
          // The saved-only path must enforce the same read-only form checks.
          await expect(entry.action(...args(form), 'SAVED_CHOICES')).resolves.toEqual(result);
        }
        return result;
      };
      await expect(invoke()).resolves.toEqual({ kind: 'UNAVAILABLE' });
      form.delete(SUBMISSION_FIELD);
      const refused = { kind: 'REFUSED', reason: 'CSRF' };
      form.append(CSRF_FIELD, session.csrfToken);
      await expect(invoke()).resolves.toEqual(refused);
      form.set(CSRF_FIELD, 'wrong-token');
      await expect(invoke()).resolves.toEqual(refused);
      form.delete(CSRF_FIELD);
      await expect(invoke()).resolves.toEqual(refused);
      for (const spy of Object.values(reads)) expect(spy).not.toHaveBeenCalled();

      // Positive control: only the CSRF-only form reaches its own read adapter.
      form.set(CSRF_FIELD, session.csrfToken);
      await expect(invoke()).resolves.toEqual({ kind: 'UNAVAILABLE' });
      const parameters = args(form).slice(0, -1);
      if (
        read === 'recoverReviewedInsuranceRenewal' ||
        read === 'recoverReviewedInsuranceNewSale'
      ) {
        expect(reads[read]).toHaveBeenCalledWith(session, ...parameters, 'REVIEW');
      } else if (read === 'recoverInsuranceNewSale') {
        expect(reads[read]).toHaveBeenNthCalledWith(1, session, ...parameters, 'PRICE_CHOICES');
        expect(reads[read]).toHaveBeenNthCalledWith(2, session, ...parameters, 'SAVED_CHOICES');
      } else if (read === 'freshInsuranceComparison') {
        expect(reads[read]).toHaveBeenCalledTimes(1);
        expect(reads[read]).toHaveBeenNthCalledWith(1, session, ...parameters, undefined);
        const draft = 'bound-sale-draft';
        await expect(entry.action(...args(form), draft)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        expect(reads[read]).toHaveBeenNthCalledWith(2, session, ...parameters, draft);
      } else {
        expect(reads[read]).toHaveBeenCalledWith(session, ...parameters);
      }
      const expectedReads =
        read === 'recoverInsuranceNewSale' || read === 'freshInsuranceComparison' ? 2 : 1;
      for (const [name, spy] of Object.entries(reads)) {
        expect(spy).toHaveBeenCalledTimes(name === read ? expectedReads : 0);
      }
      expect(network).not.toHaveBeenCalled();
    } finally {
      storeSession = null;
      jest.restoreAllMocks();
    }
  },
);

it.each(REWARD_RECEIPT_READS)(
  '%s refuses both write retry states and invalid read bindings without dispatch',
  async (exported) => {
    const key = actionKey('apps/web/src/app/rewards/actions.ts', exported);
    const entry = DIRECT_CASES.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('Missing direct reward read: ' + exported);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected dispatch'));
    try {
      const { session, submissionId, form } = signedSubmission();
      for (const previous of [UNCONFIRMED, IN_PROGRESS]) {
        await expect(entry.action(previous, form)).resolves.toEqual({ kind: 'forbidden' });
      }
      form.set(CSRF_FIELD, 'invalid');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(CSRF_FIELD, session.csrfToken);
      form.set(SUBMISSION_FIELD, 'unbound');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(SUBMISSION_FIELD, submissionId);
      form.append(SUBMISSION_FIELD, submissionId);
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      expect(network).not.toHaveBeenCalled();
    } finally {
      storeSession = null;
      network.mockRestore();
    }
  },
);

// These session-bound read actions take a single FormData object.
// A reversal lookup uses POST for privacy but cannot request a reversal.
it.each([
  ['submitIssuanceRevocations', 'issuanceScope', 'receipt-view'],
  ['submitPurchaseReversalLookup', 'reversalId', 'SRV_' + '2'.repeat(26)],
] as const)(
  '%s rejects write retries and invalid bindings before reading',
  async (exported, field, value) => {
    const key = actionKey('apps/web/src/app/rewards/actions.ts', exported);
    const entry = DIRECT_CASES.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('Missing direct reward read: ' + exported);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected dispatch'));
    const purchase = jest
      .spyOn(rewards, 'lookupPurchaseReversal')
      .mockResolvedValue({ kind: 'unavailable' });
    const issuance = jest
      .spyOn(rewards, 'fetchMyIssuanceRevocations')
      .mockResolvedValue({ kind: 'unavailable' });
    try {
      const { session, submissionId, form } = signedSubmission();
      form.set(field, value);
      for (const previous of [UNCONFIRMED, IN_PROGRESS]) {
        await expect(entry.action(previous, form)).resolves.toEqual({ kind: 'forbidden' });
      }
      form.set(CSRF_FIELD, 'invalid');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(CSRF_FIELD, session.csrfToken);
      form.set(SUBMISSION_FIELD, 'unbound');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(SUBMISSION_FIELD, submissionId);
      form.append(SUBMISSION_FIELD, submissionId);
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      expect(purchase).not.toHaveBeenCalled();
      expect(issuance).not.toHaveBeenCalled();

      form.set(SUBMISSION_FIELD, submissionId);
      await expect(entry.action(form)).resolves.toEqual({ kind: 'unavailable' });
      if (field === 'reversalId') {
        expect(purchase).toHaveBeenCalledWith(session, value);
        expect(purchase).toHaveBeenCalledTimes(1);
        expect(issuance).not.toHaveBeenCalled();
      } else {
        expect(issuance).toHaveBeenCalledWith(session, value, undefined);
        expect(issuance).toHaveBeenCalledTimes(1);
        expect(purchase).not.toHaveBeenCalled();
      }
      expect(network).not.toHaveBeenCalled();
    } finally {
      storeSession = null;
      jest.restoreAllMocks();
    }
  },
);

// A refund reference selects one existing entry. No send or previous write state is allowed.
it.each([
  ['submitPendingRefund', 'readPendingRefund'],
  ['submitPostedRefund', 'readPostedRefund'],
  ['submitUnpostedRefund', 'readUnpostedRefund'],
] as const)(
  '%s checks the binding before using exactly one refund reference',
  async (name, reader) => {
    const key = actionKey('apps/web/src/app/rewards/actions.ts', name);
    const entry = DIRECT_CASES.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('Missing direct refund read: ' + name);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected dispatch'));
    const read = jest.spyOn(rewards, reader).mockResolvedValue({ kind: 'stale' });
    try {
      const { session, form } = signedSubmission();
      form.set('refundRef', 'selected-ref');
      for (const previous of [UNCONFIRMED, IN_PROGRESS]) {
        await expect(entry.action(previous, form)).resolves.toEqual({ kind: 'forbidden' });
      }
      form.set(CSRF_FIELD, 'invalid');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(CSRF_FIELD, session.csrfToken);
      form.append('refundRef', 'another-ref');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'forbidden' });
      expect(read).not.toHaveBeenCalled();
      form.set('refundRef', 'selected-ref');
      await expect(entry.action(form)).resolves.toEqual({ kind: 'stale' });
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(session, 'selected-ref');
      expect(network).not.toHaveBeenCalled();
    } finally {
      storeSession = null;
      jest.restoreAllMocks();
    }
  },
);

const SHARED = CASES.filter(
  (entry) =>
    OWN_MECHANISM[entry.module] === undefined &&
    !ACKNOWLEDGEMENTS.includes(entry) &&
    !PURCHASE_LOOKUPS.includes(entry) &&
    !DIRECT.has(entry.key),
);
// The inventory module also exports a direct, signed form with no previous state.
const OWN_PREVIOUS = CASES.filter(
  ({ module, key }) => OWN_MECHANISM[module]?.[0] === 'PREVIOUS_STATE' && !DIRECT.has(key),
);

it('covers every export and holds unclassified actions to the shared rule', () => {
  expect(ACKNOWLEDGEMENTS).toHaveLength(1);
  expect(PURCHASE_LOOKUPS).toHaveLength(1);
  expect(SHARED).toContainEqual(
    expect.objectContaining({ module: INSURANCE_ACTIONS, exported: 'submitInsuranceReview' }),
  );
  expect(SHARED).toContainEqual(
    expect.objectContaining({
      module: 'apps/web/src/app/rewards/rules/actions.ts',
      exported: 'submitRewardRule',
    }),
  );
  expect(DIRECT_CASES.map(({ key }) => key).sort()).toEqual([...DIRECT.keys()].sort());
  const classified = [
    ...DIRECT_CASES,
    ...ACKNOWLEDGEMENTS,
    ...PURCHASE_LOOKUPS,
    ...SHARED,
    ...OWN_PREVIOUS,
    ...CASES.filter(({ module }) => OWN_MECHANISM[module]?.[0] === 'SERVER_STORE'),
  ];
  expect(classified.map(({ key }) => key).sort()).toEqual([...coveredActions(DISCOVERED)].sort());
  expect(CASES.length).toBeGreaterThan(30);
  // The 7 project commands and the 14 modules of PR-830 r2's follow-up table, at least.
  expect(SHARED.length).toBeGreaterThanOrEqual(35);
});

it('names only modules that exist in OWN_MECHANISM', () => {
  for (const module of Object.keys(OWN_MECHANISM)) expect(DISCOVERED.modules).toContain(module);
});

// Acknowledgement has no previous-state parameter. Replaying the same signed
// form must keep the original key and tenant, and uncertainty must stay visible.
describe.each(ACKNOWLEDGEMENTS)('$label (form-only acknowledgement)', ({ action }) => {
  const purpose = 'notification-read-recheck';
  const schema = z.object({ tag: z.string().min(1) });

  afterEach(() => {
    storeSession = null;
    jest.restoreAllMocks();
  });

  it.each(['UNCONFIRMED', 'IN_PROGRESS'])('does not confirm a retry of %s', async (kind) => {
    const { session, submissionId, form } = signedSubmission();
    const notificationId = `NTF_test_${kind}`;
    form.set('notification', notificationId);
    const other = {
      ...session,
      organizationId: 'ORG_OTHER',
      accessToken: actingAccessToken('ORG_OTHER', ['OPERATOR'], { sub: session.subject }),
    };
    const tag = pending.requestDigest(session, purpose, [session.organizationId, notificationId]);
    const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('lost reply'));
    if (kind === 'IN_PROGRESS') {
      network.mockImplementation(async () =>
        Response.json(
          { code: 'CONFLICT', message: 'pending' },
          { status: 409, headers: { 'retry-after': '1' } },
        ),
      );
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      const message = await action(form).then(
        () => {
          throw new Error('Expected an inbox recheck redirect');
        },
        (error: Error) => error.message,
      );
      const recheck = new URLSearchParams(message.split('?')[1]).get('recheck');
      expect(message).toBe(`NEXT_REDIRECT:${pageHref(session, '/activity-center', { recheck })}`);
      expect(verifyPayload(session, purpose, recheck, schema)).toEqual({ tag });
      expect(verifyPayload(other, purpose, recheck, schema)).toBeNull();
      const payload = Buffer.from(recheck!.split('.')[0]!, 'base64url').toString();
      expect(message + payload).not.toContain(notificationId);
      expect(network).toHaveBeenCalledTimes(attempt);
    }
    for (const [url, init] of network.mock.calls) {
      expect(String(url)).toBe(`http://gateway.test:3000/v1/notifications/${notificationId}/read`);
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(headers.get('idempotency-key')).toBe(submissionId);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
    }
    storeSession = null;
    await expect(action(form)).rejects.toThrow(new Error('NEXT_REDIRECT:/login'));
    expect(network).toHaveBeenCalledTimes(2);
  });
});

// A private read uses POST to keep references out of URLs. It has no previous state.
describe.each(PURCHASE_LOOKUPS)('$label (form-only purchase lookup)', ({ action }) => {
  const path = '/rewards#recent-grants';
  const orderId = 'ORD_' + '1'.repeat(26);
  const reference = { evaluationRef: 'a'.repeat(64), evaluatedAt: '2026-03-01T00:00:00.000Z' };
  const grantId = 'RWD_' + '2'.repeat(26);
  const linkLifetimeSeconds = 60 * 60;
  let network: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected dispatch'));
  });

  function recheckToken(session: WebSession): string {
    return signPayload(
      session,
      'reward-purchase-recheck',
      { ...reference, limit: 1 },
      linkLifetimeSeconds,
    );
  }

  afterEach(() => {
    storeSession = null;
    jest.restoreAllMocks();
  });

  it.each(['orderId', 'recheck'])(
    'redirects a valid %s to the signed purchase detail',
    async (field) => {
      const { session, form } = signedSubmission();
      jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      const recheck = field === 'recheck';
      form.set(field, recheck ? recheckToken(session) : orderId);
      network.mockResolvedValueOnce(
        Response.json({ organizationId: session.organizationId, userId: session.subject, grantId }),
      );
      const target = pageHref(session, path, {
        history: 'purchases',
        ...(recheck ? { limit: 1 } : {}),
        detail: signPayload(
          session,
          recheck ? 'reward-purchase:' + JSON.stringify({ limit: 1 }) : 'reward-purchase',
          { grantId },
          linkLifetimeSeconds,
        ),
        limit: recheck ? '1' : undefined,
      });
      await expect(action(form)).rejects.toThrow(new Error(`NEXT_REDIRECT:${target}`));
      expect(network).toHaveBeenCalledTimes(1);
      const [url, init] = network.mock.calls[0] ?? [];
      expect(String(url)).toBe(
        'http://gateway.test:3000/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
      );
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual(recheck ? reference : { orderId });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    },
  );

  it.each([{ organizationId: 'ORG_OTHER' }, { userId: 'another-user' }])(
    'withholds purchase detail for a mismatched owner %j',
    async (mismatch) => {
      const { session, form } = signedSubmission();
      form.set('orderId', orderId);
      network.mockResolvedValueOnce(
        Response.json({
          organizationId: session.organizationId,
          userId: session.subject,
          grantId,
          ...mismatch,
        }),
      );
      const target = pageHref(session, path, { history: 'purchases', lookup: 'unavailable' });
      await expect(action(form)).rejects.toThrow(new Error(`NEXT_REDIRECT:${target}`));
      expect(network).toHaveBeenCalledTimes(1);
    },
  );

  it('requires a session before dispatch', async () => {
    const { form } = signedSubmission();
    form.set('orderId', orderId);
    storeSession = null;
    await expect(action(form)).rejects.toThrow(new Error('NEXT_REDIRECT:/login?returnTo=/rewards'));
    expect(network).not.toHaveBeenCalled();
  });

  it.each(['submission', 'csrf', 'recheck', 'ambiguous input'])(
    'rejects invalid %s before dispatch',
    async (field) => {
      const { session, form } = signedSubmission();
      const other = {
        ...session,
        organizationId: 'ORG_OTHER',
        accessToken: actingAccessToken('ORG_OTHER', ['OPERATOR'], { sub: session.subject }),
      };
      if (field !== 'recheck') form.set('orderId', orderId);
      if (field === 'submission') form.set('submission', mintSubmissionId(other));
      if (field === 'csrf') form.set('csrf', 'stale');
      if (field === 'recheck' || field === 'ambiguous input') {
        form.set('recheck', recheckToken(field === 'recheck' ? other : session));
      }
      const target = pageHref(session, path, { history: 'purchases', lookup: 'stale' });
      await expect(action(form)).rejects.toThrow(new Error(`NEXT_REDIRECT:${target}`));
      expect(network).not.toHaveBeenCalled();
    },
  );
});

describe.each(SHARED)('$label (the shared rule)', (entry) => {
  it('a retry of an UNCONFIRMED send stays UNCONFIRMED, under the first correlation id', async () => {
    expect(await retry(entry, UNCONFIRMED)).toEqual(
      expect.objectContaining({ kind: 'UNCONFIRMED', correlationId: 'COR-FIRST' }),
    );
  });
  it('a retry of a send still IN_PROGRESS is UNCONFIRMED', async () => {
    expect(await retry(entry, IN_PROGRESS)).toEqual(
      expect.objectContaining({ kind: 'UNCONFIRMED', correlationId: 'COR-WAIT' }),
    );
  });
});

describe.each(OWN_PREVIOUS)('$label (its own previous-state rule)', (entry) => {
  it('a retry of an UNCONFIRMED send stays UNCONFIRMED', async () => {
    expect(await retry(entry, UNCONFIRMED)).toEqual(
      expect.objectContaining({ kind: 'UNCONFIRMED' }),
    );
  });
});

// Explicit fixtures are independent of writes: a newly classified write has no behaviour exemption.
type StoreMode = 'REPLAY' | 'RECONCILE' | 'PREVIOUS';
// prettier-ignore
const STORE_BEHAVIOURS: Readonly<Record<string, Readonly<Record<string, StoreMode>>>> = {
  'apps/web/src/app/projects/actions.ts': { submitCreateProject: 'REPLAY' },
  'apps/web/src/app/projects/[id]/need-add-actions.ts': { submitAddNeed: 'REPLAY' },
  'apps/web/src/app/procurement/demands/demand-actions.ts': {
    submitDemandRequest: 'REPLAY', submitContributionRequest: 'REPLAY',
  },
  'apps/web/src/app/wallet/actions.ts': { submitTopUp: 'PREVIOUS' },
  'apps/web/src/app/assets/actions.ts': { submitRegisterAsset: 'PREVIOUS' },
  'apps/web/src/app/drivers/actions.ts': { submitCreateDriver: 'PREVIOUS' },
  'apps/web/src/app/suppliers/supplier-actions.ts': {
    submitRegisterSupplier: 'RECONCILE', submitQualificationRequest: 'RECONCILE',
    submitApproveQualification: 'RECONCILE', submitRejectQualification: 'RECONCILE',
    submitSuspendSupplier: 'RECONCILE', submitReinstateSupplier: 'RECONCILE',
  },
};
const STORE_WRITES = CASES.filter(({ module, exported }) =>
  SERVER_STORE[module]?.writes.includes(exported),
);

// prettier-ignore
it.each(['submitEscape', 'toString', 'submitTopUp'])(
  'FU-191: refuses a new writes entry without its own fixture: %s', (write) => {
    const actionModule = 'apps/web/src/app/projects/actions.ts';
    const entry = SERVER_STORE[actionModule];
    const names = [...entry.writes, ...Object.keys(entry.exemptions), write];
    (entry.writes as string[]).push(write);
    try { expect(() => checkStoreExports(actionModule, names)).toThrow(); }
    finally { (entry.writes as string[]).pop(); }
  },
);

// Keep the gate/record fixtures together so every row's two behaviours are visible in one place.
// prettier-ignore
describe.each(STORE_WRITES)('$label (SERVER_STORE behaviour)', ({ action, exported, module }) => {
  afterEach(() => { storeSession = null; jest.restoreAllMocks(); });
  it.each(['UNCONFIRMED', 'IN_PROGRESS'])('retry of %s stays UNCONFIRMED; a held record sends nothing', async (kind) => {
    const mode = STORE_BEHAVIOURS[module]?.[exported];
    expect(mode).toBeDefined();
    const isContribution = exported === 'submitContributionRequest';
    const isDemand = exported === 'submitDemandRequest' || isContribution;
    const { session, submissionId, form } = signedSubmission(isDemand ? 'PROCUREMENT_USER' : 'OPERATOR');
    if (isContribution) {
      form.set(CONTRIBUTION_FIELD, signContribution(session, submissionId, { fromAggregation: 'AGG_RETRY' }));
    }
    for (const [key, value] of new URLSearchParams(
      'title=test&operationType=test&locationDescription=test&scopeOfWork=test&estimatedCost=1000&productId=PRD_01J00000000000000000000000&quantity=1&amountMinor=1000',
    )) form.set(key, value);
    form.set('replay', exported === 'submitCreateProject'
      ? mintCreateStamp(session, submissionId)
      : exported === 'submitAddNeed'
        ? needs.mintNeedStamp(session, submissionId, 'ID_1', 1)
        : mintDemandStamp(session, submissionId));
    if (exported === 'submitAddNeed') form.set('description', 'شرح نیاز آزمون');
    jest.spyOn(suppliers, 'openSupplierBaseline').mockImplementation((_session, _token, command) => ({
      command, supplierId: 'ID_1',
      qualificationId: /^(APPROVE|REJECT)/.test(command) ? 'QUA_1' : null,
      suspensionId: command === 'REINSTATE' ? 'SSP_1' : null,
    } as SupplierBaseline));
    const record: UnresolvedRequest = {
      id: 'a'.repeat(32), key: submissionId, digest: 'b'.repeat(64),
      deadline: null, inFlight: false, ref: null,
    };
    const read = jest.spyOn(pending, 'readUnresolved').mockResolvedValue({
      kind: 'PENDING', request: record, now: Date.now(),
    });
    const reserve = jest.spyOn(pending, 'reserveUnresolved').mockResolvedValue({
      kind: 'RESERVED', retry: true, now: Date.now(), deadline: Date.now() + 60000,
      attempt: {} as UnresolvedAttempt,
    });
    jest.spyOn(pending, 'settleUnresolved').mockResolvedValue(true);
    const refusal = {
      kind: 'UNAVAILABLE', status: 429, code: 'RATE_LIMIT_EXCEEDED', correlationId: 'COR-RETRY',
    } as const;
    const projectSend = jest.spyOn(projects, 'createProject').mockResolvedValue(refusal);
    const demandSend = jest.spyOn(demands, 'submitDemand').mockResolvedValue(refusal);
    const needSend = jest.spyOn(needs, 'addNeed').mockResolvedValue(refusal);
    const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected dispatch'));
    const ids = Array.from({ length: Math.max(0, action.length - 2) }, (_, i) => `ID_${i + 1}`);
    const previous = { kind, submissionId, correlationId: 'COR-FIRST' };
    // Store-native actions use the persisted retry marker/record; wallet also preserves previous state.
    if (mode === 'PREVIOUS') storeSession = null;
    expect(await action(...ids, previous, form)).toMatchObject({
      kind: 'UNCONFIRMED', ...(mode === 'PREVIOUS' ? { correlationId: 'COR-FIRST' } : {}),
    });
    if (isContribution) {
      expect(demandSend).toHaveBeenCalledTimes(1);
      expect(demandSend.mock.calls[0]?.[2]).toBe(submissionId);
      expect(network).not.toHaveBeenCalled();
    }
    storeSession = session;
    projectSend.mockClear(); demandSend.mockClear(); needSend.mockClear(); network.mockClear();
    reserve.mockResolvedValue({ kind: 'HELD', reason: 'OTHER_REQUEST', request: record });
    read.mockResolvedValue({
      kind: 'PENDING', now: Date.now(),
      request: { ...record, ref: module.includes('/assets/') ? assetRegistrationRequest.snapshot(session, submissionId, EMPTY_REGISTER_ASSET_FORM) : module.includes('/drivers/') ? driverCreationRequest.snapshot(session, submissionId, EMPTY_CREATE_DRIVER_FORM) : topUpSnapshot(session, 'ID_1', submissionId, '1000') },
    });
    expect(await action(...ids, { kind: 'IDLE' }, form)).toMatchObject({
      kind: mode === 'RECONCILE' ? 'UNCONFIRMED' : 'HELD',
    });
    expect(projectSend).not.toHaveBeenCalled();
    expect(demandSend).not.toHaveBeenCalled();
    expect(needSend).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });
});
