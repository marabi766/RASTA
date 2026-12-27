/** @jest-environment node */
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { rfqProfile } from '@/test/procurement/profiles';
import { taggedReceipt } from '@/test/procurement/quotation-receipt';
import { actingAccessToken } from '@/test/session-token';
import type * as transport from './credential-fetch';
import {
  mintQuotation,
  readQuotation,
  writeQuotation,
  type QuotationReceipt,
} from './rfq-quotation';
import { fetchRfq, type RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { signPayload } from './signed-payload';

jest.mock('./credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('./credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-quotation-test-session-key',
  RASTA_PROVINCE_PROFILE: rfqProfile,
});

const supplier: WebSession = {
  subject: 'user',
  username: 'supplier',
  organizationId: 'ORG-B',
  accessToken: actingAccessToken('ORG-B', ['SUPPLIER']),
  accessTokenExpiresAt: 1900000600,
  refreshToken: 'refresh',
  csrfToken: 'csrf',
  issuedAt: 1900000000,
};
const rfq = {
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'product',
  version: 1,
  procurementNature: 'INQUIRY',
  status: 'PUBLISHED',
  totalQuantity: 3,
  issuedAt: '2026-12-16T08:00:00.000500Z',
  quotationClosingAt: '2026-12-16T08:01:00.000900Z',
  closedAt: null,
  cancelledAt: null,
  criteria: [
    { code: 'Q', label: 'کیفیت', weightBp: 10000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
  ],
};
const submitted: QuotationReceipt = {
  quotationId: 'QOT-1',
  rfqId: rfq.id,
  status: 'SUBMITTED',
  revision: 1,
  receivedAt: '2026-12-16T08:00:10.000500Z',
  contentCommitment: 'a'.repeat(64),
  receipt: 'b'.repeat(64),
  withdrawnAt: null,
};
const beforeIssue = '2026-12-16T11:30:00.000499+03:30';
const atIssue = '2026-12-16T11:30:00.0005+03:30';
const beforeReceipt = '2026-12-16T11:30:10.000499+03:30';
const atReceipt = '2026-12-16T11:30:10.0005+03:30';
const beforeClose = '2026-12-16T11:31:00.000899+03:30';
const atClose = '2026-12-16T11:31:00.0009+03:30';
const revised = { ...submitted, revision: 2, receipt: 'c'.repeat(64) };
const withdrawn: QuotationReceipt = {
  ...submitted,
  status: 'WITHDRAWN',
  withdrawnAt: beforeClose,
};

let detail: RfqDetail;
beforeEach(async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-16T08:00:59.999Z') });
  gateway.mockResolvedValueOnce(Response.json(rfq));
  const result = await fetchRfq(supplier, rfq.id, 'SUPPLIER');
  if (result.kind !== 'OK') throw new Error('Expected supplier projection');
  detail = result.data;
  gateway.mockClear();
});
afterEach(() => {
  gateway.mockReset();
  jest.useRealTimers();
});

it.each([
  { ...submitted, receivedAt: beforeIssue },
  { ...submitted, receivedAt: atClose },
  { ...withdrawn, withdrawnAt: beforeReceipt },
  { ...withdrawn, withdrawnAt: atClose },
])('withholds invalid receipt and form on read (case %#)', async (receipt) => {
  gateway.mockImplementationOnce(async (_, init) => Response.json(taggedReceipt(receipt, init)));
  expect(await readQuotation(supplier, detail)).toBeNull();
});

it.each([
  { ...submitted, receivedAt: atIssue },
  { ...submitted, receivedAt: beforeClose },
  { ...withdrawn, withdrawnAt: atReceipt },
  withdrawn,
])('reads precise instants without rounding (case %#)', async (receipt) => {
  gateway.mockImplementationOnce(async (_, init) => Response.json(taggedReceipt(receipt, init)));
  const snapshot = await readQuotation(supplier, detail);
  if (!snapshot || 'kind' in snapshot) throw new Error('Expected a verified quotation');
  expect(snapshot.receipt).toEqual(receipt);
  expect(snapshot.fields === null).toBe(receipt.status === 'WITHDRAWN');
});

it('does not authorize a quotation on an impossible published version', () => {
  expect(mintQuotation(supplier, { ...detail, version: 999 })).toBeNull();
});

function formFor(operation: 'NEW' | 'REVISE' | 'WITHDRAW', actor = supplier): FormData {
  const fields = mintQuotation(actor, detail, operation === 'NEW' ? null : submitted);
  if (!fields) throw new Error('Expected quotation fields');
  expect(fields.totalQuantity).toBe(rfq.totalQuantity);
  const form = new FormData();
  form.set(CSRF_FIELD, fields.csrfToken);
  form.set(BASELINE_FIELD, fields.baseline);
  form.set('operation', operation);
  if (operation !== 'NEW') form.set('expectedRevision', '1');
  if (operation === 'WITHDRAW') form.set('confirm', 'yes');
  else {
    form.set('unitPriceMinor', '۱۲۳');
    form.set('answer.Q', 'بله');
  }
  return form;
}

it.each(['NEW', 'REVISE'] as const)(
  'rejects %s overflow using the published quantity',
  async (operation) => {
    const form = formFor(operation);
    form.set('unitPriceMinor', '3074457345618258603');
    gateway.mockResolvedValueOnce(Response.json(rfq));
    expect(await writeQuotation(supplier, form)).toEqual({ kind: 'INVALID' });
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('rejects a client-supplied quantity before writing a sealed quotation', async () => {
  const form = formFor('NEW');
  form.set('totalQuantity', '1');
  gateway.mockResolvedValueOnce(Response.json(rfq));
  expect(await writeQuotation(supplier, form)).toEqual({ kind: 'INVALID' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each(['REVISE', 'WITHDRAW'] as const)(
  'will not rebase %s on a client-supplied revision',
  async (operation) => {
    const form = formFor(operation);
    form.set('expectedRevision', '۲');
    gateway.mockResolvedValueOnce(Response.json(rfq));
    expect(await writeQuotation(supplier, form)).toEqual({ kind: 'INVALID' });
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ['REVISE', 409, 'OPTIMISTIC_LOCK_FAILED', null],
  ['WITHDRAW', 409, 'OPTIMISTIC_LOCK_FAILED', null],
  ['REVISE', 422, 'BUSINESS_RULE_VIOLATION', 'QUOTATION_NOT_SUBMITTED'],
  ['WITHDRAW', 422, 'BUSINESS_RULE_VIOLATION', 'QUOTATION_NOT_SUBMITTED'],
] as const)(
  'retires a stale %s on %i %s without echoing details',
  async (operation, status, code, reason) => {
    const message = 'private quotation details';
    const details = reason ? [{ path: 'quotation', code: reason, message }] : undefined;
    gateway.mockResolvedValueOnce(Response.json(rfq));
    gateway.mockResolvedValueOnce(
      Response.json({ code, message, details, correlationId: 'COR-1' }, { status }),
    );
    expect(await writeQuotation(supplier, formFor(operation))).toEqual({
      kind: 'REFUSED',
      reason: 'STALE_RECEIPT',
    });
    expect(gateway).toHaveBeenCalledTimes(2);
  },
);

it('does not classify a different business refusal as a stale receipt by its text', async () => {
  gateway.mockResolvedValueOnce(Response.json(rfq));
  gateway.mockResolvedValueOnce(
    Response.json(
      {
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'QUOTATION_NOT_SUBMITTED',
        correlationId: 'COR-1',
      },
      { status: 422 },
    ),
  );
  expect(await writeQuotation(supplier, formFor('REVISE'))).toEqual({ kind: 'REJECTED' });
});

it.each([
  ['NEW', { ...submitted, receivedAt: beforeIssue }, false],
  ['NEW', { ...submitted, receivedAt: atClose }, false],
  ['NEW', { ...submitted, receivedAt: atIssue }, true],
  ['NEW', { ...submitted, receivedAt: beforeClose }, true],
  ['REVISE', { ...revised, receivedAt: beforeReceipt }, false],
  ['REVISE', { ...revised, receivedAt: atReceipt }, true],
  ['REVISE', { ...revised, receivedAt: beforeClose }, true],
  ['REVISE', { ...revised, receivedAt: atClose }, false],
  ['WITHDRAW', { ...withdrawn, receivedAt: beforeReceipt }, false],
  ['WITHDRAW', { ...withdrawn, receivedAt: atReceipt }, true],
  ['WITHDRAW', { ...withdrawn, receivedAt: '2026-12-16T08:00:10.000501Z' }, false],
  ['WITHDRAW', { ...withdrawn, withdrawnAt: beforeReceipt }, false],
  ['WITHDRAW', { ...withdrawn, withdrawnAt: atReceipt }, true],
  ['WITHDRAW', { ...withdrawn, withdrawnAt: atClose }, false],
  ['WITHDRAW', { ...withdrawn, contentCommitment: 'd'.repeat(64) }, false],
] as const)(
  'checks %s on first response and same-key replay (case %#)',
  async (operation, receipt, valid) => {
    const form = formFor(operation);
    for (let attempt = 0; attempt < 2; attempt++) {
      gateway.mockResolvedValueOnce(Response.json(rfq));
      gateway.mockImplementationOnce(async (_, init) =>
        Response.json(taggedReceipt(receipt, init)),
      );
      const result = await writeQuotation(supplier, form);
      if (valid) {
        expect(result).toEqual({
          kind: 'CONFIRMED',
          receipt,
          next:
            operation === 'WITHDRAW'
              ? null
              : expect.objectContaining({ totalQuantity: rfq.totalQuantity }),
        });
      } else expect(result).toEqual({ kind: 'UNCONFIRMED', correlationId: expect.any(String) });
    }
    const writes = gateway.mock.calls.filter(([, init]) => init?.method !== 'GET');
    expect(writes).toHaveLength(2);
    const [first, replay] = writes.map(([, init]) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe(supplier.organizationId);
      expect(headers.get('idempotency-key')).toBeTruthy();
      return { key: headers.get('idempotency-key'), body: init?.body };
    });
    expect(replay).toEqual(first);
  },
);

it.each([
  { ...submitted, receivedAt: beforeIssue },
  { ...submitted, receivedAt: atClose },
  { ...submitted, rfqId: 'RFQ-2' },
  withdrawn,
])('refuses invalid history at mint and on signed replay (case %#)', async (previous) => {
  expect(mintQuotation(supplier, detail, previous)).toBeNull();
  const form = formFor('REVISE');
  const [body = ''] = String(form.get(BASELINE_FIELD)).split('.');
  const payload: Record<string, unknown> = JSON.parse(Buffer.from(body, 'base64url').toString());
  form.set(BASELINE_FIELD, signPayload(supplier, 'rfq-quotation', { ...payload, previous }, 60));
  gateway.mockResolvedValueOnce(Response.json(rfq));
  gateway.mockResolvedValueOnce(Response.json(revised));
  expect(await writeQuotation(supplier, form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('confirms the original 100 submission and its retry only, even when another supplier submits 200', async () => {
  const form = formFor('NEW');
  form.set('unitPriceMinor', '۱۰۰');
  let captured: ReturnType<typeof taggedReceipt> | undefined;
  async function submit(actor: WebSession, attempt: FormData): Promise<string> {
    gateway.mockResolvedValueOnce(Response.json(rfq));
    gateway.mockImplementationOnce(async (_, init) => {
      captured ??= taggedReceipt(submitted, init);
      return Response.json(captured);
    });
    const result = await writeQuotation(actor, attempt);
    expect(JSON.stringify(result)).not.toContain('receiptTag');
    return result.kind;
  }
  expect(await submit(supplier, form)).toBe('CONFIRMED');
  form.set('unitPriceMinor', '100');
  expect(await submit(supplier, form)).toBe('CONFIRMED');
  for (const [field, changed] of [
    ['unitPriceMinor', '200'],
    ['answer.Q', 'خیر'],
    ['note', 'آزمایشی'],
  ] as const) {
    const original = form.get(field);
    form.set(field, changed);
    expect(await submit(supplier, form)).toBe('UNCONFIRMED');
    if (original === null) form.delete(field);
    else form.set(field, original);
  }
  const fresh = formFor('NEW');
  fresh.set('unitPriceMinor', '100');
  expect(await submit(supplier, fresh)).toBe('UNCONFIRMED');
  const other = {
    ...supplier,
    organizationId: 'ORG-C',
    accessToken: actingAccessToken('ORG-C', ['SUPPLIER']),
  };
  const crossed = formFor('NEW', other);
  crossed.set('unitPriceMinor', '200');
  expect(await submit(other, crossed)).toBe('UNCONFIRMED');
});

it.each(['buyer', 'supplier', 'credential', 'untagged', 'tampered', 'malformed', 'write'])(
  'withholds the receipt and baseline on a mismatched %s read',
  async (change) => {
    gateway.mockImplementationOnce(async (_, init) => {
      const headers = new Headers(init?.headers);
      if (change === 'supplier') headers.set('x-organization-id', 'ORG-C');
      if (change === 'credential') headers.set('authorization', 'Bearer synthetic');
      const signed = taggedReceipt(
        submitted,
        { ...init, headers, method: change === 'write' ? 'PUT' : 'GET' },
        change === 'buyer' ? 'ORG-Z' : rfq.organizationId,
      );
      if (change === 'tampered') signed.receipt = 'e'.repeat(64);
      if (change === 'malformed') signed.receiptTag = 'bad';
      return Response.json(change === 'untagged' ? submitted : signed);
    });
    expect(await readQuotation(supplier, detail)).toBeNull();
  },
);

it.each(['REVISE', 'WITHDRAW'] as const)(
  'rejects crossed %s responses with plausible receipt metadata',
  async (operation) => {
    const form = formFor(operation);
    const receipt = operation === 'REVISE' ? revised : withdrawn;
    for (const mismatch of ['revision', 'operation', 'supplier', 'buyer', 'receipt', 'missing']) {
      gateway.mockResolvedValueOnce(Response.json(rfq));
      gateway.mockImplementationOnce(async (_, init) => {
        const headers = new Headers(init?.headers);
        if (mismatch === 'supplier') headers.set('x-organization-id', 'ORG-C');
        const request = { ...init, headers };
        if (mismatch === 'operation') request.method = operation === 'REVISE' ? 'POST' : 'PUT';
        if (mismatch === 'revision')
          request.body = JSON.stringify({ ...JSON.parse(String(init?.body)), expectedRevision: 2 });
        const signed = taggedReceipt(
          receipt,
          request,
          mismatch === 'buyer' ? 'ORG-Z' : rfq.organizationId,
        );
        if (mismatch === 'receipt') signed.receipt = 'e'.repeat(64);
        return Response.json(mismatch === 'missing' ? receipt : signed);
      });
      expect(await writeQuotation(supplier, form)).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: expect.any(String),
      });
    }
  },
);
