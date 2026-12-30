import { offerPublished, offerUpdated } from '../../test/offer-published';
import {
  orderCompleted,
  orderCreated,
  orderFulfilled,
  orderFundsHeld,
  orderReceiptConfirmed,
} from '../../test/order-fulfilled';
import { purchaseOrderIssued } from '../../test/purchase-order-issued';
import { reviewSubmitted } from '../../test/review-submitted';
import { rfqCancelled } from '../../test/rfq-cancelled';
import { procurementDelivery, rfqIssued } from '../../test/rfq-issued';
import { inventoryDelivery, stockReleased } from '../../test/stock-released';
import { randomBytes } from 'node:crypto';
import { registry } from '@rasta/observability';
import { InternalTokenService, tryGetContext } from '@rasta/nest-common';
import type { NotificationIntent } from '../generated/prisma';
import { reservationNotices } from '../../test/funds-held';
import { insuranceRecorded } from '../../test/insurance-recorded';
import { settlementNotices } from '../../test/settlement-completed';
import { walletOpeningNotice } from '../../test/wallet-opened';
import {
  supplierDelivery,
  supplierTransition,
  supplierTransitions,
} from '../../test/supplier-suspension';
import { decideIntake } from '../intake/intake';
import type { ReadPolicyStanding } from './policy-standing';
import {
  LeaseLostError,
  type NotificationRepository,
} from '../notification/notification.repository';
import {
  RecipientResolutionError,
  type RecipientPort,
  type RecipientQuery,
} from '../recipients/recipient.port';
import { IdentityHttpRecipientAdapter } from '../recipients/identity-http.adapter';
import type { ScrubbedLogger } from '../logging/scrub';
import { REWARD_GRANTED_RULE, REWARD_LEVEL_CHANGED_RULE, RULES_BY_EVENT } from '../rules/rules';
import { ResolutionWorker, type ResolutionWorkerOptions } from './resolution.worker';

const options: ResolutionWorkerOptions = {
  pollIntervalMs: 60_000,
  batchSize: 10,
  leaseSeconds: 60,
  processingBudgetMs: 1_000,
  backoffMaxSeconds: 600,
  maxRecipients: 500,
  inAppTtlDays: 60,
  owner: 'worker-test',
};

function intent(overrides: Partial<NotificationIntent> = {}): NotificationIntent {
  // One reading of the clock for every field that means "now".
  const now = new Date();
  return {
    id: 'NTI_1',
    organizationId: 'ORG_A',
    sourceEventId: 'EVT_1',
    sourceEventName: 'INSURANCE_EXPIRING',
    sourceTopic: 'rasta.insurance.v1',
    sourcePartitionKey: 'POL_1',
    sourceStreamSeq: null,
    occurredAt: new Date('2026-09-17T06:00:00.000Z'),
    correlationId: 'COR_1',
    causationId: null,
    ruleKey: 'insurance.expiring',
    templateKey: 'insurance.expiring.in-app',
    severity: 'WARNING',
    classification: 'ROUTINE',
    subjectType: 'InsurancePolicy',
    subjectId: 'POL_1',
    dedupeKey: 'a'.repeat(64),
    contextData: {
      assetId: 'AST_1',
      policyId: 'POL_1',
      insurerName: 'Insurer',
      validTo: '2026-10-17',
      daysRemaining: 7,
    },
    status: 'PENDING',
    resolutionAttempts: 0,
    nextResolutionAt: now,
    lastResolutionError: null,
    claimToken: 'token-1',
    claimOwner: 'worker-test',
    claimExpiresAt: new Date(Date.now() + 60_000),
    resolvedAt: null,
    dispatchedAt: null,
    terminalReason: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

interface FakeRepository {
  repository: NotificationRepository;
  claimed: NotificationIntent[];
  deferred: { id: string; errorClass: string; nextResolutionAt: Date }[];
  suppressed: { id: string; reason: string }[];
  dispatched: Parameters<NotificationRepository['dispatch']>[0][];
  contextsSeen: (string | undefined)[];
  dispatchError?: Error;
}

function fakeRepository(claimed: NotificationIntent[]): FakeRepository {
  const state: FakeRepository = {
    claimed,
    deferred: [],
    suppressed: [],
    dispatched: [],
    contextsSeen: [],
    repository: undefined as unknown as NotificationRepository,
  };
  state.repository = {
    claimPending: jest.fn(async () => state.claimed.splice(0, 1)),
    deferResolution: jest.fn(
      async (row: NotificationIntent, errorClass: string, nextResolutionAt: Date) => {
        state.contextsSeen.push(tryGetContext()?.organizationId);
        state.deferred.push({ id: row.id, errorClass, nextResolutionAt });
        return true;
      },
    ),
    suppress: jest.fn(async (row: NotificationIntent, reason: string) => {
      state.contextsSeen.push(tryGetContext()?.organizationId);
      state.suppressed.push({ id: row.id, reason });
      return true;
    }),
    dispatch: jest.fn(async (input: Parameters<NotificationRepository['dispatch']>[0]) => {
      state.contextsSeen.push(tryGetContext()?.organizationId);
      if (state.dispatchError) throw state.dispatchError;
      state.dispatched.push(input);
      const failed = 'errorClass' in input.rendered;
      const emailable = input.emailTemplate
        ? input.recipients.filter((recipient) => recipient.email).length
        : 0;
      return {
        // Two rows per recipient now: one per channel.
        deliveries: input.recipients.length * 2,
        inApp: failed ? 0 : input.recipients.length,
        // The stub never suppresses in-app. The preference ladder is exercised
        // exhaustively in `precedence.spec.ts` and against a real database in
        // the integration suite; deciding it here would be testing the fake.
        inAppSuppressed: 0,
        emailQueued: emailable,
        emailSuppressed: input.recipients.length - emailable,
        emailDeferred: 0,
      };
    }),
    pendingSummary: jest.fn(async () => ({ pending: 0, oldestAgeSeconds: 0 })),
  } as unknown as NotificationRepository;
  return state;
}

function port(
  handler: (query: RecipientQuery) => Promise<{
    recipients: { userId: string; role: string; email: string | null }[];
    truncated: boolean;
  }>,
): RecipientPort & { queries: RecipientQuery[] } {
  const queries: RecipientQuery[] = [];
  return {
    queries,
    resolve: async (query) => {
      queries.push(query);
      return handler(query);
    },
  };
}

function silent(): ScrubbedLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (message: string) => void lines.push(message);
  return { lines, info: push, warn: push, error: push, debug: push };
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const metric = await registry.getSingleMetric(name)?.get();
  const sample = metric?.values.find((value) =>
    Object.entries(labels).every(([key, expected]) => value.labels[key] === expected),
  );
  return sample?.value ?? 0;
}

describe('policy recording at dispatch', () => {
  const organizationId = 'ORG-SEED-1';
  const event = insuranceRecorded(organizationId, 2);
  const notCounting = { transferred: false, counts: false };
  const standing = {
    transferred: false,
    counts: true,
    organizationId,
    assetId: event.payload.assetId,
    policyId: event.aggregateId,
    ownershipGeneration: 2,
  };

  async function resolveRecording(readPolicyStanding?: ReadPolicyStanding) {
    const decision = decideIntake(event, { topic: 'rasta.insurance.v1', partition: 0 });
    if (decision.kind !== 'INTENT') throw new Error('Expected recording intent');
    const repo = fakeRepository([intent(decision.intent)]);
    const directory = port(async () => ({
      recipients: [
        { userId: 'USR-ONE', role: 'FLEET_MANAGER', email: 'synthetic@example.invalid' },
        { userId: 'USR-TWO', role: 'DRIVER', email: null },
      ],
      truncated: false,
    }));
    const logger = silent();
    const settings = readPolicyStanding ? { ...options, readPolicyStanding } : options;
    await new ResolutionWorker(repo.repository, directory, settings, logger).tick();
    return { repo, directory, logger };
  }

  it('checks current standing and fresh roles before a scoped inbox-only dispatch', async () => {
    const read = jest.fn(async () => standing);
    const { repo, directory } = await resolveRecording(read);
    expect(read).toHaveBeenCalledWith({
      organizationId,
      assetId: event.payload.assetId,
      policyId: event.aggregateId,
      correlationId: event.correlationId,
    });
    expect(directory.queries).toMatchObject([{ organizationId, fresh: true }]);
    expect(repo.dispatched).toMatchObject([
      {
        recipients: [{ userId: 'USR-ONE', role: 'FLEET_MANAGER', email: null }],
        emailTemplate: null,
        rule: { requiresScopedOptIn: true, category: 'POLICIES' },
        rendered: {
          title: 'ثبت بیمه‌نامه در رستا',
          body: expect.stringContaining('به معنای تأیید صدور بیمه‌نامه از سوی بیمه‌گر نیست'),
          actionPath: '/assets/AST-SEED-1',
        },
      },
    ]);
  });

  it.each([
    notCounting,
    { ...standing, organizationId: 'ORG-SEED-2' },
    { ...standing, assetId: 'AST-SEED-2' },
    { ...standing, policyId: 'INS_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    { ...standing, ownershipGeneration: 4 },
    { ...standing, ownershipGeneration: 1 },
  ])('suppresses a non-owner or mismatched standing %#', async (response) => {
    const { repo } = await resolveRecording(async () => response);
    expect(repo.suppressed).toMatchObject([{ reason: 'NO_ELIGIBLE_RECIPIENT' }]);
    expect(repo.dispatched).toEqual([]);
    expect(repo.deferred).toEqual([]);
  });

  it.each([
    { read: undefined, reason: 'UNREACHABLE' },
    {
      read: async () => {
        throw new Error('private upstream content');
      },
      reason: 'UNREACHABLE',
    },
    {
      read: async () => ({ ...standing, ownershipGeneration: undefined }),
      reason: 'MALFORMED_RESPONSE',
    },
    {
      read: async () => ({ ...standing, detail: 'private upstream content' }),
      reason: 'MALFORMED_RESPONSE',
    },
    { read: async () => ({ counts: false }), reason: 'MALFORMED_RESPONSE' },
    {
      read: async () => ({ ...notCounting, transferred: true }),
      reason: 'MALFORMED_RESPONSE',
    },
    {
      read: async () => ({ ...notCounting, organizationId }),
      reason: 'MALFORMED_RESPONSE',
    },
    {
      read: async () => ({
        ...notCounting,
        assetId: standing.assetId,
        policyId: standing.policyId,
        reason: 'NOT_CURRENT_OWNER',
      }),
      reason: 'MALFORMED_RESPONSE',
    },
    {
      read: async () => ({ ...notCounting, reason: 'private upstream content' }),
      reason: 'MALFORMED_RESPONSE',
    },
  ])('defers without disclosing authority failures %#', async ({ read, reason }) => {
    const { repo, logger } = await resolveRecording(read);
    expect(repo.dispatched).toEqual([]);
    expect(repo.suppressed).toEqual([]);
    expect(repo.deferred).toMatchObject([{ errorClass: reason }]);
    expect(logger.lines.join(' ')).not.toContain('private upstream content');
  });
});

describe('inventory reservation expiry recipients', () => {
  it('resolves current owner operators only and never forwards email or stock details', async () => {
    const owner = 'ORG-OWNER';
    const event = stockReleased(owner);
    const decision = decideIntake(
      event,
      { ...inventoryDelivery, key: event.aggregateId },
      RULES_BY_EVENT,
    );
    if (decision.kind !== 'INTENT') throw new Error('Expected reservation expiry');
    const repo = fakeRepository([intent(decision.intent)]);
    const excludedRoles = ['AUDITOR', 'SYSTEM_ADMIN'];
    const directory = port(async () => ({
      recipients: [
        { userId: 'USR-OWNER', role: 'ORGANIZATION_ADMIN', email: 'owner@example.invalid' },
        { userId: 'USR-OTHER', role: 'PROCUREMENT_USER', email: null },
        ...excludedRoles.flatMap((role) => [
          { userId: role, role: 'ORGANIZATION_ADMIN', email: null },
          { userId: role, role, email: null },
        ]),
      ],
      truncated: false,
    }));
    await new ResolutionWorker(repo.repository, directory, options, silent()).tick();
    expect(repo.contextsSeen).toEqual([owner]);
    expect(directory.queries).toMatchObject([
      { organizationId: owner, roles: ['ORGANIZATION_ADMIN'], excludedRoles, fresh: true },
    ]);
    expect(repo.dispatched).toMatchObject([
      {
        intent: { organizationId: owner, contextData: {} },
        recipients: [{ userId: 'USR-OWNER', role: 'ORGANIZATION_ADMIN', email: null }],
        emailTemplate: null,
        rule: { requiresScopedOptIn: true, category: 'EXPIRY' },
        rendered: {
          title: 'مهلت رزرو موجودی تمام شد',
          body: 'موجودی رزروشده آزاد شد. برای تأمین سفارش‌ها، موجودی قابل تخصیص را دوباره بررسی کنید.',
          actionPath: '/inventory',
        },
      },
    ]);
  });
});

describe('procurement buyer recipients', () => {
  const receipts = [
    {
      build: purchaseOrderIssued,
      title: 'سفارش خرید صادر شد',
      body: 'سفارش خرید سازمان شما صادر شد. برای پیگیری، فهرست استعلام‌های خرید را ببینید.',
    },
    {
      build: rfqCancelled,
      title: 'استعلام قیمت لغو شد',
      body: 'استعلام قیمت گروهی سازمان شما لغو شد. برای پیگیری، فهرست استعلام‌های خرید را ببینید.',
    },
  ];
  it.each(receipts)('only current buyer roles see $title', async ({ build, title, body }) => {
    const buyer = 'ORG-BUYER';
    const event = build(buyer, 'ORG-SUPPLIER');
    const decision = decideIntake(event, procurementDelivery, RULES_BY_EVENT);
    if (decision.kind !== 'INTENT') throw new Error('Expected a buyer receipt');
    const repo = fakeRepository([intent(decision.intent)]);
    const roles = ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'];
    const excludedRoles = ['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER'];
    const directory = port(async () => ({
      recipients: [
        ...roles.map((role) => ({ userId: 'USR-' + role, role, email: 'buyer@example.invalid' })),
        { userId: 'USR-OTHER', role: 'FLEET_MANAGER', email: null },
        ...excludedRoles.flatMap((role) => [
          { userId: role, role: 'PROCUREMENT_USER', email: null },
          { userId: role, role, email: null },
        ]),
      ],
      truncated: false,
    }));
    await new ResolutionWorker(repo.repository, directory, options, silent()).tick();
    expect(repo.contextsSeen).toEqual([buyer]);
    expect(directory.queries).toMatchObject([
      { organizationId: buyer, roles, excludedRoles, fresh: true },
    ]);
    expect(repo.dispatched).toMatchObject([
      {
        intent: { organizationId: buyer, contextData: {} },
        recipients: roles.map((role) => ({ userId: 'USR-' + role, role, email: null })),
        emailTemplate: null,
        rule: { requiresScopedOptIn: true, category: 'ORDERS' },
        rendered: {
          title,
          body,
          actionPath: '/procurement/discovery?view=buyer',
        },
      },
    ]);
  });
});

describe('confidential RFQ invitation recipients', () => {
  it('resolves each invited organization freshly and vetoes mixed oversight roles', async () => {
    const suppliers = ['ORG-FIRST', 'ORG-SECOND'];
    const event = rfqIssued('ORG-BUYER', suppliers);
    const decision = decideIntake(event, procurementDelivery, RULES_BY_EVENT);
    if (decision.kind !== 'BATCH') throw new Error('Expected RFQ invitations');
    const repo = fakeRepository(decision.intents.map(({ intent: input }) => intent(input)));
    const oversight = ['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN'];
    const directory = port(async ({ organizationId }) => ({
      recipients: [
        { userId: 'USR-' + organizationId, role: 'SUPPLIER', email: 'synthetic@example.invalid' },
        { userId: 'USR-ADMIN', role: 'ORGANIZATION_ADMIN', email: null },
        ...oversight.flatMap((role) => [
          { userId: role, role, email: null },
          { userId: role, role: 'SUPPLIER', email: null },
        ]),
      ],
      truncated: false,
    }));
    await new ResolutionWorker(repo.repository, directory, options, silent()).tick();
    expect(repo.contextsSeen).toEqual(suppliers);
    expect(directory.queries).toMatchObject(
      suppliers.map((organizationId) => ({
        organizationId,
        roles: ['SUPPLIER'],
        excludedRoles: oversight,
        fresh: true,
      })),
    );
    expect(repo.dispatched).toMatchObject(
      suppliers.map((organizationId) => ({
        intent: { organizationId, contextData: {} },
        recipients: [{ userId: 'USR-' + organizationId, role: 'SUPPLIER', email: null }],
        emailTemplate: null,
        rule: { requiresScopedOptIn: true, category: 'SUPPLIERS' },
        rendered: {
          title: 'دعوت به استعلام قیمت محرمانه',
          body: expect.stringContaining('دعوت‌های تأمین‌کننده'),
          actionPath: '/procurement/discovery?view=supplier',
        },
      })),
    );
  });
});

describe('supplier notice recipients', () => {
  const affected = 'ORG-AFFECTED';
  const roles = ['ORGANIZATION_ADMIN', 'SUPPLIER', 'WORKSHOP', 'CONTRACTOR'];
  const titles = {
    SUPPLIER_QUALIFIED: 'درخواست احراز صلاحیت تأمین‌کننده تأیید شد',
    SUPPLIER_REJECTED: 'درخواست احراز صلاحیت تأمین‌کننده رد شد',
    SUPPLIER_SUSPENDED: 'فعالیت تأمین‌کننده تعلیق شد',
    SUPPLIER_REINSTATED: 'تعلیق تأمین‌کننده رفع شد',
  };

  const receiptEvents = {
    OFFER_PUBLISHED: offerPublished,
    OFFER_UPDATED: offerUpdated,
    REVIEW_SUBMITTED: reviewSubmitted,
    ORDER_CREATED: (supplier: string) => orderCreated('ORG-BUYER', supplier),
    ORDER_FUNDS_HELD: (supplier: string) => orderFundsHeld.makeEvent('ORG-BUYER', supplier),
    ORDER_FULFILLED: (supplier: string) => orderFulfilled('ORG-BUYER', supplier),
    ORDER_RECEIPT_CONFIRMED: (supplier: string) =>
      orderReceiptConfirmed(orderFulfilled('ORG-BUYER', supplier)),
    ORDER_COMPLETED: (supplier: string) => orderCompleted(orderFulfilled('ORG-BUYER', supplier)),
  };

  function setup(
    name: (typeof supplierTransitions)[number] | keyof typeof receiptEvents,
    localRoles: string[],
    failFirst = false,
  ) {
    const isOrder =
      name === 'ORDER_CREATED' ||
      name === 'ORDER_FUNDS_HELD' ||
      name === 'ORDER_FULFILLED' ||
      name === 'ORDER_RECEIPT_CONFIRMED' ||
      name === 'ORDER_COMPLETED';
    const decision =
      name === 'OFFER_PUBLISHED' ||
      name === 'OFFER_UPDATED' ||
      name === 'REVIEW_SUBMITTED' ||
      isOrder
        ? decideIntake(
            receiptEvents[name](affected),
            { topic: 'rasta.marketplace.v1', partition: 0 },
            RULES_BY_EVENT,
          )
        : decideIntake(supplierTransition(name), supplierDelivery, RULES_BY_EVENT);
    if (decision.kind !== 'INTENT') throw new Error('Expected supplier intent');
    const receipt = isOrder ? decision.additional : decision;
    if (!receipt) throw new Error('Missing supplier receipt');
    const row = intent(receipt.intent);
    const repo = fakeRepository([row]);
    const active = { status: 'ACTIVE', email: 'member@example.test' };
    const members = [
      { ...active, id: 'foreign', org: 'ORG-FOREIGN', roles: ['SUPPLIER'] },
      { ...active, id: 'auditor', org: affected, roles: ['SUPPLIER', 'AUDITOR'] },
      { ...active, id: 'inactive', org: affected, roles, status: 'SUSPENDED' },
      { ...active, id: 'buyer', org: affected, roles: ['PROCUREMENT_USER'] },
      { ...active, id: 'operator', org: affected, roles: ['SYSTEM_ADMIN', 'UNION_ADMIN'] },
      ...localRoles.map((role) => ({ ...active, id: role, org: affected, roles: [role] })),
    ];
    const tokens = new InternalTokenService(randomBytes(32).toString('hex'), 'rasta-internal', 300);
    const scopes: (string | undefined)[] = [];
    const directory = new IdentityHttpRecipientAdapter(
      { baseUrl: 'http://identity.test', timeoutMs: 1000 },
      tokens,
      async (_url, init) => {
        const token = new Headers(init?.headers).get('x-internal-token');
        if (!token) throw new Error('Missing signed tenant');
        const claims = await tokens.verify(token, 'identity-service');
        scopes.push(claims.organizationId);
        if (failFirst && scopes.length === 1) return new Response(null, { status: 503 });
        const items = members.filter(({ org }) => org === claims.organizationId);
        return Response.json({ items });
      },
    );
    const resolve = jest.spyOn(directory, 'resolve');
    const worker = new ResolutionWorker(repo.repository, directory, options, silent());
    return { worker, repo, row, scopes, resolve };
  }

  const sellerEvents = [
    'OFFER_PUBLISHED',
    'OFFER_UPDATED',
    'REVIEW_SUBMITTED',
    'ORDER_CREATED',
    'ORDER_FUNDS_HELD',
    'ORDER_FULFILLED',
    'ORDER_RECEIPT_CONFIRMED',
    'ORDER_COMPLETED',
  ] as const;
  it.each(sellerEvents)('retries %s for active sellers in the signed tenant', async (name) => {
    const sellers = ['ORGANIZATION_ADMIN', 'SUPPLIER'];
    const { worker, repo, row, scopes, resolve } = setup(name, roles, true);
    await worker.tick();
    expect(repo.deferred).toMatchObject([{ id: row.id, errorClass: 'REFUSED' }]);
    expect(repo.dispatched).toEqual([]);
    repo.claimed.push(row);
    await worker.tick();
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: affected,
        roles: sellers,
        excludedRoles: ['AUDITOR'],
        fresh: true,
      }),
    );
    expect(new Set(scopes)).toEqual(new Set([affected]));
    expect(repo.dispatched).toMatchObject([
      {
        recipients: sellers.map((role) => ({ userId: role, role, email: null })),
        emailTemplate: null,
        rendered: {
          actionPath:
            name === 'OFFER_PUBLISHED' || name === 'OFFER_UPDATED'
              ? '/marketplace/offers'
              : '/orders/' + row.sourcePartitionKey,
        },
      },
    ]);
  });
  it.each(supplierTransitions)(
    'uses fresh, signed membership after a failed lookup for %s',
    async (name) => {
      const { worker, repo, row, scopes, resolve } = setup(name, roles, true);
      await worker.tick();
      expect(repo.deferred).toMatchObject([{ id: row.id, errorClass: 'REFUSED' }]);
      expect(repo.dispatched).toEqual([]);
      expect(repo.suppressed).toEqual([]);
      repo.claimed.push(row);
      await worker.tick();
      expect(resolve).toHaveBeenLastCalledWith(
        expect.objectContaining({
          organizationId: affected,
          roles,
          excludedRoles: ['AUDITOR'],
          fresh: true,
        }),
      );
      expect(new Set(scopes)).toEqual(new Set([affected]));
      expect(repo.dispatched).toMatchObject([
        {
          recipients: roles.map((role) => ({ userId: role, role, email: null })),
          emailTemplate: null,
          rule: { category: 'SUPPLIERS', requiresScopedOptIn: true },
          rendered: {
            title: titles[name],
            actionPath: '/suppliers/' + row.sourcePartitionKey,
          },
        },
      ]);
    },
  );

  it.each([...supplierTransitions, ...sellerEvents])(
    'suppresses %s when only a foreign supplier is eligible',
    async (name) => {
      const { worker, repo, row, scopes } = setup(name, []);
      await worker.tick();
      expect(new Set(scopes)).toEqual(new Set([affected]));
      expect(repo.suppressed).toEqual([{ id: row.id, reason: 'NO_ELIGIBLE_RECIPIENT' }]);
      expect(repo.dispatched).toEqual([]);
    },
  );
});

describe('ResolutionWorker', () => {
  async function resolveFinanceNotice(ruleKey: string): Promise<FakeRepository> {
    const notice = intent({
      organizationId: 'ORG-ONE',
      ruleKey,
      contextData: {},
    });
    const repo = fakeRepository([notice]);
    const admin = { status: 'ACTIVE', roles: ['ORGANIZATION_ADMIN'], email: 'admin@example.test' };
    const items = [
      { ...admin, id: 'auditor', roles: ['ORGANIZATION_ADMIN', 'AUDITOR'] },
      { ...admin, id: 'inactive', status: 'SUSPENDED' },
      { ...admin, id: 'operator', roles: ['OPERATOR'] },
      { ...admin, id: 'org', roles: ['ORGANIZATION_ADMIN', 'UNION_ADMIN'] },
      { ...admin, id: 'union', roles: ['UNION_ADMIN'] },
      { ...admin, id: 'system', roles: ['SYSTEM_ADMIN'] },
    ];
    const directory = new IdentityHttpRecipientAdapter(
      { baseUrl: 'http://identity.test', timeoutMs: 1000 },
      new InternalTokenService(randomBytes(32).toString('hex'), 'rasta-internal', 300),
      async () => Response.json({ items }),
    );
    const resolve = jest.spyOn(directory, 'resolve');
    await new ResolutionWorker(
      repo.repository,
      directory,
      { ...options, maxRecipients: 3 },
      silent(),
    ).tick();
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'ORG-ONE', fresh: true }),
    );
    return repo;
  }

  it('only tells active non-auditor payer admins that simulated authorization awaited completion', async () => {
    const repo = await resolveFinanceNotice('payment.authorized');
    expect(repo.dispatched).toMatchObject([
      {
        recipients: [{ userId: 'org', role: 'ORGANIZATION_ADMIN', email: null }],
        rule: { category: 'FINANCE', requiresScopedOptIn: true },
        rendered: {
          title: 'مجوز پرداخت شبیه‌سازی‌شده صادر شد',
          body: 'وضعیت پرداخت هنگام صدور مجوز «در انتظار تکمیل» بود. این مجوز به معنای شارژ کیف پول سازمان نیست.',
          actionPath: '/wallet',
        },
        emailTemplate: null,
      },
    ]);
  });

  it.each([...reservationNotices, walletOpeningNotice])(
    'rechecks wallet access after a failed $ruleKey directory lookup ($#)',
    async ({ createEvent, title, body, actionPath }) => {
      const event = createEvent('ORG-ONE');
      const decision = decideIntake(
        event,
        { topic: 'rasta.economic.v1', partition: 0 },
        RULES_BY_EVENT,
      );
      if (decision.kind !== 'INTENT') throw new Error('Expected a wallet notice');
      const row = intent(decision.intent);
      const repo = fakeRepository([row]);
      const admin = { userId: 'USR-ADMIN', role: 'ORGANIZATION_ADMIN', email: null };
      const directory = port(async () => ({ recipients: [admin], truncated: false }));
      const resolve = jest
        .spyOn(directory, 'resolve')
        .mockRejectedValueOnce(new RecipientResolutionError('UNREACHABLE', 'down'));
      const worker = new ResolutionWorker(repo.repository, directory, options, silent());
      await worker.tick();
      expect(repo.dispatched).toEqual([]);
      expect(repo.deferred).toMatchObject([{ id: row.id, errorClass: 'UNREACHABLE' }]);
      repo.claimed.push({ ...row, resolutionAttempts: 1 });
      await worker.tick();
      expect(resolve).toHaveBeenCalledTimes(2);
      for (const [query] of resolve.mock.calls) {
        expect(query).toMatchObject({
          organizationId: 'ORG-ONE',
          fresh: true,
          roles: ['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'],
          excludedRoles: ['AUDITOR'],
        });
      }
      expect(repo.dispatched).toMatchObject([
        { recipients: [admin], rendered: { title, body, actionPath }, emailTemplate: null },
      ]);
    },
  );

  it.each(settlementNotices)(
    'filters auditors and inactive members before limiting $ruleKey recipients',
    async ({ ruleKey, title, body }) => {
      const repo = await resolveFinanceNotice(ruleKey);
      expect(repo.dispatched).toMatchObject([
        {
          recipients: [
            { userId: 'org', role: 'ORGANIZATION_ADMIN', email: null },
            { userId: 'union', role: 'UNION_ADMIN', email: null },
            { userId: 'system', role: 'SYSTEM_ADMIN', email: null },
          ],
          rule: { category: 'FINANCE', requiresScopedOptIn: true },
          rendered: {
            title,
            body,
            actionPath: null,
          },
          emailTemplate: null,
        },
      ]);
    },
  );

  it.each([...settlementNotices, walletOpeningNotice, { ruleKey: 'funds.held' }])(
    'suppresses $ruleKey for unauthorized and conflicting directory rows',
    async ({ ruleKey }) => {
      const notice = intent({ ruleKey, contextData: {} });
      const repo = fakeRepository([notice]);
      const directory = port(async () => ({
        recipients: [
          { userId: 'USR-OTHER', role: 'PROCUREMENT_USER', email: null },
          { userId: 'USR-MIXED', role: 'SYSTEM_ADMIN', email: null },
          { userId: 'USR-MIXED', role: 'AUDITOR', email: null },
        ],
        truncated: false,
      }));
      await new ResolutionWorker(repo.repository, directory, options, silent()).tick();
      expect(repo.dispatched).toHaveLength(0);
      expect(repo.suppressed).toEqual([{ id: notice.id, reason: 'NO_ELIGIBLE_RECIPIENT' }]);
    },
  );

  it.each([
    { rule: REWARD_GRANTED_RULE, title: 'پاداش تازه‌ای برای شما ثبت شد' },
    { rule: REWARD_LEVEL_CHANGED_RULE, title: 'سطح مشارکت شما تغییر کرد' },
  ])(
    'dispatches $rule.ruleKey only to the owner once even with extra users and roles',
    async ({ rule, title }) => {
      const payload = {
        organizationId: 'ORG-ONE',
        userId: 'USR-ONE',
        rewardId: 'RWD_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        from: null,
        to: 'private-level',
        totalPoints: 98765,
        changedAt: new Date().toISOString(),
      };
      const notice = intent({
        organizationId: payload.organizationId,
        ruleKey: rule.ruleKey,
        subjectId: rule.subjectId(payload),
        sourcePartitionKey: rule.sourceIdentity!(payload).streamKey,
        contextData: {},
      });
      const repo = fakeRepository([notice]);
      const owner = { userId: payload.userId, role: 'DRIVER', email: 'private@example.test' };
      const recipients = port(async () => ({
        recipients: [
          { ...owner, userId: 'USR-TWO', role: 'ORGANIZATION_ADMIN' },
          owner,
          { ...owner, role: 'OPERATOR' },
        ],
        truncated: false,
      }));
      await new ResolutionWorker(repo.repository, recipients, options, silent()).tick();
      expect(recipients.queries[0]).toMatchObject({
        organizationId: payload.organizationId,
        fresh: true,
        matchesUser: expect.any(Function),
      });
      expect(repo.dispatched).toMatchObject([
        {
          recipients: [{ ...owner, email: null }],
          rendered: {
            actionPath: '/rewards',
            title,
            body: 'برای بررسی جزئیات، به بخش پاداش‌ها بروید.',
          },
          rule: { requiresScopedOptIn: true },
          emailTemplate: null,
        },
      ]);

      const revoked = fakeRepository([notice]);
      const others = port(async () => ({
        recipients: [{ ...owner, userId: 'USR-TWO' }],
        truncated: false,
      }));
      await new ResolutionWorker(revoked.repository, others, options, silent()).tick();
      expect(revoked.dispatched).toHaveLength(0);
      expect(revoked.suppressed).toEqual([{ id: notice.id, reason: 'NO_ELIGIBLE_RECIPIENT' }]);
    },
  );

  it('dispatches one in-app delivery per resolved recipient, inside the intent tenant context', async () => {
    const repo = fakeRepository([intent()]);
    const recipients = port(async () => ({
      recipients: [
        { userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' },
        { userId: 'USR_2', role: 'ORGANIZATION_ADMIN', email: 'usr2@example.test' },
      ],
      truncated: false,
    }));
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());
    const before = await counter('rasta_notification_deliveries_total', {
      channel: 'IN_APP',
      status: 'SENT',
    });

    await expect(worker.tick()).resolves.toBe(1);

    expect(recipients.queries[0]).toMatchObject({
      organizationId: 'ORG_A',
      roles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN'],
      limit: 500,
      correlationId: 'COR_1',
    });
    expect(repo.dispatched).toHaveLength(1);
    const dispatched = repo.dispatched[0]!;
    expect(dispatched.recipients).toEqual([
      { userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' },
      { userId: 'USR_2', role: 'ORGANIZATION_ADMIN', email: 'usr2@example.test' },
    ]);
    expect('title' in dispatched.rendered && dispatched.rendered.body).toContain('AST_1');
    expect(dispatched.rendered).toMatchObject({ body: expect.stringContaining('1405/07/25') });
    expect(dispatched.templateVersion).toBe(7);
    expect(dispatched.emailTemplate).toEqual({ key: 'insurance.expiring.email', version: 2 });
    expect(dispatched.inAppTtlDays).toBe(60);
    // Every repository write ran with the intent's organization as the tenant.
    expect(repo.contextsSeen).toEqual(['ORG_A']);
    expect(
      await counter('rasta_notification_deliveries_total', { channel: 'IN_APP', status: 'SENT' }),
    ).toBe(before + 2);
  });

  it.each([
    ['INSURANCE_CLAIM_OPENED', 'insurance.claim-opened'],
    ['INSURANCE_CLAIM_DOCUMENT_ATTACHED', 'insurance.claim-document-attached'],
    ['INSURANCE_CLAIM_REVIEW_STARTED', 'insurance.claim-review-started'],
    ['INSURANCE_CLAIM_DECIDED', 'insurance.claim-decided'],
    ['INSURANCE_CLAIM_SETTLEMENT_RECORDED', 'insurance.claim-settlement-recorded'],
  ])(
    'dispatches %s only for current tenant reviewers without retaining addresses',
    async (sourceEventName, ruleKey) => {
      const repo = fakeRepository([
        intent({
          sourceEventName,
          ruleKey,
          templateKey: ruleKey + '.in-app',
          subjectType: 'InsuranceClaim',
          contextData: {
            assetId: 'AST-SEED-1',
            ...(sourceEventName === 'INSURANCE_CLAIM_DECIDED' ? { decision: 'REJECTED' } : {}),
          },
        }),
      ]);
      const recipients = port(async () => ({
        recipients: [
          { userId: 'USR_A', role: 'UNION_ADMIN', email: 'local@example.test' },
          { userId: 'USR_B', role: 'DRIVER', email: null },
        ],
        truncated: false,
      }));
      const worker = new ResolutionWorker(repo.repository, recipients, options, silent());
      await expect(worker.tick()).resolves.toBe(1);
      expect(recipients.queries).toMatchObject([
        {
          organizationId: 'ORG_A',
          fresh: true,
          roles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN'],
        },
      ]);
      expect(repo.dispatched).toMatchObject([
        {
          recipients: [{ userId: 'USR_A', role: 'UNION_ADMIN', email: null }],
          emailTemplate: null,
          rule: { requiresScopedOptIn: true },
          rendered: { actionPath: '/assets/AST-SEED-1#insurance-claims' },
        },
      ]);
    },
  );

  it('resolves expired policies only for the owning tenant and dispatches without email', async () => {
    const repo = fakeRepository([
      intent({
        sourceEventName: 'INSURANCE_EXPIRED',
        ruleKey: 'insurance.expired',
        templateKey: 'insurance.expired.in-app',
        contextData: { assetId: 'AST-SEED-1', coverage: 'LIABILITY', validTo: '2026-10-17' },
      }),
    ]);
    const local = { userId: 'USR_A', role: 'FLEET_MANAGER', email: 'local@example.test' };
    const foreign = { userId: 'USR_B', role: 'FLEET_MANAGER', email: 'foreign@example.test' };
    const recipients = port(async ({ organizationId }) => ({
      recipients: [organizationId === 'ORG_A' ? local : foreign],
      truncated: false,
    }));
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());
    await expect(worker.tick()).resolves.toBe(1);
    expect(recipients.queries).toEqual([
      expect.objectContaining({
        organizationId: 'ORG_A',
        roles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN'],
      }),
    ]);
    expect(repo.contextsSeen).toEqual(['ORG_A']);
    expect(repo.dispatched).toEqual([
      expect.objectContaining({
        recipients: [local],
        emailTemplate: null,
        rendered: expect.objectContaining({ title: 'پوشش بیمهٔ مسئولیت منقضی شد' }),
      }),
    ]);
  });

  it('defers with backoff when identity is unavailable, and never dispatches', async () => {
    const repo = fakeRepository([intent({ resolutionAttempts: 2 })]);
    const recipients = port(async () => {
      throw new RecipientResolutionError('UNREACHABLE', 'down');
    });
    const logger = silent();
    const worker = new ResolutionWorker(repo.repository, recipients, options, logger);
    const before = await counter('rasta_notification_recipient_resolution_failures_total', {
      reason: 'UNREACHABLE',
    });
    const started = Date.now();

    await worker.tick();

    expect(repo.dispatched).toHaveLength(0);
    expect(repo.suppressed).toHaveLength(0);
    expect(repo.deferred).toHaveLength(1);
    expect(repo.deferred[0]!.errorClass).toBe('UNREACHABLE');
    // Third attempt → the 30 s rung, jittered to [15, 30].
    const delay = repo.deferred[0]!.nextResolutionAt.getTime() - started;
    expect(delay).toBeGreaterThanOrEqual(15_000 - 50);
    expect(delay).toBeLessThanOrEqual(30_000 + 50);
    expect(
      await counter('rasta_notification_recipient_resolution_failures_total', {
        reason: 'UNREACHABLE',
      }),
    ).toBe(before + 1);
    expect(logger.lines.join('\n')).toContain('retry at');
  });

  it('classifies an unexpected port error as UNREACHABLE rather than crashing the tick', async () => {
    const repo = fakeRepository([intent()]);
    const recipients = port(async () => {
      throw new TypeError('boom');
    });
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());

    await worker.tick();
    expect(repo.deferred[0]!.errorClass).toBe('UNREACHABLE');
  });

  it('suppresses an intent nobody is entitled to, and records why', async () => {
    const repo = fakeRepository([intent()]);
    const recipients = port(async () => ({ recipients: [], truncated: false }));
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());
    const before = await counter('rasta_notification_suppressed_total', {
      reason: 'NO_ELIGIBLE_RECIPIENT',
    });

    await worker.tick();

    expect(repo.suppressed).toEqual([{ id: 'NTI_1', reason: 'NO_ELIGIBLE_RECIPIENT' }]);
    expect(repo.dispatched).toHaveLength(0);
    expect(
      await counter('rasta_notification_suppressed_total', { reason: 'NO_ELIGIBLE_RECIPIENT' }),
    ).toBe(before + 1);
  });

  it('suppresses an intent whose rule no longer exists', async () => {
    const repo = fakeRepository([intent({ ruleKey: 'removed.rule' })]);
    const recipients = port(async () => {
      throw new Error('must not be called');
    });
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());

    await worker.tick();
    expect(repo.suppressed).toEqual([{ id: 'NTI_1', reason: 'RULE_UNKNOWN' }]);
    expect(recipients.queries).toHaveLength(0);
  });

  it('records a render failure on every delivery instead of dead-lettering anything', async () => {
    const repo = fakeRepository([intent({ contextData: { assetId: 'AST_1' } })]);
    const recipients = port(async () => ({
      recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' }],
      truncated: false,
    }));
    const logger = silent();
    const worker = new ResolutionWorker(repo.repository, recipients, options, logger);
    const before = await counter('rasta_notification_deliveries_total', {
      channel: 'IN_APP',
      status: 'FAILED',
    });

    await expect(worker.tick()).resolves.toBe(1);

    expect(repo.dispatched).toHaveLength(1);
    expect(repo.dispatched[0]!.rendered).toEqual({ errorClass: 'RENDER_FAILED' });
    expect(
      await counter('rasta_notification_deliveries_total', { channel: 'IN_APP', status: 'FAILED' }),
    ).toBe(before + 1);
    expect(logger.lines.join('\n')).toContain('cannot render');
    expect(logger.lines.join('\n')).toContain('insurerName');
  });

  it('counts and warns when the recipient list was truncated, and still dispatches', async () => {
    const repo = fakeRepository([intent()]);
    const recipients = port(async () => ({
      recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' }],
      truncated: true,
    }));
    const logger = silent();
    const worker = new ResolutionWorker(repo.repository, recipients, options, logger);
    const before = await counter('rasta_notification_recipient_truncated_total', {
      rule_key: 'insurance.expiring',
    });

    await worker.tick();

    expect(
      await counter('rasta_notification_recipient_truncated_total', {
        rule_key: 'insurance.expiring',
      }),
    ).toBe(before + 1);
    expect(repo.dispatched).toHaveLength(1);
    expect(logger.lines.join('\n')).toContain('truncated');
  });

  it("treats a lost lease as somebody else's work, not an error", async () => {
    const repo = fakeRepository([intent()]);
    repo.dispatchError = new LeaseLostError('NTI_1');
    const recipients = port(async () => ({
      recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' }],
      truncated: false,
    }));
    const logger = silent();
    const worker = new ResolutionWorker(repo.repository, recipients, options, logger);
    const before = await counter('rasta_notification_recipient_resolution_failures_total', {
      reason: 'LEASE_LOST',
    });

    await expect(worker.tick()).resolves.toBe(1);
    expect(
      await counter('rasta_notification_recipient_resolution_failures_total', {
        reason: 'LEASE_LOST',
      }),
    ).toBe(before + 1);
    expect(logger.lines.join('\n')).toContain('taken over');
  });

  it('lets any other dispatch failure propagate from the tick', async () => {
    const repo = fakeRepository([intent()]);
    repo.dispatchError = new Error('disk full');
    const recipients = port(async () => ({
      recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: 'usr1@example.test' }],
      truncated: false,
    }));
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());

    await expect(worker.tick()).rejects.toThrow('disk full');
  });

  it('processes each claimed intent in its own tenant context', async () => {
    const repo = fakeRepository([
      intent({ id: 'NTI_A', organizationId: 'ORG_A' }),
      intent({ id: 'NTI_B', organizationId: 'ORG_B' }),
    ]);
    const recipients = port(async (query) => ({
      recipients: [{ userId: `USR_${query.organizationId}`, role: 'FLEET_MANAGER', email: null }],
      truncated: false,
    }));
    const worker = new ResolutionWorker(repo.repository, recipients, options, silent());

    await worker.tick();
    expect(repo.contextsSeen).toEqual(['ORG_A', 'ORG_B']);
    expect(repo.dispatched.map((d) => d.recipients[0]!.userId)).toEqual(['USR_ORG_A', 'USR_ORG_B']);
  });

  it('starts and stops its timers, reporting the state honestly', async () => {
    const repo = fakeRepository([]);
    const worker = new ResolutionWorker(
      repo.repository,
      port(async () => ({ recipients: [], truncated: false })),
      options,
      silent(),
    );

    expect(worker.isRunning()).toBe(false);
    worker.start();
    expect(worker.isRunning()).toBe(true);
    worker.start(); // idempotent
    await worker.stop();
    expect(worker.isRunning()).toBe(false);
    await worker.onApplicationShutdown();
  });

  it('logs and survives a failing tick when driven by the timer', async () => {
    jest.useFakeTimers();
    try {
      const repo = fakeRepository([]);
      (repo.repository.claimPending as jest.Mock).mockRejectedValueOnce(new Error('db away'));
      const logger = silent();
      const worker = new ResolutionWorker(
        repo.repository,
        port(async () => ({ recipients: [], truncated: false })),
        { ...options, pollIntervalMs: 100 },
        logger,
      );
      worker.start();
      await jest.advanceTimersByTimeAsync(250);
      await worker.stop();
      expect(logger.lines.join('\n')).toContain('Resolution tick failed');
      expect(worker.isRunning()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs its next tick after identity stalls a response body (#502 r1 F1)', async () => {
    // The real adapter, the real deadline: identity sends headers and then
    // never ends the first body. Without a deadline on the body that batch
    // never finishes, and `tickGuarded` skips every tick after it.
    let calls = 0;
    const adapter = new IdentityHttpRecipientAdapter(
      { baseUrl: 'http://identity.test', timeoutMs: 30 },
      new InternalTokenService(randomBytes(32).toString('hex'), 'rasta-internal', 300),
      (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"items":['));
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [{ id: 'USR_1', status: 'ACTIVE', roles: ['FLEET_MANAGER'] }],
            hasMore: false,
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    );
    const repo = fakeRepository([intent()]);
    (repo.repository.claimPending as jest.Mock)
      .mockResolvedValueOnce([intent()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([intent()])
      .mockResolvedValue([]);
    const worker = new ResolutionWorker(
      repo.repository,
      adapter,
      { ...options, pollIntervalMs: 10 },
      silent(),
    );
    worker.start();
    try {
      await new Promise<void>((resolve, reject) => {
        const giveUp = setTimeout(() => reject(new Error('the next tick never ran')), 5_000);
        const poll = setInterval(() => {
          if (repo.dispatched.length > 0) {
            clearTimeout(giveUp);
            clearInterval(poll);
            resolve();
          }
        }, 10);
      });
    } finally {
      // Bounded: a batch that never ends must fail this test, not hang it.
      await worker.stop({ deadlineAt: Date.now() + 200 });
    }

    // The stalled batch ended as a timeout and was deferred; a later tick dispatched.
    expect(repo.deferred.map((row) => row.errorClass)).toContain('TIMEOUT');
    expect(repo.dispatched).toHaveLength(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  describe('stopping on shutdown (OutboxShutdown)', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('stops polling at once and abandons a batch that outlives the deadline, with a warning', async () => {
      jest.useFakeTimers();
      const repo = fakeRepository([]);
      (repo.repository.claimPending as jest.Mock).mockImplementation(
        () => new Promise(() => undefined),
      );
      const logger = silent();
      const worker = new ResolutionWorker(
        repo.repository,
        port(async () => ({ recipients: [], truncated: false })),
        { ...options, pollIntervalMs: 100 },
        logger,
      );
      worker.start();
      await jest.advanceTimersByTimeAsync(100);
      expect(repo.repository.claimPending).toHaveBeenCalledTimes(1);

      let returned = false;
      const stopping = worker.stop({ deadlineAt: Date.now() + 5_000 }).then(() => {
        returned = true;
      });
      await jest.advanceTimersByTimeAsync(4_999);
      expect(returned).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await stopping;

      expect(logger.lines.join('\n')).toContain('abandoned');
      // The later hook joins the stop rather than waiting again, unbounded.
      await expect(worker.onApplicationShutdown()).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(repo.repository.claimPending).toHaveBeenCalledTimes(1);
    });

    it('waits for a batch that ends in time, and every caller joins the one stop', async () => {
      jest.useFakeTimers();
      const repo = fakeRepository([]);
      let finish!: (rows: NotificationIntent[]) => void;
      (repo.repository.claimPending as jest.Mock).mockImplementation(
        () => new Promise<NotificationIntent[]>((resolve) => (finish = resolve)),
      );
      const logger = silent();
      const worker = new ResolutionWorker(
        repo.repository,
        port(async () => ({ recipients: [], truncated: false })),
        { ...options, pollIntervalMs: 100 },
        logger,
      );
      worker.start();
      await jest.advanceTimersByTimeAsync(100);

      const first = worker.stop({ deadlineAt: Date.now() + 5_000 });
      expect(worker.stop()).toBe(first);
      await jest.advanceTimersByTimeAsync(1_000);
      finish([]);
      await first;

      expect(logger.lines.join('\n')).not.toContain('abandoned');
    });
  });
});

// FU-320/FU-321: deferred I/O and the monotonic clock exercise the actual worker.
describe('claim admission and abandonment', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([0, 1, options.leaseSeconds * 1000])(
    'checks remaining lease after claim acknowledgement (+%s)',
    async (extra) => {
      const repo = fakeRepository([intent()]);
      const recipients = port(async () => ({
        recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: null }],
        truncated: false,
      }));
      const current = new ResolutionWorker(repo.repository, recipients, options, silent());
      let finish!: (rows: unknown[]) => void;
      (repo.repository.claimPending as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue([]);
      const running = current.tick();
      await jest.advanceTimersByTimeAsync(
        options.leaseSeconds * 1000 - options.processingBudgetMs + extra,
      );
      finish([intent()]);
      expect(await running).toBe(extra === 0 ? 1 : 0);
      expect(repo.dispatched).toHaveLength(extra === 0 ? 1 : 0);
      expect(repo.repository.claimPending).toHaveBeenCalledWith(
        options.owner,
        1,
        options.leaseSeconds,
      );
    },
  );

  it.each(['grace', 'late success', 'late rejection'])(
    '%s: submitted work never records a late outcome',
    async (scenario) => {
      const repo = fakeRepository([intent()]);
      const recipients = port(async () => ({
        recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: null }],
        truncated: false,
      }));
      const current = new ResolutionWorker(repo.repository, recipients, options, silent());
      let finish!: (value: Awaited<ReturnType<RecipientPort['resolve']>>) => void;
      let reject!: (error: Error) => void;
      jest.spyOn(recipients, 'resolve').mockImplementationOnce(
        () =>
          new Promise((resolve, refuse) => {
            finish = resolve;
            reject = refuse;
          }),
      );
      (repo.repository.claimPending as jest.Mock)
        .mockResolvedValueOnce([intent()])
        .mockResolvedValue([]);
      const running = current.tick().then(
        () => 'completed',
        () => 'refused',
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(recipients.resolve).toHaveBeenCalledTimes(1);
      const stopping = current.stop({ deadlineAt: Date.now() + 1000 });
      await jest.advanceTimersByTimeAsync(scenario === 'grace' ? 999 : 1000);
      if (scenario !== 'grace') await stopping;
      if (scenario === 'late rejection') reject(new Error('late response'));
      else
        finish({
          recipients: [{ userId: 'USR_1', role: 'FLEET_MANAGER', email: null }],
          truncated: false,
        });
      expect(await running).toBe(scenario === 'grace' ? 'completed' : 'refused');
      await stopping;
      expect(repo.dispatched).toHaveLength(scenario === 'grace' ? 1 : 0);
      expect(repo.deferred).toHaveLength(0);
      expect(repo.suppressed).toHaveLength(0);
      expect(await current.tick()).toBe(0);
      current.start();
      expect(current.isRunning()).toBe(false);
      expect(repo.repository.claimPending).toHaveBeenCalledTimes(1);
    },
  );
});
