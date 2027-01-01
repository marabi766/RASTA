/**
 * @jest-environment node
 */

/**
 * `/suppliers` and `/suppliers/[id]` as the server components they are, with the
 * reads stubbed: a write whose answer was lost is still on the page after a
 * reload or a visit from elsewhere (it lives in the platform's Redis, not in a form
 * or a cookie),
 * every command form is drawn disabled while it lasts, and nobody else — another
 * person, organization, login or supplier — is shown it.
 */

import { isValidElement, type ReactElement } from 'react';
import { actingAccessToken } from '@/test/session-token';
import { boundQuery } from '@/test/page-context';
import type { CredentialPicker } from './CredentialPicker';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const SUPPLIER_ORG = 'ORG-SUP';
const SUPPLIER_ID = 'SUP_01J00000000000000000000000';
const mockSession = { current: null as unknown };
const mockCredentialRead = jest.fn();
let mockOwner: string | undefined;
const mockDetail = {
  id: SUPPLIER_ID,
  organizationId: SUPPLIER_ORG,
  displayName: 'تعمیرگاه البرز',
  status: 'ACTIVE',
  capabilities: ['WORKSHOP_SERVICE'],
  qualifiedFor: ['WORKSHOP_SERVICE'],
  registeredAt: '2026-08-01T08:00:00.000Z',
  qualifications: [],
  suspensions: [],
};

jest.mock('@/server/supplier-credential-options', () => ({
  fetchSupplierCredentialOptions: (id: string, query: unknown) => mockCredentialRead(id, query),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: async () => mockSession.current,
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
jest.mock('@/server/suppliers', () => ({
  fetchSuppliers: async () => ({
    kind: 'OK',
    data: { items: [], nextCursor: null },
    correlationId: 'c',
  }),
  // Keep the record readable even when the pending-write test changes organizations.
  fetchSupplier: async ({ organizationId }: { organizationId: string }) => ({
    kind: 'OK',
    data: { ...mockDetail, organizationId: mockOwner ?? organizationId },
    correlationId: 'c',
  }),
  fetchOwnPerformance: async () => undefined,
}));

/* eslint-disable @typescript-eslint/no-require-imports */
type Page = (props: {
  params?: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactElement>;
const DetailPage = (require('./[id]/page') as { default: Page }).default;
const ListPage = (require('./page') as { default: Page }).default;
const { DecisionRecovery } = require('./DecisionRecovery') as typeof import('./DecisionRecovery');
const { PortalSidebar } = require('../PortalSidebar') as typeof import('../PortalSidebar');
const { UnresolvedSupplierNotice } =
  require('./UnresolvedSupplierNotice') as typeof import('./UnresolvedSupplierNotice');
const { SubmitQualificationForm, RegisterSupplierForm } =
  require('./SupplierForms') as typeof import('./SupplierForms');
const { SupplierPendingNotices } =
  require('./UnresolvedSupplierNotice') as typeof import('./UnresolvedSupplierNotice');
const { requestDigest, reserveUnresolved, settleUnresolved, useUnresolvedStore } =
  require('@/server/unresolved-request') as typeof import('@/server/unresolved-request');
const { memoryUnresolvedStore, UnresolvedStoreUnavailable } =
  require('@/server/unresolved-request-store') as typeof import('@/server/unresolved-request-store');
const { releaseFeedback } =
  require('@/server/release-feedback') as typeof import('@/server/release-feedback');
const { ReleaseFeedback } = require('../ReleaseFeedback') as typeof import('../ReleaseFeedback');
const { submitQualification } =
  require('@/server/supplier-commands') as typeof import('@/server/supplier-commands');
const { SUPPLIER_WRITE_PURPOSE, supplierWriteScope } =
  require('@/server/supplier-unresolved') as typeof import('@/server/supplier-unresolved');
/* eslint-enable @typescript-eslint/no-require-imports */

const jwt = (claims: unknown): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

const SESSION = {
  subject: 'user-1',
  username: 'u',
  organizationId: SUPPLIER_ORG,
  accessToken: jwt({
    org_id: SUPPLIER_ORG,
    org_ids: [SUPPLIER_ORG],
    org_roles: [`${SUPPLIER_ORG}:SUPPLIER`],
  }),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: Math.floor(Date.now() / 1000) - 60,
};

function elements(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) elements(item, out);
  } else if (isValidElement(node)) {
    out.push(node);
    for (const value of Object.values(node.props as Record<string, unknown>)) elements(value, out);
  } else if (node !== null && typeof node === 'object') {
    // The commands the page hands its screen are a plain object of elements.
    for (const value of Object.values(node)) elements(value, out);
  }
  return out;
}

const props = (tree: ReactElement, type: unknown) =>
  elements(tree)
    .filter((element) => element.type === type)
    .map((element) => element.props as Record<string, unknown>);

const detailTree = (searchParams: Record<string, string> = {}) =>
  DetailPage({
    params: Promise.resolve({ id: SUPPLIER_ID }),
    searchParams: Promise.resolve(boundQuery(mockSession.current, searchParams)),
  });
const listTree = (searchParams: Record<string, string> = {}) =>
  ListPage({ searchParams: Promise.resolve(boundQuery(mockSession.current, searchParams)) });

/**
 * What the page's notices draw: the page hands `SupplierPendingNotices` its
 * reading of the slot, and that component is what puts the notice on screen.
 */
const noticesOf = (tree: ReactElement): ReactElement[] => {
  const mounted = props(tree, SupplierPendingNotices);
  expect(mounted).toHaveLength(1);
  return elements((SupplierPendingNotices as unknown as (p: unknown) => ReactElement)(mounted[0]));
};
const noticeProps = (tree: ReactElement) =>
  noticesOf(tree)
    .filter((element) => element.type === UnresolvedSupplierNotice)
    .map((element) => element.props as Record<string, unknown>);

/** A write that was sent and whose answer was lost: reserved, then left unresolved. */
async function lose(scope: ReturnType<typeof supplierWriteScope>, key: string, session = SESSION) {
  const reserved = await reserveUnresolved(session, scope, {
    key,
    digest: 'd',
    ref: null,
    issuedAt: Date.now(),
    deadline: null,
    windowMs: null,
  });
  if (reserved.kind !== 'RESERVED') throw new Error(reserved.kind);
  await settleUnresolved(reserved.attempt, 'UNRESOLVED');
}

beforeEach(() => {
  useUnresolvedStore(memoryUnresolvedStore());
  mockSession.current = SESSION;
});
afterEach(() => useUnresolvedStore(undefined));

describe('owner requests for qualification documents', () => {
  const request = { pickEvidence: '1' };
  const options = {
    kind: 'OK',
    data: {
      items: [
        { documentId: 'DOC_PRIVATE', filename: 'گواهی.pdf', createdAt: '2026-08-03T08:00:00Z' },
      ],
      truncated: false,
    },
  };
  beforeEach(() => {
    mockCredentialRead.mockReset().mockResolvedValue(options);
  });
  afterEach(() => {
    mockOwner = undefined;
    mockDetail.status = 'ACTIVE';
    mockDetail.id = SUPPLIER_ID;
  });

  it('restores the indexed receipt control only for an active applicant on reload', async () => {
    const owner = {
      ...SESSION,
      accessToken: actingAccessToken(SUPPLIER_ORG, ['SUPPLIER'], { sub: SESSION.subject }),
    };
    mockSession.current = owner;
    const body = {
      capability: 'WORKSHOP_SERVICE' as const,
      evidence: [],
      statement: 'توضیح خصوصی',
    };
    const digest = requestDigest(owner, SUPPLIER_WRITE_PURPOSE, {
      command: 'SUBMIT_QUALIFICATION',
      supplierId: SUPPLIER_ID,
      qualificationId: null,
      body,
    });
    const slot = await reserveUnresolved(owner, supplierWriteScope(SUPPLIER_ID), {
      key: 'sub_held',
      digest,
      ref: null,
      issuedAt: Date.now(),
      deadline: null,
      windowMs: null,
    });
    if (slot.kind !== 'RESERVED') throw new Error(slot.kind);
    const reply = await submitQualification(owner, SUPPLIER_ID, body, async () => {
      throw new Error('lost response');
    });
    const saved = async () => noticeProps(await detailTree())[0]?.submission;
    expect(await saved()).toBeNull();
    await settleUnresolved(slot.attempt, 'UNRESOLVED');
    expect(await saved()).toEqual({
      tag: expect.stringMatching(/^[\w-]{43}$/),
      correlationId: reply.correlationId,
    });
    mockDetail.status = 'SUSPENDED';
    expect(await saved()).toBeNull();
  });

  it('only arms a private record GET for an external reviewer without a hold', async () => {
    expect(props(await detailTree(), DecisionRecovery)[0]?.href).toBeNull();
    mockOwner = SUPPLIER_ORG;
    const reviewer = {
      ...SESSION,
      organizationId: 'ORG-UNION',
      accessToken: actingAccessToken('ORG-UNION', ['UNION_ADMIN'], { sub: 'reviewer-1' }),
    };
    mockSession.current = reviewer;
    const tree = await detailTree({ note: 'private', reason: 'public', pickEvidence: '1' });
    const url = new URL(props(tree, DecisionRecovery)[0]!.href as string, 'https://portal.test');
    expect(url.pathname).toBe(`/suppliers/${SUPPLIER_ID}`);
    expect([...url.searchParams.keys()].sort()).toEqual(['ctx', 'noticeOwner']);
    expect(url.searchParams.get('ctx')).toBe(boundQuery(reviewer).ctx);
    expect(mockCredentialRead).not.toHaveBeenCalled();
    await lose(supplierWriteScope(SUPPLIER_ID), 'sub_review', reviewer);
    expect(props(await detailTree(), DecisionRecovery)[0]?.href).toBeNull();
  });

  it('only reads on explicit, context-bound detail requests, including a refresh', async () => {
    const [form] = props(await detailTree(), SubmitQualificationForm);
    const picker = form?.picker as { href: string; result: unknown };
    expect(picker.result).toBeNull();
    const url = new URL(picker.href, 'http://localhost');
    expect(url.pathname).toBe(`/suppliers/${SUPPLIER_ID}`);
    const query = Object.fromEntries(url.searchParams);
    expect(query).toEqual(boundQuery(SESSION, request));
    await listTree(request);
    await detailTree({ pickEvidence: '0' });
    await DetailPage({
      params: Promise.resolve({ id: SUPPLIER_ID }),
      searchParams: Promise.resolve(request),
    });
    expect(mockCredentialRead).not.toHaveBeenCalled();

    for (const result of [options, { kind: 'FORBIDDEN' }]) {
      mockCredentialRead.mockResolvedValueOnce(result);
      const tree = await DetailPage({
        params: Promise.resolve({ id: SUPPLIER_ID }),
        searchParams: Promise.resolve(query),
      });
      expect(props(tree, SubmitQualificationForm)).toEqual([
        expect.objectContaining({
          picker: expect.objectContaining({ supplierId: SUPPLIER_ID, result }),
        }),
      ]);
    }
    expect(mockCredentialRead.mock.calls).toEqual([
      [SUPPLIER_ID, {}],
      [SUPPLIER_ID, {}],
    ]);
  });

  it('binds a private list choice to its owner and supplier independently of the directory filter', async () => {
    const filter = { capability: 'CONTRACTING' };
    const [form] = props(await detailTree(filter), SubmitQualificationForm);
    const picker = form?.picker as CredentialPicker;
    const link = picker.links.find(({ capability }) => capability === 'GOODS_SUPPLY')!;
    const url = new URL(link.href, 'http://localhost');
    expect(url.pathname).toBe(`/suppliers/${SUPPLIER_ID}`);
    expect(url.search).not.toMatch(/GOODS_SUPPLY|DOC_PRIVATE/);
    const query = Object.fromEntries(url.searchParams);
    const flag = query.pickEvidence!;
    expect(flag).not.toBe(request.pickEvidence);
    expect(query).toEqual(boundQuery(SESSION, { ...filter, pickEvidence: flag }));
    await detailTree({ ...filter, pickEvidence: `${flag}x` });
    await detailTree({ pickEvidence: 'GOODS_SUPPLY' });
    mockSession.current = { ...SESSION, subject: 'other-owner' };
    await detailTree({ pickEvidence: flag });
    mockSession.current = SESSION;
    mockDetail.id = 'SUP_OTHER';
    await DetailPage({
      params: Promise.resolve({ id: mockDetail.id }),
      searchParams: Promise.resolve(query),
    });
    mockDetail.id = SUPPLIER_ID;
    expect(mockCredentialRead).not.toHaveBeenCalled();
    const result = { kind: 'OK', data: { items: [], truncated: true, nextCursor: 'next' } };
    mockCredentialRead.mockResolvedValueOnce(result);
    const tree = await DetailPage({
      params: Promise.resolve({ id: SUPPLIER_ID }),
      searchParams: Promise.resolve(query),
    });
    expect(mockCredentialRead.mock.calls).toEqual([[SUPPLIER_ID, { capability: 'GOODS_SUPPLY' }]]);
    expect(props(tree, SubmitQualificationForm)[0]?.picker).toMatchObject({
      capability: 'GOODS_SUPPLY',
      result,
    });
  });

  it('does not read for a reviewer or a stale organization, another supplier, or another owner', async () => {
    const query = boundQuery(SESSION, request);
    mockSession.current = {
      ...SESSION,
      accessToken: actingAccessToken(SUPPLIER_ORG, ['UNION_ADMIN']),
    };
    expect(props(await detailTree(request), SubmitQualificationForm)).toHaveLength(0);
    mockSession.current = {
      ...SESSION,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['SUPPLIER']),
    };
    const stale = await DetailPage({
      params: Promise.resolve({ id: SUPPLIER_ID }),
      searchParams: Promise.resolve(query),
    });
    expect(props(stale, SubmitQualificationForm)).toHaveLength(0);
    mockSession.current = SESSION;
    mockOwner = 'ORG-B';
    expect(props(await detailTree(request), SubmitQualificationForm)).toHaveLength(0);
    mockOwner = undefined;
    mockDetail.id = 'SUP_OTHER';
    expect(props(await detailTree(request), SubmitQualificationForm)).toHaveLength(0);
    expect(mockCredentialRead).not.toHaveBeenCalled();
  });

  it('skips suspended records and held forms even with a valid request', async () => {
    mockDetail.status = 'SUSPENDED';
    await detailTree(request);
    mockDetail.status = 'ACTIVE';
    await lose(supplierWriteScope(SUPPLIER_ID), 'sub_waiting');
    expect(props(await detailTree(request), SubmitQualificationForm)).toEqual([
      expect.objectContaining({ held: true }),
    ]);
    expect(mockCredentialRead).not.toHaveBeenCalled();
  });
});

describe('the shared navigation', () => {
  it('is the sidebar of both screens, on /suppliers (spelling checked in supplier-persian.spec.tsx)', async () => {
    for (const tree of [await listTree(), await detailTree()]) {
      expect(props(tree, PortalSidebar)).toEqual([
        expect.objectContaining({ currentHref: '/suppliers' }),
      ]);
    }
  });
});

describe('a supplier page with nothing unresolved', () => {
  it('draws no notice and enabled forms', async () => {
    const tree = await detailTree();
    expect(noticeProps(tree)).toHaveLength(0);
    expect(props(tree, SubmitQualificationForm)).toEqual([
      expect.objectContaining({ held: false }),
    ]);
  });
});

describe('a supplier page with an unresolved write', () => {
  beforeEach(async () => {
    await lose(supplierWriteScope(SUPPLIER_ID), 'sub_x');
  });

  it('shows its warning and reference on a reload, with a confirmation naming it, and draws the forms held', async () => {
    for (let visit = 0; visit < 2; visit += 1) {
      const tree = await detailTree();
      expect(noticeProps(tree)).toEqual([
        expect.objectContaining({
          supplierId: SUPPLIER_ID,
          request: expect.objectContaining({ key: 'sub_x', inFlight: false }),
          releaseToken: expect.any(String),
        }),
      ]);
      expect(props(tree, SubmitQualificationForm)).toEqual([
        expect.objectContaining({ held: true }),
      ]);
    }
  });

  it('is shown to nobody else: another person, organization, login or supplier', async () => {
    const others = [
      { ...SESSION, subject: 'user-2' },
      {
        ...SESSION,
        organizationId: 'ORG-OTHER',
        accessToken: actingAccessToken('ORG-OTHER', ['SUPPLIER']),
      },
      { ...SESSION, csrfToken: 'a-later-login' },
    ];
    for (const other of others) {
      mockSession.current = other;
      expect(noticeProps(await detailTree())).toHaveLength(0);
    }
    mockSession.current = SESSION;
    mockDetail.id = 'SUP_OTHER';
    try {
      const tree = await DetailPage({
        params: Promise.resolve({ id: 'SUP_OTHER' }),
        searchParams: Promise.resolve({}),
      });
      expect(noticeProps(tree)).toHaveLength(0);
    } finally {
      mockDetail.id = SUPPLIER_ID;
    }
  });

  it('is not shown on the directory page, whose registration has its own slot', async () => {
    expect(noticeProps(await listTree())).toHaveLength(0);
  });
});

describe('the registration with an unresolved write', () => {
  it('keeps the notice on /suppliers and draws the form held', async () => {
    await lose(supplierWriteScope(null), 'sub_r');
    const tree = await listTree();
    expect(noticeProps(tree)).toEqual([expect.objectContaining({ supplierId: null })]);
    expect(props(tree, RegisterSupplierForm)).toEqual([expect.objectContaining({ held: true })]);
  });
});

describe('a store that cannot say', () => {
  const unreachable = () => {
    const down = () => {
      throw new UnresolvedStoreUnavailable(new Error('ECONNREFUSED'));
    };
    return { read: down, reserve: down, settle: down, release: down, purge: down };
  };

  it('is not "nothing held": the supplier page warns and draws its forms held', async () => {
    useUnresolvedStore(unreachable() as never);
    const tree = await detailTree();
    expect(props(tree, SubmitQualificationForm)).toEqual([expect.objectContaining({ held: true })]);
    const mounted = props(tree, SupplierPendingNotices);
    expect(mounted).toEqual([expect.objectContaining({ pending: { kind: 'UNAVAILABLE' } })]);
  });

  it('does the same for the registration', async () => {
    useUnresolvedStore(unreachable() as never);
    const tree = await listTree();
    expect(props(tree, RegisterSupplierForm)).toEqual([expect.objectContaining({ held: true })]);
  });
});

describe('back from a refused reconciliation', () => {
  const feedbackOf = (tree: ReactElement) =>
    noticesOf(tree)
      .filter((element) => element.type === ReleaseFeedback)
      .map((element) => element.props as Record<string, unknown>);

  it('says nothing changed, from the signed token, on the supplier page and on /suppliers', async () => {
    const detail = await detailTree({
      release: releaseFeedback(
        SESSION,
        { surface: 'supplier-record', target: SUPPLIER_ID },
        'STALE',
      ),
    });
    expect(feedbackOf(detail)).toEqual([{ surface: 'supplier-record', outcome: 'STALE' }]);
    const list = await listTree({
      release: releaseFeedback(SESSION, { surface: 'supplier-write' }, 'IN_PROGRESS'),
    });
    expect(feedbackOf(list)).toEqual([{ surface: 'supplier-write', outcome: 'IN_PROGRESS' }]);
  });

  it('reads no bare word from the URL (FU-254 P1), and no token drawn for the other page', async () => {
    for (const word of ['STALE', 'IN_PROGRESS', 'UNAVAILABLE', 'RELEASED']) {
      expect(feedbackOf(await detailTree({ release: word }))).toEqual([
        { surface: 'supplier-record', outcome: undefined },
      ]);
      expect(feedbackOf(await listTree({ release: word }))).toEqual([
        { surface: 'supplier-write', outcome: undefined },
      ]);
    }
    const forRegistration = releaseFeedback(SESSION, { surface: 'supplier-write' }, 'STALE');
    expect(feedbackOf(await detailTree({ release: forRegistration }))).toEqual([
      { surface: 'supplier-record', outcome: undefined },
    ]);
  });
});
