/** @jest-environment node */
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import { currentSession, sessionTemporarilyUnavailable } from './current-session';
import type { WebSession } from './session';
import { fetchSupplierCredentialOptions } from './supplier-credential-options';

jest.mock('./current-session', () => ({
  currentSession: jest.fn(),
  sessionTemporarilyUnavailable: jest.fn(),
}));
jest.mock('./env', () => ({ webServerEnv: () => ({ API_GATEWAY_URL: 'http://gateway.test' }) }));
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));

const OWNER = 'ORG-OWNER';
const OTHER = 'ORG-OTHER';
const GLOBAL_ADMIN = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
const SUPPLIER_ID = 'SUP_01J00000000000000000000004';
const PROFILE_URL = `http://gateway.test/v1/suppliers/${SUPPLIER_ID}`;
const DOCUMENTS_URL = 'http://gateway.test/v1/documents?documentClass=SUPPLIER_CREDENTIAL&limit=25';
const SESSION: WebSession = {
  subject: 'USR-OWNER',
  username: 'owner',
  organizationId: OWNER,
  accessToken: actingAccessToken(OWNER, ['SUPPLIER']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const CREATED = '2026-03-10T10:00:00.000Z';
const SCANNED = '2026-03-10T10:01:00.000Z';
const PROFILE = {
  id: SUPPLIER_ID,
  organizationId: OWNER,
  displayName: 'تأمین قطعات آفتاب',
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: [],
  registeredAt: CREATED,
  qualifications: [],
  suspensions: [],
};
const EPISODE = {
  id: 'episode',
  suspendedAt: CREATED,
  reason: 'علت خصوصی تعلیق',
  reinstatedAt: null,
  reinstatementNote: null,
  open: true,
};
const SUSPENDED = { ...PROFILE, status: 'SUSPENDED', suspensions: [EPISODE] };

function documentId(n: number): string {
  return `DOC_${String(n).padStart(26, '0')}`;
}

const CLEAN = {
  id: documentId(1),
  organizationId: OWNER,
  documentClass: 'SUPPLIER_CREDENTIAL',
  status: 'REGISTERED',
  contentType: 'application/pdf',
  sizeBytes: 1200,
  filename: 'گواهی تأمین‌کننده.pdf',
  scanState: 'CLEAN',
  scanInspectedContent: true,
  scanEngine: 'clamav',
  scanSignatureVersion: 'private-version',
  scanSignature: null,
  scanFailureReason: null,
  quarantinedAt: null,
  scannedAt: SCANNED,
  ownerResourceType: 'supplier',
  ownerResourceId: SUPPLIER_ID,
  createdAt: CREATED,
  createdBy: 'USR-UPLOADER',
  deletedAt: null,
  deletionReason: null,
};
const OPTION = { documentId: CLEAN.id, filename: CLEAN.filename, createdAt: CREATED };
const PENDING = {
  ...CLEAN,
  filename: 'محرمانه.pdf',
  scanState: 'PENDING',
  scanInspectedContent: false,
  scanEngine: null,
  scannedAt: null,
  scanSignatureVersion: null,
};
const EMPTY = { kind: 'OK', data: { items: [], truncated: false } };

function pendingPage(first: number) {
  const items = Array.from({ length: 25 }, (_, i) => ({ ...PENDING, id: documentId(first - i) }));
  return { items, nextCursor: documentId(first - 24) };
}

function answer(body: unknown, status = 200): void {
  jest.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json(body, { status }));
}

beforeEach(() => {
  startDeployment(JSON.stringify({ provinceId: 'test', modules: ['parts'] }));
  jest.mocked(currentSession).mockResolvedValue(SESSION);
  jest.mocked(sessionTemporarilyUnavailable).mockResolvedValue(false);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('gateway offline'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('applicant credential picker', () => {
  it('reads the private profile first, follows a filtered page and exposes only selectable metadata', async () => {
    const accessToken = actingAccessToken(OTHER, ['OPERATOR'], {
      org_ids: [OTHER, OWNER],
      org_roles: [`${OTHER}:OPERATOR`, `${OWNER}:SUPPLIER`],
    });
    jest.mocked(currentSession).mockResolvedValue({ ...SESSION, accessToken });
    answer(PROFILE);
    answer(pendingPage(26));
    answer({ items: [CLEAN], nextCursor: null });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'OK',
      data: { items: [OPTION], truncated: false },
    });
    const calls = jest.mocked(fetch).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      PROFILE_URL,
      DOCUMENTS_URL,
      `${DOCUMENTS_URL}&cursor=${documentId(2)}`,
    ]);
    for (const [, init] of calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(headers.get('x-organization-id')).toBe(OWNER);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it.each([
    ['organization administrator', ['ORGANIZATION_ADMIN']],
    ['workshop with document access', ['WORKSHOP', 'FLEET_MANAGER']],
  ] as const)(
    'allows %s to select a tenant credential without resource labels',
    async (_title, roles) => {
      jest.mocked(currentSession).mockResolvedValue({
        ...SESSION,
        accessToken: actingAccessToken(OWNER, roles),
      });
      answer(PROFILE);
      answer({
        items: [{ ...CLEAN, ownerResourceType: null, ownerResourceId: null }],
        nextCursor: null,
      });
      expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
        kind: 'OK',
        data: { items: [OPTION], truncated: false },
      });
    },
  );

  it('refuses another supplier even when a platform role can read its profile', async () => {
    jest.mocked(currentSession).mockResolvedValue({
      ...SESSION,
      accessToken: actingAccessToken(OWNER, ['SUPPLIER'], GLOBAL_ADMIN),
    });
    answer({ ...PROFILE, organizationId: OTHER });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('resolves the session again after an eligible supplier loses the pinned membership', async () => {
    startDeployment(procurementProfile);
    answer({ ...PROFILE, suspensions: [{ ...EPISODE, open: false, reinstatedAt: SCANNED }] });
    answer({ items: [], nextCursor: null });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual(EMPTY);
    jest.mocked(currentSession).mockResolvedValue({
      ...SESSION,
      accessToken: actingAccessToken(OTHER, ['SUPPLIER']),
    });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['signed out', null],
    ['missing pin', { ...SESSION, organizationId: null }],
    [
      'administrator only',
      { ...SESSION, accessToken: actingAccessToken(OWNER, ['OPERATOR'], GLOBAL_ADMIN) },
    ],
    ['reviewer only', { ...SESSION, accessToken: actingAccessToken(OWNER, ['UNION_ADMIN']) }],
    [
      'supplier without document access',
      { ...SESSION, accessToken: actingAccessToken(OWNER, ['WORKSHOP']) },
    ],
    [
      'workshop with an unrecognized tenant role',
      { ...SESSION, accessToken: actingAccessToken(OWNER, ['WORKSHOP', 'TECHNICIAN']) },
    ],
    [
      'auditor',
      {
        ...SESSION,
        accessToken: actingAccessToken(OWNER, ['SUPPLIER', 'AUDITOR'], GLOBAL_ADMIN),
      },
    ],
    [
      'foreign supplier role',
      {
        ...SESSION,
        accessToken: actingAccessToken(OWNER, ['OPERATOR'], {
          org_ids: [OWNER, OTHER],
          org_roles: [`${OWNER}:OPERATOR`, `${OTHER}:SUPPLIER`],
        }),
      },
    ],
  ] as const)('blocks %s before either read', async (_label, session) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('distinguishes a temporarily unavailable session from denial', async () => {
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(sessionTemporarilyUnavailable).mockResolvedValue(true);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses disabled or drifted province access before reading private data', async () => {
    startDeployment(JSON.stringify({ provinceId: 'test', modules: ['inventory'] }));
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind: 'FORBIDDEN' });
    process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['SUP-DEMO', CLEAN.id, SUPPLIER_ID + '?other=true', ' ' + SUPPLIER_ID])(
    'refuses a malformed supplier identifier %s locally',
    async (value) => {
      expect(await fetchSupplierCredentialOptions(value)).toStrictEqual({ kind: 'INVALID_QUERY' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['foreign suspended supplier', { ...SUSPENDED, organizationId: OTHER }, 'FORBIDDEN'],
    ['own suspension', SUSPENDED, 'SUSPENDED'],
    ['wrong profile id', { ...PROFILE, id: 'SUP_01J00000000000000000000005' }, 'UNAVAILABLE'],
    ['unknown status', { ...PROFILE, status: 'UNKNOWN' }, 'UNAVAILABLE'],
    ['missing history', { ...PROFILE, suspensions: undefined }, 'UNAVAILABLE'],
    ['missing open episode', { ...SUSPENDED, suspensions: [] }, 'UNAVAILABLE'],
    ['contradictory status', { ...PROFILE, suspensions: [EPISODE] }, 'UNAVAILABLE'],
    [
      'contradictory episode',
      { ...SUSPENDED, suspensions: [{ ...EPISODE, reinstatedAt: SCANNED }] },
      'UNAVAILABLE',
    ],
  ])('stops at the profile for %s without disclosing details', async (_label, profile, kind) => {
    answer(profile);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 503])('redacts upstream HTTP %i at both boundaries', async (status) => {
    const kind = status === 503 ? 'UNAVAILABLE' : 'FORBIDDEN';
    answer(SUSPENDED, status);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
    answer(PROFILE);
    answer(CLEAN, status);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('filters deleted, uninspected, unsafe and contradictory scan facts even alongside usable files', async () => {
    const unsafe = [
      PENDING,
      { scanState: 'NOT_SCANNED', scanEngine: 'no-op-stub', scanInspectedContent: false },
      { scanState: 'FAILED', scanFailureReason: 'ENGINE_ERROR' },
      { scanState: 'INFECTED', scanSignature: 'private-signature', quarantinedAt: SCANNED },
      { quarantinedAt: SCANNED },
      { status: 'DELETED', deletedAt: SCANNED, deletionReason: 'private' },
      { status: 'DELETED' },
      { deletedAt: SCANNED },
      { deletionReason: 'private' },
      { scanInspectedContent: false },
      { scannedAt: null },
      { scanEngine: null },
      { scanEngine: '   ' },
      { scanEngine: 'no-op-stub' },
      { scanEngine: ' NO-OP-STUB ' },
      { scanSignature: 'private-signature' },
      { scanFailureReason: 'ENGINE_ERROR' },
    ].map((patch, i, rows) => ({ ...CLEAN, ...patch, id: documentId(rows.length + 1 - i) }));
    const newest = {
      ...CLEAN,
      id: documentId(20),
      contentType: 'image/png',
      scanSignatureVersion: null,
    };
    answer(PROFILE);
    answer({ items: [newest, ...unsafe, CLEAN], nextCursor: null });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'OK',
      data: { items: [{ ...OPTION, documentId: newest.id }, OPTION], truncated: false },
    });
  });

  it.each([
    ['foreign tenant', { ...PENDING, organizationId: OTHER }],
    ['wrong class', { ...PENDING, documentClass: 'INVOICE' }],
    ['seed document id', { id: 'DOC-DEMO' }],
    ['different id prefix', { id: SUPPLIER_ID }],
    ['unknown status', { status: 'DRAFT' }],
    ['unknown scan state', { scanState: 'SAFE' }],
    ['missing quarantine', { quarantinedAt: undefined }],
    ['missing inspection', { scanInspectedContent: undefined }],
    ['string inspection flag', { scanInspectedContent: 'true' }],
    ['partial resource reference', { ownerResourceType: null }],
    ['missing resource id', { ownerResourceId: null }],
    ['malformed resource id', { ownerResourceId: 'ref\u0000hidden' }],
    ['invalid date', { scannedAt: 'today' }],
    ['path', { filename: '../hidden.pdf' }],
    ['bidi override', { filename: 'a\u202Efdp.exe' }],
    ['wrong MIME type', { contentType: 'text/html' }],
    ['oversized file', { sizeBytes: 10 * 1024 * 1024 + 1 }],
    ['extra field', { storageKey: 'private' }],
  ])('rejects the entire page for %s including filtered rows', async (_label, patch) => {
    answer(PROFILE);
    answer({
      items: [
        { ...CLEAN, id: documentId(2) },
        { ...CLEAN, ...patch },
      ],
      nextCursor: null,
    });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
  });

  it.each([
    ['missing cursor', { items: [CLEAN] }],
    ['invalid cursor', { items: [CLEAN], nextCursor: 'bad' }],
    ['short page with cursor', { items: [CLEAN], nextCursor: CLEAN.id }],
    ['wrong cursor', { ...pendingPage(26), nextCursor: CLEAN.id }],
    ['unexpected envelope', { items: [], nextCursor: null, hasMore: false }],
    ['over limit', { items: [...pendingPage(26).items, CLEAN], nextCursor: null }],
    ['duplicate', { items: [CLEAN, CLEAN], nextCursor: null }],
    ['ascending', { items: [CLEAN, { ...PENDING, id: documentId(2) }], nextCursor: null }],
  ])('rejects %s without following the cursor', async (_label, page) => {
    answer(PROFILE);
    answer(page);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['unavailable', 'foreign', 'repeat'])(
    'discards earlier results when the next page is %s',
    async (failure) => {
      const page = pendingPage(26);
      answer(PROFILE);
      answer({ ...page, items: [{ ...CLEAN, id: documentId(26) }, ...page.items.slice(1)] });
      if (failure === 'foreign')
        answer({ items: [{ ...CLEAN, organizationId: OTHER }], nextCursor: null });
      if (failure === 'repeat')
        answer({ items: [{ ...CLEAN, id: page.nextCursor }], nextCursor: null });
      expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
        kind: 'UNAVAILABLE',
      });
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it('bounds a run of filtered pages without claiming exhaustion or exposing the last raw id', async () => {
    answer(PROFILE);
    for (const first of [101, 76, 51, 26]) answer(pendingPage(first));
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID)).toStrictEqual({
      kind: 'OK',
      data: { items: [], truncated: true },
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
