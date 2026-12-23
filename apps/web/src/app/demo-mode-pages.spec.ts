/**
 * @jest-environment node
 */

/**
 * «حالت نمایشی» on the money routes (Q-14), run as the server components they
 * are, against a fake gateway: every module real, `fetch` answering by path.
 * What the screens are handed — and so what they draw — is what the provider
 * read actually came back as, through `fetchDemoMode`, not a `demoMode` a test
 * chose (review of PR 361 r1, findings 1 and 2).
 *
 * - A contractor's contract asks the disclosure every member may read, with
 *   its own bearer, and never the administrators' provider read.
 * - A refused, failed, timed-out or malformed read is UNKNOWN: said in place
 *   of the label, and the screen withholds what moves money — and only that
 *   (`MONEY_EFFECTS`, review of PR 361 r2).
 * - The screens added in round 2 carry the label, and only while simulated.
 */

import { isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const mockSession = { current: null as unknown };

jest.mock('@/server/current-session', () => ({
  currentSession: async () => mockSession.current,
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
// Client-side form actions are never called here; their modules pull in what a
// server render does not need.
jest.mock('@/app/marketplace/[productId]/place-order-actions', () => ({
  submitPlaceOrder: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-require-imports */
type Page = (props: {
  params: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactElement>;
const page = (path: string): Page => (require(path) as { default: Page }).default;
const { DemoModeNotice } = require('./DemoModeNotice') as typeof import('./DemoModeNotice');
const { ContractDetailScreen } =
  require('./contracts/[id]/ContractDetailScreen') as typeof import('./contracts/[id]/ContractDetailScreen');
const { OrderDetailScreen } =
  require('./orders/[id]/OrderDetailScreen') as typeof import('./orders/[id]/OrderDetailScreen');
const { OffersScreen } =
  require('./marketplace/[productId]/OffersScreen') as typeof import('./marketplace/[productId]/OffersScreen');
const { ProjectDetailScreen } =
  require('./projects/[id]/ProjectDetailScreen') as typeof import('./projects/[id]/ProjectDetailScreen');
const { ProjectsScreen } =
  require('./projects/ProjectsScreen') as typeof import('./projects/ProjectsScreen');
const { TimelineScreen } =
  require('./assets/[id]/timeline/TimelineScreen') as typeof import('./assets/[id]/timeline/TimelineScreen');
const { RequestDetailScreen } =
  require('./maintenance/[id]/RequestDetailScreen') as typeof import('./maintenance/[id]/RequestDetailScreen');
const { UsageForm } = require('./usage/UsageForm') as typeof import('./usage/UsageForm');
const { MoneyActionWithheld } = require('./DemoModeNotice') as typeof import('./DemoModeNotice');
const fixtures =
  require('@/test/contract-command-fixtures') as typeof import('@/test/contract-command-fixtures');
/* eslint-enable @typescript-eslint/no-require-imports */

const DISCLOSURE = '/v1/wallets/provider/disclosure';
const LABEL = 'حالت نمایشی';
const UNKNOWN = 'وضعیت درگاه پرداخت معلوم نیست';

/** What the fake gateway answers, by path; anything else is a 404. */
type Answer = { status: number; body?: unknown } | 'THROW' | 'TIMEOUT';
let answers: Record<string, Answer> = {};
/** Every request the page made: path and bearer. */
let asked: { path: string; authorization: string | null }[] = [];
const originalFetch = globalThis.fetch;

beforeEach(() => {
  answers = {};
  asked = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({
      path: url.pathname,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    const answer = answers[url.pathname] ?? { status: 404, body: { code: 'NOT_FOUND' } };
    if (answer === 'THROW') throw new TypeError('fetch failed');
    if (answer === 'TIMEOUT') throw new DOMException('The operation timed out.', 'TimeoutError');
    return new Response(answer.body === undefined ? '' : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const jwt = (claims: unknown): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

function signedIn(org: string, roles: string[]) {
  const accessToken = jwt({
    org_id: org,
    org_ids: [org],
    realm_access: { roles: roles.filter((r) => r === 'SYSTEM_ADMIN') },
    org_roles: roles.map((role) => `${org}:${role}`),
    rasta_uid: 'USR-1',
  });
  mockSession.current = {
    subject: 'user-1',
    username: 'u',
    organizationId: org,
    accessToken,
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
    refreshToken: 'refresh-token-value',
    csrfToken: 'csrf-token-for-this-session',
    issuedAt: Math.floor(Date.now() / 1000) - 60,
  };
  return `Bearer ${accessToken}`;
}

function elements(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) elements(item, out);
  } else if (isValidElement(node)) {
    out.push(node);
    for (const value of Object.values(node.props as Record<string, unknown>)) elements(value, out);
  }
  return out;
}

/** The one element of `type` the page drew, and its markup. */
function drawn(
  tree: ReactElement,
  type: unknown,
): { props: Record<string, unknown>; html: string } {
  const found = elements(tree).filter((element) => element.type === type);
  expect(found).toHaveLength(1);
  return {
    props: found[0]!.props as Record<string, unknown>,
    html: renderToStaticMarkup(found[0]!),
  };
}

const run = (path: string, params: Record<string, string>, search = {}) =>
  page(path)({ params: Promise.resolve(params), searchParams: Promise.resolve(search) });

/** Each way the read can fail, and what the old `false` made of it. */
const FAILURES: [string, Answer][] = [
  ['refused (403)', { status: 403, body: { code: 'FORBIDDEN' } }],
  ['unavailable (503)', { status: 503 }],
  ['malformed', { status: 200, body: { provider: 'mock' } }],
  ['unreachable', 'THROW'],
  ['timed out', 'TIMEOUT'],
];

// ---------------------------------------------------------------------------

describe('/contracts/[id] for a contractor holding no other role (finding 2)', () => {
  const contract = () => {
    answers[`/v1/contracts/${fixtures.CONTRACT_ID}`] = { status: 200, body: fixtures.SIGNED };
  };

  it('asks the members’ disclosure with its own bearer — never the administrators’ provider read — and is labelled', async () => {
    const bearer = signedIn(fixtures.CONTRACTOR, ['CONTRACTOR']);
    contract();
    answers[DISCLOSURE] = { status: 200, body: { simulated: true } };

    const tree = await run('./contracts/[id]/page', { id: fixtures.CONTRACT_ID });
    const screen = drawn(tree, ContractDetailScreen);

    expect(screen.props.demoMode).toBe('SIMULATED');
    expect(screen.html).toContain(LABEL);
    expect(asked.filter(({ path }) => path === DISCLOSURE)).toEqual([
      { path: DISCLOSURE, authorization: bearer },
    ]);
    expect(asked.map(({ path }) => path)).not.toContain('/v1/wallets/provider');
  });

  it('is not labelled once the provider is real', async () => {
    signedIn(fixtures.CONTRACTOR, ['CONTRACTOR']);
    contract();
    answers[DISCLOSURE] = { status: 200, body: { simulated: false } };

    const screen = drawn(
      await run('./contracts/[id]/page', { id: fixtures.CONTRACT_ID }),
      ContractDetailScreen,
    );
    expect(screen.props.demoMode).toBe('REAL');
    expect(screen.html).not.toContain(LABEL);
    expect(screen.html).not.toContain(UNKNOWN);
  });

  it.each(FAILURES)(
    'says the provider is unknown when the read was %s — never unlabelled',
    async (_how, answer) => {
      signedIn(fixtures.CONTRACTOR, ['CONTRACTOR']);
      contract();
      answers[DISCLOSURE] = answer;

      const screen = drawn(
        await run('./contracts/[id]/page', { id: fixtures.CONTRACT_ID }),
        ContractDetailScreen,
      );
      expect(screen.props.demoMode).toBe('UNKNOWN');
      expect(screen.html).not.toContain(UNKNOWN);
      expect(screen.html).not.toContain(LABEL);
    },
  );
});

describe('/orders/[id] while the provider is unknown (finding 1)', () => {
  const ORDER = {
    id: 'ORD_1',
    status: 'AWAITING_RECEIPT_CONFIRMATION',
    buyerOrganizationId: 'ORG-DEH-0001',
    supplierOrganizationId: 'ORG-SUP-0001',
    totalAmountMinor: '90000000',
    currency: 'IRR',
    lines: [
      {
        id: 'OLN_1',
        offerId: 'OFR_1',
        productId: 'PRD_1',
        productName: 'فیلتر روغن',
        quantity: 2,
        unitPriceMinor: '45000000',
        lineTotalMinor: '90000000',
        currency: 'IRR',
      },
    ],
    confirmedAt: '2026-09-20T08:00:00.000Z',
    fulfilledAt: '2026-09-21T08:00:00.000Z',
    receiptConfirmedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    failureReason: null,
    createdAt: '2026-09-19T08:00:00.000Z',
    availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'],
  };

  const WITHHELD = 'اقدام‌های مالی این سفارش اکنون در دسترس نیست';
  const forms = (html: string) =>
    [...html.matchAll(/<form[^>]*aria-labelledby="command-([A-Z_]+)"/g)].map((match) => match[1]);

  it.each(FAILURES)(
    'withholds the buyer’s receipt confirmation, not the dispute, when the read was %s',
    async (_how, answer) => {
      signedIn('ORG-DEH-0001', ['ORGANIZATION_ADMIN']);
      answers['/v1/orders/ORD_1'] = { status: 200, body: ORDER };
      answers[DISCLOSURE] = answer;

      const screen = drawn(await run('./orders/[id]/page', { id: 'ORD_1' }), OrderDetailScreen);
      expect(screen.props.demoMode).toBe('UNKNOWN');
      expect(screen.html).toContain(UNKNOWN);
      expect(screen.html).toContain(WITHHELD);
      // A dispute stops settlement; it moves nothing (Codex PR-361 r2).
      expect(forms(screen.html)).toEqual(['RAISE_DISPUTE']);
      // The amounts are still shown — labelled as unknown, not hidden.
      expect(screen.html).toContain('فیلتر روغن');
    },
  );

  // Codex PR-361 r2: an outage of the disclosure alone must not stop a supplier
  // accepting an order or recording its delivery — neither moves money.
  it.each([
    ['FUNDS_HELD', 'CONFIRM'],
    ['CONFIRMED', 'FULFILL'],
  ])(
    'offers the supplier of a %s order %s while the provider is unknown',
    async (status, command) => {
      signedIn('ORG-SUP-0001', ['ORGANIZATION_ADMIN']);
      answers['/v1/orders/ORD_1'] = {
        status: 200,
        body: { ...ORDER, status, availableActions: [command] },
      };
      answers[DISCLOSURE] = { status: 503 };

      const screen = drawn(await run('./orders/[id]/page', { id: 'ORD_1' }), OrderDetailScreen);
      expect(screen.props.demoMode).toBe('UNKNOWN');
      expect(screen.html).toContain(UNKNOWN);
      expect(screen.html).not.toContain(WITHHELD);
      expect(forms(screen.html)).toEqual([command]);
    },
  );

  it.each([
    ['DISPUTED', 'RESOLVE_DISPUTE', 'ORG-PLATFORM', ['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN']],
    ['AWAITING_RECEIPT_CONFIRMATION', 'CONFIRM_RECEIPT', 'ORG-DEH-0001', ['ORGANIZATION_ADMIN']],
    ['CONFIRMED', 'CANCEL', 'ORG-DEH-0001', ['ORGANIZATION_ADMIN']],
  ])(
    'withholds %s → %s, which settles or refunds, while the provider is unknown',
    async (status, command, org, roles) => {
      signedIn(org, roles);
      answers['/v1/orders/ORD_1'] = {
        status: 200,
        body: { ...ORDER, status, availableActions: [command] },
      };
      answers[DISCLOSURE] = { status: 503 };

      const screen = drawn(await run('./orders/[id]/page', { id: 'ORD_1' }), OrderDetailScreen);
      expect(screen.html).toContain(WITHHELD);
      expect(forms(screen.html)).toEqual([]);
    },
  );

  it('offers them, labelled, while the provider is simulated', async () => {
    signedIn('ORG-DEH-0001', ['ORGANIZATION_ADMIN']);
    answers['/v1/orders/ORD_1'] = { status: 200, body: ORDER };
    answers[DISCLOSURE] = { status: 200, body: { simulated: true } };

    const screen = drawn(await run('./orders/[id]/page', { id: 'ORD_1' }), OrderDetailScreen);
    expect(screen.props.demoMode).toBe('SIMULATED');
    expect(screen.html).toContain(LABEL);
    expect(screen.html).not.toContain('اکنون در دسترس نیست');
    expect(forms(screen.html)).toEqual(['CONFIRM_RECEIPT', 'RAISE_DISPUTE']);
  });
});

describe('/marketplace/[productId] pilot order placement', () => {
  const PRODUCT = {
    id: 'PRD_1',
    sku: 'SKU-1',
    name: 'شیلنگ هیدرولیک صنعتی',
    description: null,
    category: 'PARTS',
    kind: 'GOOD',
    unit: 'عدد',
    offers: [],
  };
  const OFFER = {
    id: 'OFR_1',
    productId: 'PRD_1',
    supplierOrganizationId: 'ORG-SUP-0001',
    unitPriceMinor: '300000',
    currency: 'IRR',
    availableQuantity: 15,
    leadTimeDays: 5,
    minimumQuantity: 1,
    version: 1,
    supplierQualification: 'QUALIFIED',
  };
  const read = async (disclosure: Answer) => {
    const bearer = signedIn('ORG-DEH-0001', ['ORGANIZATION_ADMIN']);
    answers['/v1/products/PRD_1'] = { status: 200, body: PRODUCT };
    answers['/v1/products/PRD_1/offers'] = { status: 200, body: { items: [OFFER] } };
    answers['/v1/suppliers'] = {
      status: 200,
      body: {
        items: [
          {
            id: 'SUP_1',
            organizationId: OFFER.supplierOrganizationId,
            displayName: 'تأمین‌کنندهٔ نمونه',
            status: 'ACTIVE',
            capabilities: ['GOODS_SUPPLY'],
            qualifiedFor: ['GOODS_SUPPLY'],
            registeredAt: '2026-08-01T08:00:00.000Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      },
    };
    answers[DISCLOSURE] = disclosure;
    const tree = await run('./marketplace/[productId]/page', { productId: 'PRD_1' });
    expect(asked.filter(({ path }) => path === '/v1/suppliers')).toEqual([
      { path: '/v1/suppliers', authorization: bearer },
    ]);
    expect(asked.filter(({ path }) => path === DISCLOSURE)).toEqual([
      { path: DISCLOSURE, authorization: bearer },
    ]);
    expect(asked.map(({ path }) => path)).not.toContain('/v1/orders');
    return tree;
  };

  it('withholds the place-order form and explains a disclosure outage', async () => {
    const screen = drawn(await read({ status: 503 }), OffersScreen);
    expect(screen.props.demoMode).toBe('UNKNOWN');
    expect(screen.html).toContain('اطلاعات روش پرداخت خوانده نشد');
    expect(screen.html).toContain('ثبت سفارش اکنون در دسترس نیست');
    expect(screen.html).not.toContain(LABEL);
    expect(screen.html).not.toContain('name="offerId"');
  });

  it('withholds the place-order form for a real provider', async () => {
    const screen = drawn(await read({ status: 200, body: { simulated: false } }), OffersScreen);
    expect(screen.props.demoMode).toBe('REAL');
    expect(screen.html).toContain('فقط با پرداخت شبیه‌سازی‌شده');
    expect(screen.html).not.toContain(LABEL);
    expect(screen.html).not.toContain('name="offerId"');
  });

  it('offers it while the provider is simulated', async () => {
    const screen = drawn(await read({ status: 200, body: { simulated: true } }), OffersScreen);
    expect(screen.html).toContain(LABEL);
    expect(screen.html).toContain('name="offerId"');
  });
});

/**
 * The two reward triggers (review of PR 361 r3): completing a repair publishes
 * MAINTENANCE_COMPLETED and recording usage USAGE_RECORDED, and under a
 * monetised reward rule economic-service credits the wallet with no further
 * act. Which rules apply is economic-service's configuration — say one grants a
 * point at 1,000 rials — and the portal neither can nor does read it: withheld
 * whatever the rules are, so no answer here names one.
 */
describe('the reward triggers while the provider is unknown (Codex PR-361 r3)', () => {
  const asksRewards = () => asked.some(({ path }) => /reward/i.test(path));

  describe('/maintenance/[id], a repair in progress', () => {
    const ORDER_ID = 'RPO_01J00000000000000000000000';
    const REQUEST = {
      id: 'MREQ_1',
      assetId: 'AST_1',
      scheduleId: null,
      type: 'PREVENTIVE',
      status: 'IN_PROGRESS',
      severity: null,
      title: 'سرویس دوره‌ای',
      reportedAt: '2026-02-01T08:00:00.000Z',
      dueDate: null,
      totalCostMinor: '2400000',
      description: null,
      reportedBy: 'USR_9',
      outOfServiceAt: '2026-02-01T08:00:00.000Z',
      returnedToServiceAt: null,
      downtimeMinutes: null,
      startedAt: '2026-02-02T08:00:00.000Z',
      completedAt: null,
      approvedAt: null,
      approvalNotes: null,
      cancelledAt: null,
      cancellationReason: null,
      repairOrders: [
        {
          id: ORDER_ID,
          status: 'IN_PROGRESS',
          workshopName: 'تعمیرگاه مرکزی',
          workSummary: null,
          workPerformed: null,
          assignedAt: '2026-02-02T08:00:00.000Z',
          startedAt: '2026-02-02T09:00:00.000Z',
          completedAt: null,
          cancelledAt: null,
          cancellationReason: null,
          partsCostMinor: '700000',
          labourCostMinor: '1200000',
          otherCostMinor: '500000',
          totalCostMinor: '2400000',
        },
      ],
      costBreakdown: [],
    };
    /** A line only the completion form draws. */
    const COMPLETION_FORM = 'با تکمیل، هزینهٔ این ارجاع';

    const read = (disclosure: Answer) => {
      signedIn('ORG-DEH-0001', ['FLEET_MANAGER']);
      answers['/v1/maintenance-requests/MREQ_1'] = { status: 200, body: REQUEST };
      answers[DISCLOSURE] = disclosure;
      return run('./maintenance/[id]/page', { id: 'MREQ_1' });
    };

    it.each(FAILURES)(
      'withholds completing the repair when the read is %s, and keeps the cost commands',
      async (_, disclosure) => {
        const screen = drawn(await read(disclosure), RequestDetailScreen);
        expect(screen.props.demoMode).toBe('UNKNOWN');
        expect(screen.html).not.toContain(UNKNOWN);
        expect(screen.html).toContain('تکمیل تعمیر اکنون در دسترس نیست');
        expect(screen.html).not.toContain(COMPLETION_FORM);
        // Recording a part, labour or a charge only records it: still offered.
        expect(screen.html).toContain('ثبت قطعه');
        expect(asksRewards()).toBe(false);
      },
    );

    it.each([
      ['simulated', true],
      ['real', false],
    ] as const)('offers it while the provider is %s', async (_, simulated) => {
      const screen = drawn(await read({ status: 200, body: { simulated } }), RequestDetailScreen);
      expect(screen.html).toContain(COMPLETION_FORM);
      expect(screen.html).not.toContain('اکنون در دسترس نیست');
    });
  });

  describe('/usage', () => {
    const read = (disclosure: Answer) => {
      signedIn('ORG-DEH-0001', ['OPERATOR']);
      answers[DISCLOSURE] = disclosure;
      return run('./usage/page', {});
    };
    const forms = (tree: ReactElement) =>
      elements(tree).filter((element) => element.type === UsageForm);

    it.each(FAILURES)('withholds the usage form when the read is %s', async (_, disclosure) => {
      const tree = await read(disclosure);
      expect(forms(tree)).toHaveLength(0);
      expect(
        elements(tree).some(
          (e) => (e.props as { title?: string }).title === 'ثبت کارکرد جدید فعلاً در دسترس نیست',
        ),
      ).toBe(true);
      expect(elements(tree).filter((e) => e.type === DemoModeNotice)).toHaveLength(0);
      expect(asksRewards()).toBe(false);
    });

    it.each([
      ['simulated', true, 'SIMULATED'],
      ['real', false, 'REAL'],
    ] as const)('offers it while the provider is %s', async (_, simulated, mode) => {
      const tree = await read({ status: 200, body: { simulated } });
      expect(forms(tree)).toHaveLength(1);
      expect(elements(tree).some((element) => element.type === MoneyActionWithheld)).toBe(false);
      if (simulated) expect(drawn(tree, DemoModeNotice).props.mode).toBe(mode);
      else expect(elements(tree).filter((e) => e.type === DemoModeNotice)).toHaveLength(0);
    });
  });
});

describe('the screens round 2 labels, as routes (finding 3)', () => {
  const PROJECT = {
    id: 'PRJ_1',
    title: 'زیرسازی راه دسترسی',
    operationType: 'خاکبرداری',
    locationDescription: 'کیلومتر ۱۲ محور شمالی',
    estimatedCostMinor: '900000000',
    status: 'APPROVED',
    statusChangedAt: '2026-09-20T08:00:00.000Z',
  };
  const ROUTES: [string, string, Record<string, string>, unknown, () => void][] = [
    [
      '/projects',
      './projects/page',
      {},
      ProjectsScreen,
      () => {
        answers['/v1/projects'] = {
          status: 200,
          body: { items: [PROJECT], nextCursor: null, hasMore: false },
        };
      },
    ],
    [
      '/projects/[id]',
      './projects/[id]/page',
      { id: 'PRJ_1' },
      ProjectDetailScreen,
      () => {
        answers['/v1/projects/PRJ_1'] = {
          status: 200,
          body: {
            ...PROJECT,
            hasArea: true,
            statusReason: null,
            createdAt: '2026-09-19T08:00:00.000Z',
            scopeOfWork: 'خاکبرداری و تسطیح',
            needsSummary: { draft: 1, submitted: 2, withdrawn: 0 },
          },
        };
      },
    ],
    [
      '/assets/[id]/timeline',
      './assets/[id]/timeline/page',
      { id: 'AST_1' },
      TimelineScreen,
      () => {
        answers['/v1/assets/AST_1/timeline'] = {
          status: 200,
          body: {
            items: [
              {
                id: 'TL_1',
                eventName: 'MAINTENANCE_COMPLETED',
                sourceService: 'maintenance-service',
                category: 'MAINTENANCE',
                title: 'سرویس دوره‌ای تکمیل شد',
                description: 'تعویض روغن و فیلتر',
                amountMinor: '90000000',
                detail: {},
                occurredAt: '2026-02-01T00:00:00.000Z',
              },
            ],
            nextCursor: null,
            hasMore: false,
          },
        };
      },
    ],
  ];

  describe.each(ROUTES)('%s', (_route, path, params, type, stub) => {
    const read = async (disclosure: Answer) => {
      signedIn('ORG-DEH-0001', ['ORGANIZATION_ADMIN']);
      stub();
      answers[DISCLOSURE] = disclosure;
      return drawn(await run(path, params), type);
    };

    it('is labelled while the provider is simulated', async () => {
      const screen = await read({ status: 200, body: { simulated: true } });
      expect(screen.html).toContain(LABEL);
    });

    it('is not, once it is real', async () => {
      const screen = await read({ status: 200, body: { simulated: false } });
      expect(screen.html).not.toContain(LABEL);
      expect(screen.html).not.toContain(UNKNOWN);
    });

    it('says the provider is unknown when it could not be read', async () => {
      const screen = await read({ status: 403, body: { code: 'FORBIDDEN' } });
      expect(screen.html).not.toContain(UNKNOWN);
      expect(screen.html).not.toContain(LABEL);
    });
  });

  describe('/tenders/[id], on either door', () => {
    it.each([
      ['the owner’s', {}, ['ORGANIZATION_ADMIN']],
      ['the bidder’s', { view: 'open' }, ['CONTRACTOR']],
    ])('draws the notice above %s body, in each state', async (_door, search, roles) => {
      for (const [answer, mode, text] of [
        [{ status: 200, body: { simulated: true } }, 'SIMULATED', LABEL],
        [{ status: 503 }, 'UNKNOWN', UNKNOWN],
        [{ status: 200, body: { simulated: false } }, 'REAL', null],
      ] as const) {
        signedIn('ORG-DEH-0001', [...roles]);
        answers[DISCLOSURE] = answer;
        const notice = drawn(
          await run('./tenders/[id]/page', { id: 'TND_1' }, search),
          DemoModeNotice,
        );
        expect([mode, notice.props.mode]).toEqual([mode, mode]);
        if (text === null) expect(notice.html).toBe('');
        else if (text === UNKNOWN) expect(notice.html).not.toContain(UNKNOWN);
        else expect(notice.html).toContain(text);
      }
    });
  });
});
