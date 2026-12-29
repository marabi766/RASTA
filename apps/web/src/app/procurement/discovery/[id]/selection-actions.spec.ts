/** @jest-environment node */
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { discoveryViews } from '@/server/rfq-capability';
import { rankedQuotationTag, type RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { requestRfqApproval, reviewRfqApproval } from '@/server/rfq-approval-request';
import { buyerApproval } from '@/server/rfq-buyer-transport';
import { isBoundSubmissionId } from '@/server/submission';
import {
  submitRfqApprovalReceiptLookup,
  submitRfqApprovalPreview,
  submitRfqApprovalRequest,
} from './selection-actions';

jest.mock('@/server/rfq-buyer-transport', () => ({
  buyerApproval: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
}));
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init, fetchImpl) =>
    actual.credentialFetch(
      input,
      init,
      fetchImpl ?? (String(input).endsWith('/purchase-order-approvals') ? history : gateway),
    );
  return { ...actual, credentialFetch };
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const history = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const runtime = jest.requireActual<typeof import('@/server/rfq-buyer-transport')>(
  '@/server/rfq-buyer-transport',
);
const buyer: WebSession = {
  subject: 'test',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
  accessTokenExpiresAt: 2000000000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1900000000,
};
const rfq: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  version: 4,
  status: 'EVALUATED',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'part',
  totalQuantity: 3,
  procurementNature: 'INQUIRY',
  issuedAt: '2026-12-10T08:00:00.000Z',
  quotationClosingAt: '2026-12-15T08:00:00.000Z',
  closedAt: '2026-12-15T08:00:00.000Z',
  cancelledAt: null,
  buyerFields: false,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
};
const first = {
  quotationId: 'QOT_01J00000000000000000000001',
  supplierOrganizationId: 'ORG-B',
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
};
const second = {
  quotationId: 'QOT_01J00000000000000000000002',
  supplierOrganizationId: 'ORG-C',
  unitPriceMinor: '60',
  amountMinor: '180',
};
const step = {
  stepOrder: 2,
  authorityOrganizationId: 'ORG-D',
  role: 'ORGANIZATION_ADMIN',
  label: 'تأیید مدیر',
};
const last = { ...step, stepOrder: 4, role: 'PROCUREMENT_USER', label: 'بازبینی خرید' };
const terms = {
  rfqId: rfq.id,
  rfqVersion: 4,
  revision: 2,
  quantity: 3,
  ...first,
  steps: [step, last],
};
const unavailable = { kind: 'UNAVAILABLE' };
const root = `http://gateway.test:3000/v1/rfqs/${rfq.id}`;
const rejected = { status: 'REJECTED', currentStepOrder: null, steps: [step], terms: null };

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN,FLEET_MANAGER',
  });
  gateway.mockReset();
  history.mockReset().mockImplementation(gateway);
  jest.mocked(buyerApproval).mockReset().mockImplementation(runtime.buyerApproval);
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

function form(id = first.quotationId, reason = '', session: WebSession = buyer): FormData {
  const data = new FormData();
  data.set('csrf', session.csrfToken);
  data.set('context', pageContext(session));
  data.set('rfqId', rfq.id);
  data.set('version', String(rfq.version));
  data.set('quotationTag', rankedQuotationTag(rfq, id));
  data.set('justification', reason);
  return data;
}

function answer(value: unknown, status = 200): void {
  gateway.mockImplementationOnce(async () => Response.json(value, { status }));
}

function frozen(tied = false, leading = first): void {
  answer(rfq);
  bids(tied, leading);
}

function bids(tied = false, leading = first): void {
  answer({
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: [
      { quotationId: first.quotationId, rank: 1, tied, totalScaled: '10000000' },
      {
        quotationId: second.quotationId,
        rank: tied ? 1 : 2,
        tied,
        totalScaled: tied ? '10000000' : '0',
      },
    ],
  });
  answer({
    rfqId: rfq.id,
    opened: true,
    count: 2,
    items: [leading, second].map(({ quotationId, supplierOrganizationId, unitPriceMinor }) => ({
      quotationId,
      supplierOrganizationId,
      status: 'SUBMITTED',
      receivedAt: '2026-12-12T08:00:00.000Z',
      content: { unitPriceMinor, answers: [{ criterionCode: 'QUALITY', answer: 'مناسب' }] },
    })),
  });
}

it('rechecks each finalist and posts only the preview command without a replay key', async () => {
  for (const bid of [first, second]) {
    const reason = bid === first ? '' : '  ا\u0653ماده\r\nتحویل  ';
    frozen();
    answer({ ...terms, ...bid });
    answer(rfq);
    answer({ items: bid === first ? [] : [rejected] });
    expect(await submitRfqApprovalPreview(form(bid.quotationId, reason))).toEqual({
      kind: 'PREVIEW',
      data: { ...terms, ...bid },
    });
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      [root, 'GET'],
      [root + '/evaluation', 'GET'],
      [root + '/quotations', 'GET'],
      [root + '/purchase-order/approval-preview', 'POST'],
      [root, 'GET'],
      [root + '/purchase-order-approvals', 'GET'],
    ]);
    for (const [, init] of gateway.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(JSON.parse(String(gateway.mock.calls[3]?.[1]?.body))).toEqual({
      expectedVersion: 4,
      quotationId: bid.quotationId,
      ...(reason ? { justification: 'آماده\nتحویل' } : {}),
    });
    gateway.mockClear();
  }
});

it.each([
  { status: 'PENDING', currentStepOrder: step.stepOrder },
  { status: 'APPROVED', currentStepOrder: null },
])(
  'discards the competing preview for a $status selection at the same RFQ version',
  async (round) => {
    frozen();
    answer({ ...terms, ...second });
    answer(rfq);
    answer({ items: [rejected, { ...round, steps: [step], terms: null }] });
    expect(await submitRfqApprovalPreview(form(second.quotationId, 'موجودی کافی'))).toEqual({
      kind: 'SELECTION_EXISTS',
    });
    expect(gateway).toHaveBeenCalledTimes(6);
  },
);

it.each([
  { organizationId: 'ORG-E' },
  { version: 5 },
  { status: 'AWARDED' },
  { totalQuantity: 4 },
  { aggregationId: 'AGG-2' },
  { productId: 'other-part' },
])('withholds the preview before reading history if the buyer RFQ changed %j', async (change) => {
  frozen();
  answer(terms);
  answer({ ...rfq, ...change });
  expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(5);
});

it.each([200, 403, 503])('withholds the preview for unverified history (%i)', async (status) => {
  frozen();
  answer(terms);
  answer(rfq);
  answer({ items: [{ ...rejected, status: 'PENDING', terms: second }] }, status);
  expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(6);
});

it.each([
  ['csrf', 'wrong'],
  ['context', 'wrong'],
  ['rfqId', '../RFQ-1'],
  ['quotationId', first.quotationId],
  ['justification', '\u202e'],
  ['justification', 'ف'.repeat(2001)],
])('rejects invalid or injected %s before any read', async (field, value) => {
  const data = form();
  data.set(field, value);
  expect(await submitRfqApprovalPreview(data)).toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses duplicate fields, expired sessions, changed organizations and unauthorized principals', async () => {
  const data = form();
  data.append('csrf', buyer.csrfToken);
  expect(await submitRfqApprovalPreview(data)).toEqual(unavailable);
  const session = jest.mocked(currentSession);
  session.mockResolvedValueOnce(null);
  expect(await submitRfqApprovalPreview(form())).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
  for (const [org, roles, claims] of [
    ['ORG-E', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['ORGANIZATION_ADMIN'], {}],
    ['ORG-A', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['ORGANIZATION_ADMIN', 'AUDITOR'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['SUPPLIER'], { rasta_uid: 'USR-test' }],
  ] as const) {
    session.mockResolvedValueOnce({
      ...buyer,
      organizationId: org,
      accessToken: actingAccessToken(org, roles, claims),
    });
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it.each([{ organizationId: 'ORG-E' }, { version: 5, status: 'AWARDED' }])(
  'stops at a foreign or changed RFQ %j',
  async (change) => {
    answer({ ...rfq, ...change });
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('rejects stale input and an unranked tag before price reads', async () => {
  answer(rfq);
  const stale = form();
  stale.set('version', '3');
  expect(await submitRfqApprovalPreview(stale)).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(1);
  frozen();
  expect(await submitRfqApprovalPreview(form('QOT-other'))).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each([first, second])(
  'requires visible justification for tied or lower ranked $quotationId',
  async (bid) => {
    frozen(bid === first);
    expect(await submitRfqApprovalPreview(form(bid.quotationId, '\u200c\u064e'))).toEqual(
      unavailable,
    );
    expect(gateway).toHaveBeenCalledTimes(3);
  },
);

it.each([403, 409, 422, 503])(
  'withholds stale or denied preview without retry on %i',
  async (status) => {
    frozen();
    answer({ message: 'private', ...terms }, status);
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(4);
  },
);

it.each([
  { rfqId: 'RFQ_01J00000000000000000000003' },
  { rfqVersion: 3 },
  { quotationId: second.quotationId },
  { revision: 0 },
  { supplierOrganizationId: 'ORG-E' },
  { quantity: 4 },
  { unitPriceMinor: '9007199254740992' },
  { amountMinor: '27021597764222978' },
  { steps: [] },
  { steps: [last, step] },
  { steps: [{ ...step, stepOrder: 21 }] },
  { steps: [step, step] },
  { steps: [{ ...step, role: 'AUDITOR' }] },
  { steps: [{ ...step, minAmountMinor: '1' }] },
  { justification: 'private' },
])('withholds malformed or mismatched terms (case %#)', async (change) => {
  frozen();
  answer({ ...terms, ...change });
  expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(4);
});

describe('isolated buyer action composition', () => {
  const command = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const approvalId = 'POA_01J00000000000000000000000';
  const pending = { ...rejected, status: 'PENDING', currentStepOrder: step.stepOrder };

  beforeEach(() => {
    command.mockReset();
    jest.mocked(buyerApproval).mockReturnValue(runtime.buyerApproval(command));
  });

  function readableConfirmation(input: FormData): unknown {
    const [body] = String(input.get('confirmation')).split('.');
    return JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8'));
  }

  async function reviewedGroup(session: WebSession = buyer): Promise<FormData> {
    const input = form(first.quotationId, '', session);
    frozen();
    answer(terms);
    answer(rfq);
    answer({ items: [rejected] });
    const review = await submitRfqApprovalPreview(input);
    expect(review).toEqual({ kind: 'PREVIEW', data: terms, confirmation: expect.any(String) });
    if (review.kind !== 'PREVIEW' || !review.confirmation) throw new Error('Missing confirmation');
    expect(command).not.toHaveBeenCalled();
    input.set('confirmation', review.confirmation);
    input.set('confirmed', 'yes');
    gateway.mockClear();
    return input;
  }

  it('sends one keyed request for the reviewed group and policy, then stops on pending history', async () => {
    const input = await reviewedGroup();
    answer(rfq);
    answer({ items: [rejected] });
    bids();
    answer(terms);
    command.mockResolvedValueOnce(Response.json({ approvalId }, { status: 202 }));
    expect(await submitRfqApprovalRequest(input)).toEqual({ kind: 'PENDING', approvalId });
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      [root, 'GET'],
      [root + '/purchase-order-approvals', 'GET'],
      [root + '/evaluation', 'GET'],
      [root + '/quotations', 'GET'],
      [root + '/purchase-order/approval-preview', 'POST'],
    ]);
    for (const [, init] of gateway.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(command).toHaveBeenCalledTimes(1);
    const [url, init] = command.mock.calls[0] ?? [];
    expect(String(url)).toBe(root + '/purchase-order');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
    expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
    expect(isBoundSubmissionId(headers.get('idempotency-key'), buyer)).toBe(true);
    expect(readableConfirmation(input)).toMatchObject({
      submissionId: headers.get('idempotency-key'),
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedVersion: rfq.version,
      expectedRevision: terms.revision,
      quotationId: first.quotationId,
    });

    gateway.mockClear();
    answer(rfq);
    answer({ items: [rejected, pending] });
    expect(await submitRfqApprovalRequest(input)).toEqual({ kind: 'SELECTION_EXISTS' });
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 200, outcome: { kind: 'SUBMITTED', approvalId } },
    { status: 403, outcome: { kind: 'UNKNOWN_OUTCOME' } },
  ])(
    'looks up a lost response on the buyer transport without resubmitting (HTTP $status)',
    async ({ status, outcome }) => {
      const input = await reviewedGroup();
      answer(rfq);
      answer({ items: [rejected] });
      bids();
      answer(terms);
      command.mockRejectedValueOnce(new TypeError('response lost'));
      expect(await submitRfqApprovalRequest(input)).toEqual({ kind: 'UNKNOWN_OUTCOME' });
      expect(command).toHaveBeenCalledTimes(1);

      gateway.mockClear();
      history.mockClear();
      command.mockResolvedValueOnce(Response.json({ approvalId }, { status }));
      expect(await submitRfqApprovalReceiptLookup(input)).toEqual(outcome);
      expect(command.mock.calls.map(([url]) => String(url))).toEqual([
        root + '/purchase-order',
        root + '/purchase-order/receipt',
      ]);
      const original = command.mock.calls[0]?.[1];
      const lookup = command.mock.calls[1]?.[1];
      expect(lookup).toMatchObject({ method: 'POST', body: original?.body });
      const key = new Headers(original?.headers).get('idempotency-key');
      expect(isBoundSubmissionId(key, buyer)).toBe(true);
      expect(new Headers(lookup?.headers).get('idempotency-key')).toBe(key);
      expect(gateway).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['quotationTag', second.quotationId],
    ['justification', 'تغییر انتخاب'],
    ['csrf', 'invalid'],
    ['aggregationId', 'AGG-2'],
    ['transport', 'enabled'],
  ])('stops a changed or injected %s before gateway access', async (name, value) => {
    const input = await reviewedGroup();
    input.set(name, name === 'quotationTag' ? rankedQuotationTag(rfq, value) : value);
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    expect(gateway).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    { aggregationId: 'AGG-2' },
    { productId: 'other-part' },
    { totalQuantity: 4 },
    { organizationId: 'ORG-B' },
  ])('rejects a changed grouped demand at the same RFQ version %j', async (change) => {
    const input = await reviewedGroup();
    answer({ ...rfq, ...change });
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    [200, { items: [pending] }, 'SELECTION_EXISTS'],
    [200, { items: [{ ...rejected, status: 'APPROVED' }] }, 'SELECTION_EXISTS'],
    [200, { items: [{ ...pending, terms: first }] }, 'UNAVAILABLE'],
    [403, { message: 'private' }, 'UNAVAILABLE'],
    [503, { message: 'private' }, 'UNAVAILABLE'],
  ] as const)(
    'blocks any POST for active or unverified history (case %#)',
    async (status, data, kind) => {
      const input = await reviewedGroup();
      answer(rfq);
      answer(data, status);
      expect(await submitRfqApprovalRequest(input)).toEqual({ kind });
      expect(gateway.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual(
        [
          [root, 'GET'],
          [root + '/purchase-order-approvals', 'GET'],
        ],
      );
      expect(command).not.toHaveBeenCalled();
    },
  );

  it('binds a redacted demand without disclosing its ID or prices in the confirmation', async () => {
    const issuer = {
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['FLEET_MANAGER'], { rasta_uid: 'USR-test' }),
    };
    expect(discoveryViews(issuer)).toEqual(['buyer']);
    jest.mocked(currentSession).mockResolvedValue(issuer);
    const input = await reviewedGroup(issuer);
    expect(readableConfirmation(input)).toEqual({
      submissionId: expect.any(String),
      group: expect.stringMatching(/^[\w-]{43}$/),
      terms: expect.stringMatching(/^[\w-]{43}$/),
      quotationId: first.quotationId,
      expectedRevision: terms.revision,
      exp: expect.any(Number),
    });
    answer({ ...rfq, aggregationId: 'AGG-2' });
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(command).not.toHaveBeenCalled();
  });

  it('requires the same policy revision even when the quote still matches', async () => {
    const input = await reviewedGroup();
    answer(rfq);
    answer({ items: [] });
    bids();
    answer({ ...terms, revision: terms.revision + 1 });
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(5);
    expect(command).not.toHaveBeenCalled();
  });

  it('loses command capability when the server binding is removed between actions', async () => {
    const input = await reviewedGroup();
    jest.mocked(buyerApproval).mockImplementation(runtime.buyerApproval);
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    expect(gateway).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });
});

describe('frozen purchase approval request', () => {
  const post = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const approvalId = 'POA_01J00000000000000000000000';
  const reason = 'تحویل زودتر قطعات';

  beforeEach(() => {
    post.mockReset();
    // Bind receipt calls explicitly so the proof checks run with an enabled transport.
    jest.mocked(buyerApproval).mockReturnValue(runtime.buyerApproval(gateway));
    // Keep bid and policy calls independently observable from the history guard.
    history.mockImplementation(async () => Response.json({ items: [] }));
  });

  async function confirmed(
    text = reason,
    session: WebSession = buyer,
    bid = first,
  ): Promise<FormData> {
    frozen();
    answer({ ...terms, ...bid });
    answer(rfq);
    const input = form(bid.quotationId, text, session);
    const review = await reviewRfqApproval(session, input, post);
    if (review.kind !== 'PREVIEW' || !review.confirmation) throw new Error('Missing confirmation');
    input.set('confirmation', review.confirmation);
    input.set('confirmed', 'yes');
    gateway.mockClear();
    history.mockClear();
    return input;
  }

  it('keeps production closed even with a valid proof and checks the session first', async () => {
    const input = await confirmed();
    jest.mocked(buyerApproval).mockImplementation(runtime.buyerApproval);
    expect(await submitRfqApprovalRequest(input)).toEqual(unavailable);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    jest.mocked(buyerApproval).mockClear();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    expect(await submitRfqApprovalRequest(input)).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    expect(buyerApproval).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not retry or report a receipt when a competing selection wins after review', async () => {
    const evaluator: WebSession = {
      ...buyer,
      subject: 'second',
      username: 'evaluator',
      csrfToken: 'test-second-csrf',
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
        sub: 'second',
        rasta_uid: 'USR-second',
      }),
    };
    const winner = await confirmed();
    const input = await confirmed(reason, evaluator, second);
    frozen();
    answer(terms);
    post.mockResolvedValueOnce(Response.json({ approvalId }, { status: 202 }));
    expect(await requestRfqApproval(buyer, winner, post)).toEqual({ kind: 'PENDING', approvalId });
    frozen();
    answer({ ...terms, ...second });
    post.mockResolvedValueOnce(
      Response.json(
        {
          code: 'CONFLICT',
          message: 'Conflict',
          details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE', message: 'Stale selection' }],
        },
        { status: 409 },
      ),
    );
    expect(await requestRfqApproval(evaluator, input, post)).toEqual(unavailable);
    expect(post).toHaveBeenCalledTimes(2);
    expect(gateway).toHaveBeenCalledTimes(8);
    expect(history).toHaveBeenCalledTimes(2);
    const sent = post.mock.calls[1]?.[1];
    const headers = new Headers(sent?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + evaluator.accessToken);
    expect(isBoundSubmissionId(headers.get('idempotency-key'), evaluator)).toBe(true);
    expect(isBoundSubmissionId(headers.get('idempotency-key'), buyer)).toBe(false);
    expect(JSON.parse(String(sent?.body))).toEqual({
      expectedVersion: rfq.version,
      expectedRevision: terms.revision,
      quotationId: second.quotationId,
      justification: reason,
    });
  });

  it('rechecks the exact terms and sends one tenant-bound keyed command for a pending receipt', async () => {
    const input = await confirmed('  ا\u0653ماده\r\nتحویل  ');
    frozen();
    answer(terms);
    post.mockResolvedValueOnce(Response.json({ approvalId }, { status: 202 }));
    expect(await requestRfqApproval(buyer, input, post)).toEqual({ kind: 'PENDING', approvalId });
    expect(gateway).toHaveBeenCalledTimes(4);
    expect(history).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0] ?? [];
    expect(String(url)).toBe(root + '/purchase-order');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
    expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
    expect(isBoundSubmissionId(headers.get('idempotency-key'), buyer)).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedVersion: rfq.version,
      expectedRevision: terms.revision,
      quotationId: first.quotationId,
      justification: 'آماده\nتحویل',
    });
    expect(JSON.parse(String(gateway.mock.calls[3]?.[1]?.body))).not.toHaveProperty(
      'expectedRevision',
    );
  });

  it.each([
    { text: '  ا\u0653ماده\r\nتحویل  ', loss: 'truncated' },
    { text: '', loss: 'truncated' },
    { text: reason, loss: 'disconnected' },
  ])(
    'recovers revision 2 after a $loss response using only the original keyed selection (case $#)',
    async ({ text, loss }) => {
      const input = await confirmed(text);
      frozen();
      answer(terms);
      if (loss === 'disconnected') post.mockRejectedValueOnce(new TypeError('response lost'));
      else post.mockResolvedValueOnce(new Response('{"approvalId":', { status: 202 }));
      expect(await requestRfqApproval(buyer, input, post)).toEqual({ kind: 'UNKNOWN_OUTCOME' });
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(history).toHaveBeenCalledTimes(1);
      const original = post.mock.calls[0]?.[1];
      expect(JSON.parse(String(original?.body))).toMatchObject({
        quotationId: first.quotationId,
        expectedRevision: 2,
      });
      gateway.mockClear();
      answer({ approvalId });
      expect(await submitRfqApprovalReceiptLookup(input)).toEqual({
        kind: 'SUBMITTED',
        approvalId,
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(gateway).toHaveBeenCalledTimes(1);
      const [url, init] = gateway.mock.calls[0] ?? [];
      expect(String(url)).toBe(root + '/purchase-order/receipt');
      expect(JSON.parse(String(init?.body))).toMatchObject({ expectedRevision: terms.revision });
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        cache: 'no-store',
        body: original?.body,
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
      const key = headers.get('idempotency-key');
      expect(isBoundSubmissionId(key, buyer)).toBe(true);
      expect(key).toBe(new Headers(original?.headers).get('idempotency-key'));
    },
  );

  it.each([
    [404, { code: 'NOT_FOUND' }],
    [403, { code: 'FORBIDDEN' }],
    [200, { approvalId, ...terms }],
    [200, { approvalId: 'invalid' }],
    [202, { approvalId }],
    [503, { message: 'private' }],
    [0, null],
  ] as const)('leaves a missing or untrusted receipt uncertain (case %#)', async (status, body) => {
    const input = await confirmed();
    if (status) answer(body, status);
    else gateway.mockRejectedValueOnce(new Error('private'));
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual({ kind: 'UNKNOWN_OUTCOME' });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).toBe(root + '/purchase-order/receipt');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps one key across a replay of the same proof and omits an empty reason', async () => {
    const input = await confirmed('');
    for (let attempt = 0; attempt < 2; attempt++) {
      frozen();
      answer(terms);
      post.mockResolvedValueOnce(Response.json({ approvalId }, { status: 202 }));
      await requestRfqApproval(buyer, input, post);
    }
    const keys = post.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('idempotency-key'),
    );
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(JSON.parse(String(post.mock.calls[0]?.[1]?.body))).toEqual({
      expectedVersion: rfq.version,
      expectedRevision: terms.revision,
      quotationId: first.quotationId,
    });
  });

  it.each([
    ['confirmed', 'no'],
    ['confirmation', 'forged'],
    ['csrf', 'other'],
    ['context', 'foreign'],
    ['rfqId', 'RFQ_01J00000000000000000000003'],
    ['version', '5'],
    ['quotationTag', second.quotationId],
    ['justification', 'ویرایش'],
    ['amountMinor', '1'],
    ['expectedRevision', '3'],
    ['submissionId', 'other'],
    ['quotationId', second.quotationId],
  ])('refuses changed or injected %s without any reads or writes', async (name, value) => {
    const input = await confirmed();
    input.set(name, name === 'quotationTag' ? rankedQuotationTag(rfq, value) : value);
    expect(await requestRfqApproval(buyer, input, post)).toEqual(unavailable);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    expect(gateway).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['confirmed', 'confirmation', 'quotationTag'])('rejects duplicate %s', async (name) => {
    const input = await confirmed();
    input.append(name, String(input.get(name)));
    expect(await requestRfqApproval(buyer, input, post)).toEqual(unavailable);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    expect(gateway).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('rechecks the tenant, actor, session and issuing capability before reading prices', async () => {
    const input = await confirmed();
    for (const change of [
      { subject: 'other' },
      { csrfToken: 'new' },
      {
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
      },
      {
        accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-other' }),
      },
      {
        accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'AUDITOR'], {
          rasta_uid: 'USR-test',
        }),
      },
    ]) {
      expect(await requestRfqApproval({ ...buyer, ...change }, input, post)).toEqual(unavailable);
      jest.mocked(currentSession).mockResolvedValueOnce({ ...buyer, ...change });
      expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    }
    expect(gateway).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a confirmed selection when the same buyer loses issuing authority', async () => {
    const input = await confirmed();
    const formerIssuer: WebSession = {
      ...buyer,
      accessToken: actingAccessToken(buyer.organizationId, ['PROCUREMENT_USER'], {
        rasta_uid: 'USR-test',
      }),
    };

    expect(await requestRfqApproval(formerIssuer, input, post)).toEqual(unavailable);
    jest.mocked(currentSession).mockResolvedValueOnce(formerIssuer);
    expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
    expect(gateway).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects an expired confirmation before reading any bid', async () => {
    const input = await confirmed();
    const sixMinutes = 6 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + sixMinutes);
    try {
      expect(await requestRfqApproval(buyer, input, post)).toEqual(unavailable);
      expect(await submitRfqApprovalReceiptLookup(input)).toEqual(unavailable);
      expect(gateway).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('blocks a one-rial unit price change even if the new quote and preview agree', async () => {
    const input = await confirmed();
    const changed = { unitPriceMinor: '9007199254740994', amountMinor: '27021597764222982' };
    frozen(false, { ...first, ...changed });
    answer({ ...terms, ...changed });
    expect(await requestRfqApproval(buyer, input, post)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(4);
    expect(history).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([{ revision: 3 }, { steps: [last] }])(
    'stops on changed frozen terms %j',
    async (change) => {
      const input = await confirmed();
      frozen();
      answer({ ...terms, ...change });
      expect(await requestRfqApproval(buyer, input, post)).toEqual(unavailable);
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(history).toHaveBeenCalledTimes(1);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([
    [202, { approvalId, ...terms }],
    [202, { approvalId: 'invalid' }],
    [200, { approvalId }],
    [503, { message: 'private' }],
    [0, null],
  ] as const)(
    'does not retry or disclose an uncertain response (case %#)',
    async (status, body) => {
      const input = await confirmed();
      frozen();
      answer(terms);
      if (status) post.mockResolvedValueOnce(Response.json(body, { status }));
      else post.mockRejectedValueOnce(new Error('private'));
      expect(await requestRfqApproval(buyer, input, post)).toEqual({ kind: 'UNKNOWN_OUTCOME' });
      expect(post).toHaveBeenCalledTimes(1);
    },
  );
});
