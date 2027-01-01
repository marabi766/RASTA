/**
 * @jest-environment node
 */
import { fetchQualificationCorrectionReason, fetchSupplier, fetchSuppliers } from './suppliers';
import {
  approveQualification,
  rejectQualification,
  type QualificationLookup,
} from './supplier-commands';
import type { WebSession } from './session';
import { useUnresolvedStore } from './unresolved-request';
import { memoryUnresolvedStore } from './unresolved-request-store';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_OWNER');

/**
 * Reading suppliers. The cases that would be silent if wrong: an actor id or
 * an evidence entry without its id, a malformed timestamp
 * crashing the render instead of answering `MALFORMED`, and a 404 (another
 * tenant's supplier) told apart from a refusal.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'owner',
  organizationId: 'ORG_OWNER',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const ENV = {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
};

beforeEach(() => {
  Object.assign(process.env, ENV);
});

function answering(body: unknown, status = 200) {
  const urls: string[] = [];
  const impl = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { impl, urls };
}

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

const SUPPLIER_SUMMARY = {
  id: 'SUP_1',
  organizationId: 'ORG_OWNER',
  displayName: 'تعمیرگاه البرز',
  status: 'ACTIVE',
  capabilities: ['WORKSHOP_SERVICE'],
  qualifiedFor: ['WORKSHOP_SERVICE'],
  registeredAt: '2026-08-01T08:00:00.000Z',
};

const SUPPLIER_DETAIL = {
  ...SUPPLIER_SUMMARY,
  registeredBy: 'USR_ACTOR_SECRET',
  qualifications: [
    {
      id: 'QUAL_1',
      capability: 'WORKSHOP_SERVICE',
      state: 'APPROVED',
      statement: 'مجهز به دستگاه بالانس',
      submittedBy: 'USR_ACTOR_SECRET',
      submittedAt: '2026-08-02T08:00:00.000Z',
      decidedBy: 'USR_ACTOR_SECRET',
      decidedAt: '2026-08-03T08:00:00.000Z',
      decisionNote: 'مستندات کامل بود',
      rejectionReason: null,
      evidence: [{ documentId: 'DOC_ACTOR_SECRET', label: 'مجوز' }],
      current: true,
    },
  ],
  suspensions: [
    {
      id: 'SUS_1',
      reason: 'شکایت تکراری مشتریان',
      suspendedBy: 'USR_ACTOR_SECRET',
      suspendedAt: '2026-09-01T08:00:00.000Z',
      reinstatedBy: null,
      reinstatedAt: null,
      reinstatementNote: null,
      open: true,
    },
  ],
};

const pageOf = (items: unknown[]) => ({ items, nextCursor: null, hasMore: false });

function omit<T extends object>(value: T, field: keyof T): unknown {
  const copy: Partial<T> = { ...value };
  delete copy[field];
  return copy;
}

const QUALIFICATION = SUPPLIER_DETAIL.qualifications[0]!;
const SUSPENSION = SUPPLIER_DETAIL.suspensions[0]!;

describe('checking the exact application before a supplier decision', () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => useUnresolvedStore(memoryUnresolvedStore()));
  afterEach(() => useUnresolvedStore());

  const userId = 'USR_FORMER_APPLICANT';
  const supplierId = SUPPLIER_DETAIL.id;
  const organizationId = 'ORG-SUP';
  const claims = { sub: SESSION.subject, rasta_uid: userId, org_ids: ['ORG-A'] };
  const reviewer = {
    ...SESSION,
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], claims),
  };
  const pending = {
    ...QUALIFICATION,
    submittedBy: 'USR_INDEPENDENT',
    state: 'SUBMITTED',
    current: false,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
  };
  const other = {
    ...pending,
    id: 'QUAL_OTHER',
    capability: 'GOODS_SUPPLY',
  };
  const detail = {
    ...SUPPLIER_DETAIL,
    organizationId,
    capabilities: [pending.capability, other.capability],
    qualifiedFor: [],
    qualifications: [pending],
    suspensions: [],
  };
  const path = ENV.API_GATEWAY_URL + '/v1/suppliers/' + supplierId;
  const reason = 'مدارک کافی نیست';
  const note = 'بازبینی انجام شد';

  function gateway(record: unknown, status = 200) {
    const requests: { url: string; method: string; body?: BodyInit | null }[] = [];
    const options: RequestInit[] = [];
    const impl: typeof fetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      requests.push({ url: String(url), method, body: init?.body });
      options.push(init ?? {});
      if (method === 'GET') {
        if (status === 0) throw new TypeError('read interrupted');
        return Response.json(record, { status });
      }
      const approving = String(url).endsWith('/approve');
      return Response.json({
        id: other.id,
        state: approving ? 'APPROVED' : 'REJECTED',
        decidedBy: userId,
        decidedAt: QUALIFICATION.decidedAt,
        rejectionReason: approving ? null : reason,
        decisionNote: note,
      });
    };
    jest.spyOn(globalThis, 'fetch').mockImplementation(impl);
    return { impl, requests, options };
  }

  const read = { method: 'GET', url: path, body: undefined };
  it.each([userId, SESSION.subject])(
    'blocks both decisions for the former member recorded as %s, only on their own application',
    async (submittedBy) => {
      const own = { ...pending, submittedBy, decisionNote: undefined };
      const record = { ...detail, qualifications: [own, other] };
      const page = await withFetch(answering(record).impl, () =>
        fetchSupplier(reviewer, supplierId),
      );
      expect(page.kind).toBe('OK');
      const serialized = JSON.stringify(page);
      for (const value of [
        userId,
        reviewer.subject,
        other.submittedBy,
        'submittedBy',
        'decidedBy',
      ]) {
        expect(serialized).not.toContain(value);
      }
      for (const verb of ['approve', 'reject'] as const) {
        const { impl, requests, options } = gateway(record);
        const decide = (id: string) =>
          verb === 'approve'
            ? approveQualification(reviewer, supplierId, id, { note }, impl)
            : rejectQualification(reviewer, supplierId, id, { reason, note }, impl);
        expect(await decide(own.id)).toEqual({
          kind: 'FORBIDDEN',
          correlationId: expect.any(String),
        });
        expect(requests).toEqual([read]);
        expect(await decide(other.id)).toEqual({
          kind: 'CREATED',
          data: { id: other.id },
          correlationId: expect.any(String),
        });
        expect(requests).toEqual([
          read,
          read,
          {
            method: 'POST',
            url: path + '/qualifications/' + other.id + '/' + verb,
            body: JSON.stringify(verb === 'approve' ? { note } : { reason, note }),
          },
        ]);
        for (const init of options) {
          const headers = new Headers(init.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + reviewer.accessToken);
          expect(headers.get('x-organization-id')).toBe(reviewer.organizationId);
          expect(headers.has('idempotency-key')).toBe(false);
          expect(init.cache).toBe('no-store');
        }
      }
    },
  );

  it.each([
    { ...detail, id: 'SUP_ELSEWHERE' },
    { ...detail, organizationId: ' ' },
    { ...detail, status: 'UNKNOWN' },
    { ...detail, qualifications: [pending, { ...pending, submittedBy: userId }] },
    ...[undefined, null, '', '  ', ' ' + userId, userId + '\u200b'].map((submittedBy) => ({
      ...detail,
      qualifications: [{ ...pending, submittedBy }],
    })),
    ...[
      { current: true },
      { state: 'UNKNOWN' },
      { decidedAt: QUALIFICATION.decidedAt },
      { decidedBy: userId },
    ].map((change) => ({
      ...detail,
      qualifications: [{ ...pending, ...change }],
    })),
  ])(
    'refuses unavailable or ambiguous evidence before sending a decision (case %#)',
    async (record) => {
      const { impl, requests } = gateway(record);
      expect(await approveQualification(reviewer, supplierId, pending.id, {}, impl)).toEqual({
        kind: 'UNAVAILABLE',
        status: 502,
        neverSent: true,
        correlationId: expect.any(String),
      });
      expect(requests).toEqual([read]);
    },
  );

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
    [0, 'UNAVAILABLE'],
  ] as const)('never treats a detail failure (%i) as an ambiguous write', async (status, kind) => {
    const { impl, requests } = gateway({ message: userId }, status);
    expect(await rejectQualification(reviewer, supplierId, pending.id, { reason }, impl)).toEqual({
      kind,
      correlationId: expect.any(String),
      ...(kind === 'UNAVAILABLE' ? { neverSent: true, status: expect.any(Number) } : {}),
    });
    expect(requests).toEqual([read]);
  });

  it.each([
    [{ ...detail, qualifications: [other] }, 'NOT_FOUND'],
    [
      { ...detail, qualifications: [{ ...QUALIFICATION, submittedBy: other.submittedBy }] },
      'INVALID',
    ],
    [{ ...detail, organizationId: reviewer.organizationId }, 'FORBIDDEN'],
  ] as const)(
    'does not decide an absent, stale or own-organization application (case %#)',
    async (record, kind) => {
      const { impl, requests } = gateway(record);
      expect((await approveQualification(reviewer, supplierId, pending.id, {}, impl)).kind).toBe(
        kind,
      );
      expect(requests).toEqual([read]);
    },
  );

  it('still excludes a member acting for a different organization', async () => {
    const member = {
      ...reviewer,
      accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], {
        ...claims,
        org_ids: ['ORG-A', organizationId],
      }),
    };
    const { impl, urls } = answering(detail);
    jest.spyOn(globalThis, 'fetch').mockImplementation(impl);
    expect((await approveQualification(member, supplierId, pending.id, {}, impl)).kind).toBe(
      'FORBIDDEN',
    );
    expect(urls).toEqual([path]);
  });

  it('allows an independent review while the supplier remains suspended', async () => {
    const { impl, requests } = gateway({
      ...detail,
      status: 'SUSPENDED',
      suspensions: [SUSPENSION],
      qualifications: [other],
    });
    expect((await approveQualification(reviewer, supplierId, other.id, {}, impl)).kind).toBe(
      'CREATED',
    );
    expect(requests.map(({ method }) => method)).toEqual(['GET', 'POST']);
  });

  it.each([
    ['../SUP_2', pending.id],
    [supplierId, '   '],
    [supplierId, 'QUAL_1/approve'],
  ] as const)(
    'rejects invalid identifiers before the read (case %#)',
    async (supplier, application) => {
      const { impl, urls } = answering(detail);
      jest.spyOn(globalThis, 'fetch').mockImplementation(impl);
      expect((await approveQualification(reviewer, supplier, application, {}, impl)).kind).toBe(
        'FORBIDDEN',
      );
      expect(urls).toEqual([]);
    },
  );

  it.each([
    { accessTokenExpiresAt: 0 },
    { csrfToken: 'new-login' },
    {
      accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], {
        ...claims,
        org_ids: ['ORG-A', organizationId],
      }),
    },
  ])('stops if the acting session changes during the read (case %#)', async (change) => {
    const session = { ...reviewer };
    const { impl, urls } = answering(detail);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      Object.assign(session, change);
      return impl(url, init);
    });
    const result = await approveQualification(session, supplierId, pending.id, {}, impl);
    expect(result.kind).toBe('FORBIDDEN');
    expect(urls).toEqual([path]);
  });

  it.each([
    { accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], { sub: SESSION.subject }) },
    { accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN', 'AUDITOR'], claims) },
    { accessToken: actingAccessToken('ORG-A', ['SUPPLIER'], claims) },
    { subject: '' },
    { organizationId: 'ORG-DIFFERENT' },
    { accessTokenExpiresAt: 0 },
  ])(
    'requires a live and identified platform reviewer before the read (case %#)',
    async (change) => {
      const { impl, urls } = answering(detail);
      expect(
        (await approveQualification({ ...reviewer, ...change }, supplierId, pending.id, {}, impl))
          .kind,
      ).toBe('FORBIDDEN');
      expect(urls).toEqual([]);
    },
  );
});

describe('an applicant recovering a rejected qualification', () => {
  const claims = { sub: SESSION.subject, rasta_uid: 'USR_APPLICANT' };
  const applicant = {
    ...SESSION,
    accessToken: actingAccessToken('ORG_OWNER', ['SUPPLIER'], claims),
  };
  const first = {
    ...QUALIFICATION,
    capability: 'WORKSHOP_SERVICE',
    submittedBy: claims.rasta_uid,
    state: 'REJECTED',
    current: false,
    rejectionReason: 'پروانه منقضی شده است',
  } as const;
  const later = {
    ...first,
    id: 'QUAL_2',
    submittedAt: '2026-08-04T08:00:00Z',
    decidedAt: '2026-08-05T08:00:00Z',
    rejectionReason: 'تصویر پروانه خوانا نیست',
  };
  const detail = {
    ...SUPPLIER_DETAIL,
    qualifiedFor: [],
    suspensions: [],
    qualifications: [omit(later, 'decisionNote'), first],
  };
  const receipt = {
    id: first.id,
    supplierId: detail.id,
    capability: first.capability,
    submittedAt: first.submittedAt,
    state: first.state,
    current: first.current,
    supplierStatus: 'ACTIVE',
  } as const;
  const found = { kind: 'FOUND', receipt } as const satisfies QualificationLookup;

  function resolve(
    lookup: QualificationLookup = found,
    session: WebSession = applicant,
  ): Promise<string | null> {
    return fetchQualificationCorrectionReason(session, detail.id, lookup);
  }

  it('reads only authenticated detail and returns just the reason for each exact receipt', async () => {
    const { impl, urls } = answering(detail);
    const request = jest.fn(impl);
    const second = { ...receipt, id: later.id, submittedAt: later.submittedAt };
    const reasons = await withFetch(request, async () => [
      await resolve(),
      await resolve({ kind: 'FOUND', receipt: second }),
    ]);
    // The original rejection carries a private note. Both carry evidence and actor ids.
    expect(reasons).toStrictEqual([first.rejectionReason, later.rejectionReason]);
    const url = `${ENV.API_GATEWAY_URL}/v1/suppliers/${detail.id}`;
    expect(urls).toEqual([url, url]);
    for (const [, init] of request.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${applicant.accessToken}`);
      expect(headers.get('x-organization-id')).toBe(detail.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  describe('after a token refresh switches the active organization', () => {
    const memberships = ['ORG_OWNER', 'ORG_OTHER'];
    const grants = ['ORG_OWNER:SUPPLIER', 'ORG_OTHER:SUPPLIER'];

    function refreshed(orgIds: readonly string[], orgRoles: readonly string[]): WebSession {
      return {
        ...applicant,
        accessToken: actingAccessToken('ORG_OTHER', [], {
          ...claims,
          org_ids: orgIds,
          org_roles: orgRoles,
        }),
      };
    }

    it.each<[string, string | null]>([
      ['ORG_OWNER', first.rejectionReason],
      ['ORG_OTHER', null],
    ])('checks the response from %s against the pin', async (organizationId, expected) => {
      const session = refreshed(memberships, grants);
      const request = jest.fn(answering({ ...detail, organizationId }).impl);
      expect(await withFetch(request, () => resolve(found, session))).toBe(expected);
      expect(request).toHaveBeenCalledTimes(1);
      const headers = new Headers(request.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(headers.get('x-organization-id')).toBe(detail.organizationId);
    });

    it.each<[string, WebSession]>([
      ['membership is revoked despite a stale grant', refreshed(['ORG_OTHER'], grants)],
      ['all pinned roles are lost', refreshed(memberships, ['ORG_OTHER:SUPPLIER'])],
      [
        'only the active organization grants a supplier role',
        refreshed(memberships, ['ORG_OWNER:OPERATOR', 'ORG_OTHER:SUPPLIER']),
      ],
    ])('skips the detail request when %s', async (_, session) => {
      const { impl, urls } = answering(detail);
      expect(await withFetch(impl, () => resolve(found, session))).toBeNull();
      expect(urls).toEqual([]);
    });
  });

  it('distinguishes two submissions even when the capability, actor and instant coincide', async () => {
    const other = { ...later, submittedAt: first.submittedAt };
    const { impl } = answering({ ...detail, qualifications: [other, first] });
    expect(await withFetch(impl, () => resolve())).toBe(first.rejectionReason);
  });

  it('keeps a suspended applicant’s historical reason separate from eligibility', async () => {
    const { impl } = answering({
      ...detail,
      status: 'SUSPENDED',
      suspensions: [SUSPENSION],
      qualifications: [{ ...first, submittedAt: '2026-08-02T11:30:00+03:30' }],
    });
    const suspended = { ...receipt, supplierStatus: 'SUSPENDED' } as const;
    expect(await withFetch(impl, () => resolve({ kind: 'FOUND', receipt: suspended }))).toBe(
      first.rejectionReason,
    );
  });

  it.each<[string, unknown]>([
    ['a foreign organization', { ...detail, organizationId: 'ORG_OTHER' }],
    ['a different supplier', { ...detail, id: 'SUP_2' }],
    ['contradictory standing', { ...detail, status: 'SUSPENDED' }],
    ['a directory summary', SUPPLIER_SUMMARY],
    ['only a newer rejection', { ...detail, qualifications: [later] }],
    ['identical duplicates', { ...detail, qualifications: [first, first] }],
    ['a conflicting duplicate', { ...detail, qualifications: [first, { ...later, id: first.id }] }],
    [
      'a duplicate from another actor',
      {
        ...detail,
        qualifications: [{ ...first, submittedBy: 'USR_OTHER' }, first],
      },
    ],
  ])('withholds a reason for %s', async (_, body) => {
    expect(await withFetch(answering(body).impl, () => resolve())).toBeNull();
  });

  it.each([
    { id: 'QUAL_OTHER' },
    { submittedBy: SESSION.subject },
    { submittedBy: undefined },
    { capability: 'GOODS_SUPPLY' },
    { submittedAt: '2026-08-02T08:00:00.0001Z' },
    { submittedAt: '2026-08-02T09:00:00Z' },
    { state: 'SUBMITTED' },
    { state: 'APPROVED' },
    { current: true },
    { decidedAt: null },
    { decidedAt: '2026-08-02T07:59:59Z' },
    { rejectionReason: null },
    { rejectionReason: '   ' },
    { rejectionReason: undefined },
    { rejectionReason: 'پروانه منقضی\u202e شده است' },
  ])(
    'never substitutes a private note, evidence or another rejection on mismatch %#',
    async (patch) => {
      const { impl } = answering({ ...detail, qualifications: [{ ...first, ...patch }, later] });
      expect(await withFetch(impl, () => resolve())).toBeNull();
    },
  );

  it.each([401, 403, 404, 503])('discloses nothing on a %i detail response', async (status) => {
    const { impl, urls } = answering(detail, status);
    expect(await withFetch(impl, () => resolve())).toBeNull();
    expect(urls).toHaveLength(1);
  });

  it.each<QualificationLookup>([
    { kind: 'UNAVAILABLE' },
    { kind: 'FOUND', receipt: { ...receipt, id: '' } },
    { kind: 'FOUND', receipt: { ...receipt, supplierId: 'SUP_OTHER' } },
    { kind: 'FOUND', receipt: { ...receipt, state: 'SUBMITTED' } },
    { kind: 'FOUND', receipt: { ...receipt, state: 'APPROVED', current: true } },
    { kind: 'FOUND', receipt: { ...receipt, current: true } },
  ])('does not request detail for an inapplicable lookup %#', async (lookup) => {
    const { impl, urls } = answering(detail);
    expect(await withFetch(impl, () => resolve(lookup))).toBeNull();
    expect(urls).toEqual([]);
  });

  it.each([
    { accessToken: actingAccessToken('ORG_OWNER', ['SYSTEM_ADMIN'], claims) },
    { accessToken: actingAccessToken('ORG_OWNER', ['SUPPLIER', 'AUDITOR'], claims) },
    { accessToken: actingAccessToken('ORG_OWNER', ['SUPPLIER']) },
    { organizationId: 'ORG_OTHER' },
    { organizationId: null },
    { accessTokenExpiresAt: 1 },
  ])('does not send a detail request without applicant authority %#', async (patch) => {
    const { impl, urls } = answering(detail);
    expect(await withFetch(impl, () => resolve(found, { ...applicant, ...patch }))).toBeNull();
    expect(urls).toEqual([]);
  });

  it('withholds the reason when the access token expires during the read', async () => {
    const expiry = applicant.accessTokenExpiresAt * 1_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { impl, urls } = answering(detail);
    const delayed: typeof fetch = async (url, init) => {
      now.mockReturnValue(expiry);
      return impl(url, init);
    };
    try {
      expect(await withFetch(delayed, () => resolve())).toBeNull();
      expect(urls).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });
});

describe('reading suppliers', () => {
  it('reads the directory with a page size and the filters that were set, and only those', async () => {
    const { impl, urls } = answering({
      items: [SUPPLIER_SUMMARY],
      nextCursor: 'c2',
      hasMore: true,
    });
    const result = await withFetch(impl, () =>
      fetchSuppliers(SESSION, { status: 'ACTIVE', capability: 'WORKSHOP_SERVICE', cursor: 'c1' }),
    );

    expect(urls[0]).toBe(
      'http://gateway.test:3000/v1/suppliers?limit=20&status=ACTIVE&capability=WORKSHOP_SERVICE&cursor=c1',
    );
    expect(result.kind === 'OK' && result.data.nextCursor).toBe('c2');

    const bare = answering({ items: [], nextCursor: null, hasMore: false });
    await withFetch(bare.impl, () => fetchSuppliers(SESSION));
    expect(bare.urls[0]).toBe('http://gateway.test:3000/v1/suppliers?limit=20');
  });

  it('encodes the id into the detail path', async () => {
    const { impl, urls } = answering(SUPPLIER_DETAIL);
    await withFetch(impl, () => fetchSupplier(SESSION, 'a/x?y'));
    expect(urls).toEqual(['http://gateway.test:3000/v1/suppliers/a%2Fx%3Fy']);
  });

  it('blocks a decoded parent segment before sending the credential', async () => {
    const { impl, urls } = answering(SUPPLIER_DETAIL);
    const result = await withFetch(impl, () => fetchSupplier(SESSION, '../x?y'));
    expect(result).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toEqual([]);
  });

  it('never lets an actor id into what the screen receives, and keeps evidence as the API returns it', async () => {
    const { impl } = answering(SUPPLIER_DETAIL);
    const result = await withFetch(impl, () => fetchSupplier(SESSION, 'SUP_1'));

    expect(result.kind).toBe('OK');
    expect(JSON.stringify(result)).not.toContain('USR_ACTOR_SECRET');
    // By id and label only: the portal never fetches or resolves a document.
    expect(result.kind === 'OK' && result.data.qualifications[0]?.evidence).toEqual([
      { documentId: 'DOC_ACTOR_SECRET', label: 'مجوز' },
    ]);
    expect(result.kind === 'OK' && result.data.qualifications[0]?.evidenceCount).toBe(1);
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
  ])('maps a %i from the service to %s', async (status, kind) => {
    const { impl } = answering(
      { code: 'X', message: 'raw service text', correlationId: 'c' },
      status,
    );
    const result = await withFetch(impl, () => fetchSupplier(SESSION, 'SUP_1'));
    expect(result.kind).toBe(kind);
    // No raw service text is carried into the result.
    expect(JSON.stringify(result)).not.toContain('raw service text');
  });

  describe('timestamps', () => {
    const BAD_INSTANTS = ['UPSTREAM_INVALID_TIMESTAMP', '', '2026-09-20', '2026-09-20T08:00:00'];

    it.each(BAD_INSTANTS)('refuses %j as a list registeredAt', async (bad) => {
      const { impl } = answering(pageOf([{ ...SUPPLIER_SUMMARY, registeredAt: bad }]));
      const result = await withFetch(impl, () => fetchSuppliers(SESSION));
      expect(result.kind).toBe('MALFORMED');
      expect(JSON.stringify(result)).not.toContain('UPSTREAM_INVALID');
    });

    it.each(['submittedAt', 'decidedAt'] as const)(
      'refuses a malformed qualification %s on the detail',
      async (field) => {
        const bad = answering({
          ...SUPPLIER_DETAIL,
          qualifications: [{ ...SUPPLIER_DETAIL.qualifications[0], [field]: 'not a date' }],
        });
        expect((await withFetch(bad.impl, () => fetchSupplier(SESSION, 'SUP_1'))).kind).toBe(
          'MALFORMED',
        );
      },
    );

    it('accepts a UTC instant with or without an offset', async () => {
      const { impl } = answering(
        pageOf([
          { ...SUPPLIER_SUMMARY, registeredAt: '2026-08-01T08:00:00Z' },
          { ...SUPPLIER_SUMMARY, registeredAt: '2026-08-01T11:30:00+03:30' },
        ]),
      );
      const result = await withFetch(impl, () => fetchSuppliers(SESSION));
      expect(result.kind).toBe('OK');
    });

    it('does not read a field the list never renders', async () => {
      const { impl } = answering(pageOf([{ ...SUPPLIER_SUMMARY, registeredBy: 'not rendered' }]));
      const result = await withFetch(impl, () => fetchSuppliers(SESSION));
      expect(result.kind).toBe('OK');
      expect(JSON.stringify(result)).not.toContain('registeredBy');
    });
  });

  it('treats a body that does not match the schema as malformed', async () => {
    const { impl } = answering({ items: 'nope', nextCursor: null, hasMore: false });
    const result = await withFetch(impl, () => fetchSuppliers(SESSION));
    expect(result.kind).toBe('MALFORMED');
  });
});

/**
 * Distinct from an invalid value: a field supplier-service's response schema
 * requires (`supplier/dto.ts`, `openapi/document.ts`) that is simply absent.
 * None may default into a fact — "never suspended", "closed", "not currently
 * valid", "no documents", "end of the directory" — so each omission is
 * `MALFORMED`, never `OK`.
 */
describe('a response missing a required field, not merely an invalid one', () => {
  async function detailWith(body: unknown) {
    const { impl } = answering(body);
    return withFetch(impl, () => fetchSupplier(SESSION, 'SUP_1'));
  }

  it.each(['items', 'nextCursor', 'hasMore'] as const)(
    'reads a directory page missing %s as MALFORMED',
    async (field) => {
      const { impl } = answering(omit(pageOf([SUPPLIER_SUMMARY]), field));
      expect((await withFetch(impl, () => fetchSuppliers(SESSION))).kind).toBe('MALFORMED');
    },
  );

  it.each(Object.keys(SUPPLIER_SUMMARY) as (keyof typeof SUPPLIER_SUMMARY)[])(
    'reads a directory entry missing %s as MALFORMED',
    async (field) => {
      const { impl } = answering(pageOf([omit(SUPPLIER_SUMMARY, field)]));
      expect((await withFetch(impl, () => fetchSuppliers(SESSION))).kind).toBe('MALFORMED');
    },
  );

  it.each<keyof typeof SUPPLIER_DETAIL>([
    ...(Object.keys(SUPPLIER_SUMMARY) as (keyof typeof SUPPLIER_SUMMARY)[]),
    'qualifications',
    'suspensions',
  ])('reads a detail missing %s as MALFORMED', async (field) => {
    expect((await detailWith(omit(SUPPLIER_DETAIL, field))).kind).toBe('MALFORMED');
  });

  it.each([
    'id',
    'capability',
    'state',
    'statement',
    'submittedAt',
    'decidedAt',
    'rejectionReason',
    'evidence',
    'current',
  ] as const)('reads a qualification missing %s as MALFORMED', async (field) => {
    expect(
      (await detailWith({ ...SUPPLIER_DETAIL, qualifications: [omit(QUALIFICATION, field)] })).kind,
    ).toBe('MALFORMED');
  });

  it.each(['id', 'reason', 'suspendedAt', 'reinstatedAt', 'reinstatementNote', 'open'] as const)(
    'reads a suspension missing %s as MALFORMED',
    async (field) => {
      expect(
        (await detailWith({ ...SUPPLIER_DETAIL, suspensions: [omit(SUSPENSION, field)] })).kind,
      ).toBe('MALFORMED');
    },
  );

  it('reads a qualification with no decisionNote key — the supplier’s own reading — and keeps the reason', async () => {
    // supplier-service leaves the reviewer's note out for everyone but a
    // reviewer (Codex review of PR 366, finding 1); absent is not malformed.
    const result = await detailWith({
      ...SUPPLIER_DETAIL,
      qualifications: [
        {
          ...(omit(QUALIFICATION, 'decisionNote') as object),
          state: 'REJECTED',
          rejectionReason: 'پروانه منقضی شده است',
        },
      ],
    });

    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(result.data.qualifications[0]).not.toHaveProperty('decisionNote');
    expect(result.data.qualifications[0]!.rejectionReason).toBe('پروانه منقضی شده است');
  });

  it('keeps an explicit [], false and null as the facts they are', async () => {
    const result = await detailWith({
      ...SUPPLIER_DETAIL,
      capabilities: [],
      qualifiedFor: [],
      qualifications: [
        {
          ...QUALIFICATION,
          state: 'SUBMITTED',
          statement: null,
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          evidence: [],
          current: false,
        },
      ],
      suspensions: [
        { ...SUSPENSION, reinstatedBy: null, reinstatedAt: null, reinstatementNote: null },
        {
          ...SUSPENSION,
          id: 'SUS_0',
          open: false,
          reinstatedAt: '2026-08-20T08:00:00.000Z',
          reinstatementNote: 'رفع شد',
        },
      ],
    });

    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(result.data.qualifiedFor).toEqual([]);
    expect(result.data.qualifications[0]).toMatchObject({
      statement: null,
      decidedAt: null,
      decisionNote: null,
      evidence: [],
      evidenceCount: 0,
      current: false,
    });
    expect(result.data.suspensions.map((s) => s.open)).toEqual([true, false]);

    const empty = await detailWith({ ...SUPPLIER_DETAIL, qualifications: [], suspensions: [] });
    expect(empty.kind === 'OK' && empty.data.suspensions).toEqual([]);

    const { impl } = answering({ items: [], nextCursor: null, hasMore: false });
    const page = await withFetch(impl, () => fetchSuppliers(SESSION));
    expect(page).toEqual({ kind: 'OK', data: { items: [], nextCursor: null, hasMore: false } });
  });
});
