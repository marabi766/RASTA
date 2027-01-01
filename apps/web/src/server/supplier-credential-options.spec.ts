/** @jest-environment node */
import { DEFAULT_PAGE_SIZE } from '@rasta/contracts';

import { MAX_EVIDENCE_ITEMS } from '@/lib/supplier-commands';
import type { SupplierCapability } from '@/lib/supplier-fields';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import { currentSession, sessionTemporarilyUnavailable } from './current-session';
import type { WebSession } from './session';
import { fetchSupplierCredentialOptions } from './supplier-credential-options';
import type { QualificationRecord } from './suppliers';

jest.mock('./current-session', () => ({
  currentSession: jest.fn(),
  sessionTemporarilyUnavailable: jest.fn(),
}));
jest.mock('./env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 'synthetic-picker-key'.repeat(2),
  }),
}));
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));

const OWNER = 'ORG-OWNER';
const OTHER = 'ORG-OTHER';
const GLOBAL_ADMIN = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
const SUPPLIER_ID = 'SUP_01J00000000000000000000004';
const OTHER_SUPPLIER_ID = 'SUP_01J00000000000000000000005';
const GOODS = 'GOODS_SUPPLY';
const WORKSHOP = 'WORKSHOP_SERVICE';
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

function rejection(
  id: string,
  documents: readonly string[],
  capability: SupplierCapability = GOODS,
): Omit<QualificationRecord, 'evidenceCount'> {
  return {
    id,
    capability,
    state: 'REJECTED',
    current: false,
    submittedAt: CREATED,
    decidedAt: SCANNED,
    statement: null,
    rejectionReason: 'دلیل خصوصی رد درخواست',
    evidence: documents.map((documentId) => ({ documentId, label: 'مدرک قبلی' })),
  };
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

async function filteredWindow(offset = 0): Promise<string> {
  answer(PROFILE);
  for (const first of [101, 76, 51, 26]) answer(pendingPage(first + offset));
  const result = await fetchSupplierCredentialOptions(SUPPLIER_ID, {});
  expect(result).toStrictEqual({
    kind: 'OK',
    data: { items: [], truncated: true, nextCursor: expect.any(String) },
  });
  expect(fetch).toHaveBeenCalledTimes(5);
  if (result.kind !== 'OK' || !result.data.nextCursor) throw new Error('Missing continuation');
  jest.mocked(fetch).mockClear();
  return result.data.nextCursor;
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

describe('capability-scoped credential corrections', () => {
  const windowSize = 4 * DEFAULT_PAGE_SIZE;
  const rejectedFilename = 'مدرک ردشده.pdf';
  const rows = Array.from({ length: windowSize }, (_, index) => ({
    ...CLEAN,
    id: documentId(windowSize + 2 - index),
    filename: rejectedFilename,
  }));
  const history = Array.from({ length: Math.ceil(windowSize / MAX_EVIDENCE_ITEMS) }, (_, index) => {
    const start = index * MAX_EVIDENCE_ITEMS;
    const documents = rows.slice(start, start + MAX_EVIDENCE_ITEMS).map((row) => row.id);
    return rejection(`submission-${index}`, documents);
  });

  async function rejectedWindow(): Promise<string> {
    answer({ ...PROFILE, qualifications: history });
    const urls = [PROFILE_URL, DOCUMENTS_URL];
    for (let start = 0; start < rows.length; start += DEFAULT_PAGE_SIZE) {
      const boundary = rows[start - 1];
      if (boundary) urls.push(`${DOCUMENTS_URL}&cursor=${boundary.id}`);
      const items = rows.slice(start, start + DEFAULT_PAGE_SIZE);
      answer({ items, nextCursor: items.at(-1)?.id });
    }
    const result = await fetchSupplierCredentialOptions(SUPPLIER_ID, { capability: GOODS });
    expect(result).toStrictEqual({
      kind: 'OK',
      data: { items: [], truncated: true, nextCursor: expect.any(String) },
    });
    expect(jest.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(urls);
    if (result.kind !== 'OK' || !result.data.nextCursor) throw new Error('Missing continuation');
    jest.mocked(fetch).mockClear();
    return result.data.nextCursor;
  }

  it('reaches fresh evidence after four rejected pages and refreshes exclusions on resume', async () => {
    const cursor = await rejectedWindow();
    const envelope = Buffer.from(cursor.split('.')[0] ?? '', 'base64url').toString('utf8');
    for (const privateValue of [GOODS, SUPPLIER_ID, documentId(3), rejectedFilename]) {
      expect(envelope).not.toContain(privateValue);
    }
    const recent = { ...CLEAN, id: documentId(2) };
    answer({ ...PROFILE, qualifications: [...history, rejection('latest', [recent.id])] });
    answer({ items: [recent, CLEAN], nextCursor: null });
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, { capability: GOODS, cursor }),
    ).toStrictEqual({
      kind: 'OK',
      data: { items: [OPTION], truncated: false },
    });
    expect(jest.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      PROFILE_URL,
      `${DOCUMENTS_URL}&cursor=${documentId(3)}`,
    ]);
  });

  it.each([
    [GOODS, [2, 1]],
    [WORKSHOP, [4, 3, 1]],
    ['CONTRACTING', [4, 3, 2, 1]],
    [undefined, [4, 3, 2, 1]],
  ] as const)('excludes only the history for %s across all rejections', async (capability, ids) => {
    answer({
      ...PROFILE,
      qualifications: [
        rejection('latest', [documentId(3)]),
        rejection('other', [documentId(2)], WORKSHOP),
        { ...rejection('older', [` ${documentId(4)} `]), submittedAt: '2026-02-01T00:00:00.000Z' },
      ],
    });
    answer({
      items: [
        { ...PENDING, id: documentId(5) },
        ...[4, 3, 2, 1].map((id) => ({ ...CLEAN, id: documentId(id) })),
      ],
      nextCursor: null,
    });
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, capability ? { capability } : {}),
    ).toStrictEqual({
      kind: 'OK',
      data: {
        items: ids.map((id) => ({ ...OPTION, documentId: documentId(id) })),
        truncated: false,
      },
    });
  });

  it('binds both directions of a scope change and the supplier before either private read', async () => {
    const cursor = await rejectedWindow();
    const invalid = { kind: 'INVALID_QUERY' };
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual(invalid);
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor, capability: WORKSHOP }),
    ).toStrictEqual(invalid);
    expect(
      await fetchSupplierCredentialOptions(OTHER_SUPPLIER_ID, { cursor, capability: GOODS }),
    ).toStrictEqual(invalid);
    expect(fetch).not.toHaveBeenCalled();

    const unscoped = await filteredWindow();
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor: unscoped, capability: GOODS }),
    ).toStrictEqual(invalid);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses invalid capabilities and client-supplied exclusions locally', async () => {
    const invalid = { kind: 'INVALID_QUERY' };
    for (const capability of ['', 'UNKNOWN', ` ${GOODS}`, null, [GOODS]]) {
      // @ts-expect-error An untyped caller cannot opt out of capability validation.
      const result = await fetchSupplierCredentialOptions(SUPPLIER_ID, { capability });
      expect(result).toStrictEqual(invalid);
    }
    const injected = { capability: GOODS, rejectedDocumentIds: [CLEAN.id] } as const;
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, injected)).toStrictEqual(invalid);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['foreign owner', { ...PROFILE, organizationId: OTHER }, 'FORBIDDEN'],
    ['suspension', SUSPENDED, 'SUSPENDED'],
    ['different supplier', { ...PROFILE, id: OTHER_SUPPLIER_ID }, 'UNAVAILABLE'],
    ['missing history', { ...PROFILE, qualifications: undefined }, 'UNAVAILABLE'],
    ['approved capability', { ...PROFILE, qualifiedFor: [GOODS] }, 'UNAVAILABLE'],
  ])('does not read documents after a %s on resume', async (_title, profile, kind) => {
    const cursor = await rejectedWindow();
    answer(profile);
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor, capability: GOODS }),
    ).toStrictEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { state: 'APPROVED' },
    { state: 'SUBMITTED' },
    { state: 'UNKNOWN' },
    { current: true },
    { evidence: [{ documentId: ' ', label: null }] },
  ])('stops on an ineligible or inconsistent history entry %j', async (patch) => {
    answer({ ...PROFILE, qualifications: [{ ...rejection('previous', [CLEAN.id]), ...patch }] });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { capability: GOODS })).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['foreign', { ...CLEAN, organizationId: OTHER }],
    ['out-of-order', { ...CLEAN, id: documentId(3) }],
  ] as const)('discards earlier options for a %s rejected row', async (_title, row) => {
    answer({ ...PROFILE, qualifications: [rejection('previous', [row.id])] });
    answer({
      items: [{ ...CLEAN, id: documentId(2) }, row],
      nextCursor: null,
    });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { capability: GOODS })).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
  });
});

describe('applicant credential continuation', () => {
  it('resumes below the hidden fourth-page boundary and offers only clean fifth-page evidence', async () => {
    const cursor = await filteredWindow(1);
    const boundary = documentId(3);
    const envelope = Buffer.from(cursor.split('.')[0] ?? '', 'base64url').toString('utf8');
    for (const value of [
      boundary,
      PENDING.filename,
      PENDING.createdBy,
      SESSION.subject,
      SESSION.csrfToken,
      OWNER,
      SUPPLIER_ID,
    ]) {
      expect(cursor).not.toContain(value);
      expect(envelope).not.toContain(value);
    }

    answer(PROFILE);
    answer({ items: [{ ...PENDING, id: documentId(2) }, CLEAN], nextCursor: null });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual({
      kind: 'OK',
      data: { items: [OPTION], truncated: false },
    });
    const calls = jest.mocked(fetch).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([PROFILE_URL, DOCUMENTS_URL + '&cursor=' + boundary]);
    for (const [, init] of calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + SESSION.accessToken);
      expect(headers.get('x-organization-id')).toBe(OWNER);
    }
  });

  it('bounds each additional window and advances past its last filtered row', async () => {
    const cursor = await filteredWindow(100);
    answer(PROFILE);
    const page = pendingPage(101);
    answer({ ...page, items: [{ ...CLEAN, id: documentId(101) }, ...page.items.slice(1)] });
    for (const first of [76, 51, 26]) answer(pendingPage(first));
    const result = await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor });
    expect(result).toStrictEqual({
      kind: 'OK',
      data: {
        items: [{ ...OPTION, documentId: documentId(101) }],
        truncated: true,
        nextCursor: expect.any(String),
      },
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    if (result.kind !== 'OK' || !result.data.nextCursor) throw new Error('Missing continuation');
    answer(PROFILE);
    answer({ items: [CLEAN], nextCursor: null });
    expect(
      await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor: result.data.nextCursor }),
    ).toStrictEqual({ kind: 'OK', data: { items: [OPTION], truncated: false } });
    expect(jest.mocked(fetch).mock.calls[6]?.[0]).toBe(DOCUMENTS_URL + '&cursor=' + documentId(2));
  });

  it('rejects expired, malformed, tampered and raw cursors without restarting the read', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const cursor = await filteredWindow();
    const tampered = (cursor.startsWith('A') ? 'B' : 'A') + cursor.slice(1);
    for (const invalid of ['', documentId(2), tampered, cursor + '=', 'A'.repeat(513)]) {
      expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor: invalid })).toStrictEqual({
        kind: 'INVALID_QUERY',
      });
    }
    clock.mockReturnValue(now + 15 * 60 * 1000 + 1);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual({
      kind: 'INVALID_QUERY',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['another applicant', { ...SESSION, subject: 'USR-OTHER' }, SUPPLIER_ID],
    ['another login', { ...SESSION, csrfToken: 'new-login' }, SUPPLIER_ID],
    [
      'another tenant',
      { ...SESSION, organizationId: OTHER, accessToken: actingAccessToken(OTHER, ['SUPPLIER']) },
      SUPPLIER_ID,
    ],
    ['another supplier', SESSION, 'SUP_01J00000000000000000000005'],
  ] as const)('rejects a cursor for %s before either private read', async (_label, session, id) => {
    const cursor = await filteredWindow();
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await fetchSupplierCredentialOptions(id, { cursor })).toStrictEqual({
      kind: 'INVALID_QUERY',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rechecks supplier-side authority before accepting a continuation', async () => {
    const cursor = await filteredWindow();
    jest.mocked(currentSession).mockResolvedValue({
      ...SESSION,
      accessToken: actingAccessToken(OWNER, ['UNION_ADMIN']),
    });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual({
      kind: 'FORBIDDEN',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['suspension', SUSPENDED, 'SUSPENDED'],
    ['inconsistent evidence', { ...SUSPENDED, suspensions: [] }, 'UNAVAILABLE'],
    ['changed ownership', { ...SUSPENDED, organizationId: OTHER }, 'FORBIDDEN'],
  ])('stops at the current profile on %s', async (_label, profile, kind) => {
    const cursor = await filteredWindow();
    answer(profile);
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['repeated boundary', { ...PENDING, id: documentId(2) }],
    ['ascending boundary', { ...PENDING, id: documentId(3) }],
    ['foreign filtered row', { ...PENDING, organizationId: OTHER }],
  ])('rejects a resumed stream with a %s', async (_label, row) => {
    const cursor = await filteredWindow();
    answer(PROFILE);
    answer({ items: [row], nextCursor: null });
    expect(await fetchSupplierCredentialOptions(SUPPLIER_ID, { cursor })).toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
