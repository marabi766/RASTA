/** @jest-environment node */
import { MAX_PAGE_SIZE } from '@rasta/contracts';

import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import { currentSession, sessionTemporarilyUnavailable } from './current-session';
import type { WebSession } from './session';
import { fetchSupplierReviewQueue, type SupplierReviewQueueQuery } from './supplier-review-queue';

jest.mock('./current-session', () => ({
  currentSession: jest.fn(),
  sessionTemporarilyUnavailable: jest.fn(),
}));
jest.mock('./env', () => ({ webServerEnv: () => ({ API_GATEWAY_URL: 'http://gateway.test' }) }));
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));

const PARTS = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
const QUEUE = 'http://gateway.test/v1/suppliers/qualifications';
const REVIEWER = 'ORG-REVIEWER';
const OWNER = 'ORG-OWNER';
const OTHER = 'ORG-OTHER';
const SYSTEM = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
const SESSION: WebSession = {
  subject: 'USR-REVIEWER',
  username: 'reviewer',
  organizationId: REVIEWER,
  accessToken: actingAccessToken(REVIEWER, ['UNION_ADMIN']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const FIRST = 'QLF_01J00000000000000000000001';
const SECOND = 'QLF_01J00000000000000000000002';
const THIRD = 'QLF_01J00000000000000000000003';
const SUMMARY = {
  id: FIRST,
  supplierId: 'SUP_01J00000000000000000000004',
  supplierDisplayName: 'تأمین قطعات آفتاب',
  capability: 'GOODS_SUPPLY',
  state: 'SUBMITTED',
  submittedAt: '2026-09-10T12:00:00.000Z',
  current: false,
};
const SUBMISSION = {
  ...SUMMARY,
  supplierOrganizationId: OWNER,
  submittedBy: 'USR-SUBMITTER',
  statement: 'شرح درخواست',
  evidence: [{ documentId: 'DOC-PRIVATE', label: 'مدرک درخواست' }],
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  rejectionReason: null,
};
const APPROVAL = {
  ...SUBMISSION,
  state: 'APPROVED',
  current: true,
  decidedAt: '2026-09-11T12:00:00.000Z',
  decidedBy: 'USR-DECIDER',
  decisionNote: 'یادداشت خصوصی',
};

function page(...items: unknown[]) {
  return { items, nextCursor: null, hasMore: false };
}

function answer(body: unknown, status = 200): void {
  jest.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(body, { status }));
}

beforeEach(() => {
  startDeployment(PARTS);
  jest.mocked(currentSession).mockResolvedValue(SESSION);
  jest.mocked(sessionTemporarilyUnavailable).mockResolvedValue(false);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('gateway offline'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('supplier qualification review queue', () => {
  describe('reviewers with a platform identity', () => {
    const actorId = 'USR-DECIDER';
    beforeEach(() => {
      const accessToken = actingAccessToken(REVIEWER, ['UNION_ADMIN'], {
        sub: SESSION.subject,
        rasta_uid: actorId,
        org_ids: [REVIEWER, OTHER],
      });
      jest.mocked(currentSession).mockResolvedValue({ ...SESSION, accessToken });
    });

    it('requests actionable submissions on every page without exposing the reviewer in the URL', async () => {
      const query = { capability: 'GOODS_SUPPLY', limit: 1 } as const;
      const url = `${QUEUE}?state=SUBMITTED&limit=1&actionable=true&capability=GOODS_SUPPLY`;
      answer({ items: [SUBMISSION], nextCursor: FIRST, hasMore: true });
      expect(await fetchSupplierReviewQueue(query)).toStrictEqual({
        kind: 'OK',
        data: { items: [SUMMARY], nextCursor: FIRST, hasMore: true },
      });
      answer(page({ ...SUBMISSION, id: SECOND }));
      expect(await fetchSupplierReviewQueue({ ...query, cursor: FIRST })).toStrictEqual({
        kind: 'OK',
        data: page({ ...SUMMARY, id: SECOND }),
      });
      expect(fetch).toHaveBeenNthCalledWith(1, url, expect.objectContaining({ method: 'GET' }));
      expect(fetch).toHaveBeenNthCalledWith(2, `${url}&cursor=${FIRST}`, expect.anything());
    });

    it.each([
      { supplierOrganizationId: REVIEWER, decisionNote: undefined },
      { supplierOrganizationId: OTHER, decisionNote: undefined },
      { submittedBy: actorId },
      { submittedBy: SESSION.subject },
    ])('rejects a conflicting actionable response without a broader retry %j', async (conflict) => {
      answer(page({ ...SUBMISSION, ...conflict }));
      expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('preserves decided history with the private note omitted for a member', async () => {
      answer(
        page({
          ...APPROVAL,
          supplierOrganizationId: OTHER,
          submittedBy: SESSION.subject,
          decisionNote: undefined,
        }),
      );
      expect(await fetchSupplierReviewQueue({ state: 'APPROVED' })).toStrictEqual({
        kind: 'OK',
        data: page({ ...SUMMARY, state: 'APPROVED', current: true }),
      });
      expect(fetch).toHaveBeenCalledWith(`${QUEUE}?state=APPROVED&limit=20`, expect.anything());
    });
  });

  it('uses the pinned union role, GET and the submitted default, returning only navigation fields', async () => {
    const accessToken = actingAccessToken(OTHER, ['OPERATOR'], {
      org_ids: [OTHER, REVIEWER],
      org_roles: [`${OTHER}:OPERATOR`, `${REVIEWER}:UNION_ADMIN`],
    });
    jest.mocked(currentSession).mockResolvedValue({ ...SESSION, accessToken });
    answer(page(SUBMISSION));
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'OK', data: page(SUMMARY) });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${QUEUE}?state=SUBMITTED&limit=20`,
      expect.objectContaining({ method: 'GET', cache: 'no-store', redirect: 'manual' }),
    );
    const init = jest.mocked(fetch).mock.calls[0]?.[1];
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
    expect(headers.get('x-organization-id')).toBe(REVIEWER);
    expect(headers.has('idempotency-key')).toBe(false);
  });

  it('permits system review in procurement and checks note visibility against every membership per row', async () => {
    startDeployment(procurementProfile);
    const accessToken = actingAccessToken(REVIEWER, ['OPERATOR'], {
      ...SYSTEM,
      org_ids: [REVIEWER, OWNER],
      org_roles: [`${REVIEWER}:OPERATOR`, `${OWNER}:SUPPLIER`],
    });
    jest.mocked(currentSession).mockResolvedValue({ ...SESSION, accessToken });
    const own = { ...APPROVAL, id: SECOND, decisionNote: undefined, current: false };
    const outside = {
      ...APPROVAL,
      id: THIRD,
      supplierId: 'SUP_01J00000000000000000000005',
      supplierOrganizationId: OTHER,
      supplierDisplayName: 'قطعه سازان',
    };
    answer({ items: [own, outside], hasMore: true, nextCursor: THIRD });
    expect(
      await fetchSupplierReviewQueue({
        state: 'APPROVED',
        capability: 'GOODS_SUPPLY',
        cursor: FIRST,
        limit: 2,
      }),
    ).toStrictEqual({
      kind: 'OK',
      data: {
        items: [
          { ...SUMMARY, state: 'APPROVED', id: SECOND, current: false },
          {
            ...SUMMARY,
            state: 'APPROVED',
            id: THIRD,
            current: true,
            supplierId: outside.supplierId,
            supplierDisplayName: outside.supplierDisplayName,
          },
        ],
        hasMore: true,
        nextCursor: THIRD,
      },
    });
    expect(fetch).toHaveBeenCalledWith(
      `${QUEUE}?state=APPROVED&limit=2&capability=GOODS_SUPPLY&cursor=${FIRST}`,
      expect.anything(),
    );
  });

  it('accepts a full final page of repeated rejections including a historical missing reason', async () => {
    const rejected = { ...APPROVAL, state: 'REJECTED', current: false };
    answer(page(rejected, { ...rejected, id: SECOND, rejectionReason: 'مدرک ناقص است' }));
    const summary = { ...SUMMARY, state: 'REJECTED' };
    expect(await fetchSupplierReviewQueue({ state: 'REJECTED', limit: 2 })).toStrictEqual({
      kind: 'OK',
      data: page(summary, { ...summary, id: SECOND }),
    });
  });

  it('keeps distinct submissions for one supplier, even when the reviewer acts for that supplier', async () => {
    const organizationId = 'ORG_01J00000000000000000000006';
    const accessToken = actingAccessToken(organizationId, ['UNION_ADMIN'], {
      org_ids: [organizationId, OTHER],
      org_roles: [`${organizationId}:UNION_ADMIN`, `${OTHER}:AUDITOR`],
    });
    jest.mocked(currentSession).mockResolvedValue({ ...SESSION, organizationId, accessToken });
    const own = {
      ...SUBMISSION,
      supplierOrganizationId: organizationId,
      submittedBy: '717d8087-9e13-439c-b08b-f115500cf080',
      decisionNote: undefined,
      statement: null,
      evidence: [],
    };
    answer(page(own, { ...own, id: SECOND, capability: 'CONTRACTING' }));
    expect(await fetchSupplierReviewQueue()).toStrictEqual({
      kind: 'OK',
      data: page(SUMMARY, { ...SUMMARY, id: SECOND, capability: 'CONTRACTING' }),
    });
  });

  it('distinguishes an authorized empty final page from failures', async () => {
    answer(page());
    expect(await fetchSupplierReviewQueue({ cursor: THIRD, limit: MAX_PAGE_SIZE })).toStrictEqual({
      kind: 'OK',
      data: page(),
    });
  });

  it.each([
    ['missing session', null],
    ['unusable token', { ...SESSION, accessToken: 'malformed' }],
    ['supplier', { ...SESSION, accessToken: actingAccessToken(REVIEWER, ['SUPPLIER']) }],
    [
      'auditor and union',
      { ...SESSION, accessToken: actingAccessToken(REVIEWER, ['AUDITOR', 'UNION_ADMIN']) },
    ],
    [
      'auditor and system',
      { ...SESSION, accessToken: actingAccessToken(REVIEWER, ['AUDITOR'], SYSTEM) },
    ],
    [
      'realm-only union',
      {
        ...SESSION,
        accessToken: actingAccessToken(REVIEWER, ['OPERATOR'], {
          realm_access: { roles: ['UNION_ADMIN'] },
        }),
      },
    ],
    [
      'unscoped system',
      { ...SESSION, organizationId: null, accessToken: actingAccessToken(null, [], SYSTEM) },
    ],
    ['lost pin', { ...SESSION, accessToken: actingAccessToken(OTHER, ['UNION_ADMIN'], SYSTEM) }],
    [
      'union outside the pin',
      {
        ...SESSION,
        accessToken: actingAccessToken(OTHER, ['UNION_ADMIN'], {
          org_ids: [OTHER, REVIEWER],
          org_roles: [`${OTHER}:UNION_ADMIN`, `${REVIEWER}:SUPPLIER`],
        }),
      },
    ],
  ] as const)('refuses %s locally', async (_label, session) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses disabled supplier deployments', async () => {
    startDeployment(JSON.stringify({ provinceId: 'test', modules: ['inventory'] }));
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', procurementProfile, JSON.stringify({ provinceId: 'changed', modules: ['parts'] })])(
    'does not use a stale province profile for %s',
    async (value) => {
      process.env.RASTA_PROVINCE_PROFILE = value;
      expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('respects temporary session unavailability', async () => {
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(sessionTemporarilyUnavailable).mockResolvedValue(true);
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['active', REVIEWER, null],
    ['secondary', OWNER, null],
    ['secondary', OWNER, APPROVAL.decisionNote],
    ['outside', OTHER, undefined],
  ] as const)(
    'rejects a note visibility mismatch for %s membership (#%#)',
    async (_label, supplierOrganizationId, decisionNote) => {
      const accessToken = actingAccessToken(REVIEWER, ['UNION_ADMIN'], {
        org_ids: [REVIEWER, OWNER],
      });
      jest.mocked(currentSession).mockResolvedValue({ ...SESSION, accessToken });
      answer(page({ ...APPROVAL, supplierOrganizationId, decisionNote }));
      expect(await fetchSupplierReviewQueue({ state: 'APPROVED' })).toStrictEqual({
        kind: 'UNAVAILABLE',
      });
    },
  );

  it.each([
    { id: 'QLF_1' },
    { id: FIRST + ' ' },
    { id: FIRST.replace('0', 'I') },
    { supplierId: FIRST },
    { supplierId: 'SUP-FAKE' },
    { supplierId: SUMMARY.supplierId + '/detail' },
    { supplierOrganizationId: 'ORG_invalid' },
    { supplierOrganizationId: OWNER + ' ' },
    { supplierDisplayName: '   ' },
    { supplierDisplayName: 'تأمین\u202eقطعات' },
    { supplierDisplayName: 'a'.repeat(201) },
    { state: 'DRAFT' },
    { capability: 'OTHER' },
    { submittedAt: '2026-02-31T12:00:00Z' },
    { submittedBy: '' },
    { submittedBy: 'USR-OTHER\u200b' },
    { statement: 123 },
    { current: true },
    { decisionNote: 'زودهنگام' },
    { decidedAt: APPROVAL.decidedAt },
    { decidedBy: APPROVAL.decidedBy },
    { rejectionReason: 'مدرک ناقص است' },
    { evidence: undefined },
    { evidence: [{ documentId: ' DOC-PRIVATE', label: null }] },
    { evidence: [{ documentId: 'x'.repeat(65), label: null }] },
    { evidence: Array.from({ length: 21 }, (_, i) => ({ documentId: `DOC-${i}`, label: null })) },
    { evidence: [...SUBMISSION.evidence, ...SUBMISSION.evidence] },
    { evidence: [{ documentId: 'DOC-PRIVATE', label: null, url: 'untrusted' }] },
    { extra: 'unexpected' },
  ])('does not disclose even a valid first row when the next is malformed (#%#)', async (patch) => {
    answer(page(SUBMISSION, { ...SUBMISSION, id: SECOND, capability: 'CONTRACTING', ...patch }));
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
  });

  it.each([
    { decidedAt: null },
    { decidedBy: null },
    { decidedAt: '2026-09-10T11:59:59.999Z' },
    { rejectionReason: 'مدرک ناقص است' },
    { decisionNote: '' },
  ])('refuses inconsistent approvals (#%#)', async (patch) => {
    answer(page({ ...APPROVAL, ...patch }));
    expect(await fetchSupplierReviewQueue({ state: 'APPROVED' })).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
  });

  it.each([
    { supplierOrganizationId: OTHER },
    { supplierDisplayName: 'نام دیگر' },
    { supplierId: 'SUP_01J00000000000000000000005' },
    { current: false },
    { capability: 'GOODS_SUPPLY' },
  ])('refuses contradictory supplier rows (#%#)', async (patch) => {
    answer(page(APPROVAL, { ...APPROVAL, id: SECOND, capability: 'CONTRACTING', ...patch }));
    expect(await fetchSupplierReviewQueue({ state: 'APPROVED' })).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
  });

  it.each([
    [page(APPROVAL), {}],
    [page(SUBMISSION), { capability: 'WORKSHOP_SERVICE' }],
    [page(SUBMISSION), { cursor: FIRST }],
    [page(SUBMISSION), { cursor: SECOND }],
    [page(SUBMISSION, { ...SUBMISSION, capability: 'CONTRACTING' }), {}],
    [page({ ...SUBMISSION, id: SECOND }, { ...SUBMISSION, capability: 'CONTRACTING' }), {}],
    [page(SUBMISSION, { ...SUBMISSION, id: SECOND, capability: 'CONTRACTING' }), { limit: 1 }],
    [{ items: [], hasMore: true, nextCursor: FIRST }, {}],
    [{ items: [SUBMISSION], hasMore: true, nextCursor: FIRST }, {}],
    [{ items: [SUBMISSION], hasMore: true, nextCursor: SECOND }, { limit: 1 }],
    [{ items: [SUBMISSION], hasMore: true, nextCursor: null }, { limit: 1 }],
    [{ items: [SUBMISSION], hasMore: false, nextCursor: FIRST }, {}],
    [{ items: [], hasMore: 'false', nextCursor: null }, {}],
    [{ items: [], hasMore: false }, {}],
    [null, {}],
  ] as const)('rejects inconsistent filters and pagination (#%#)', async (data, query) => {
    answer(data);
    expect(await fetchSupplierReviewQueue(query)).toStrictEqual({ kind: 'UNAVAILABLE' });
  });

  it.each([
    { state: 'PENDING' },
    { capability: 'goods_supply' },
    { cursor: '' },
    { cursor: SUMMARY.supplierId },
    { cursor: FIRST + 'x' },
    { cursor: FIRST.toLowerCase() },
    { limit: 0 },
    { limit: 1.5 },
    { limit: MAX_PAGE_SIZE + 1 },
    { limit: '1' },
    { organizationId: OTHER },
  ])('refuses invalid query %j before sending', async (query) => {
    expect(await fetchSupplierReviewQueue(query as SupplierReviewQueueQuery)).toStrictEqual({
      kind: 'INVALID_QUERY',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404])('conceals the gateway refusal %i', async (status) => {
    answer({ code: 'FORBIDDEN', message: APPROVAL.decisionNote }, status);
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'FORBIDDEN' });
  });

  it.each([400, 429, 503])('conceals upstream error details for %i', async (status) => {
    answer({ code: 'FAILED', message: APPROVAL.decisionNote }, status);
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
  });

  it('treats a failed read as unavailable', async () => {
    expect(await fetchSupplierReviewQueue()).toStrictEqual({ kind: 'UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
