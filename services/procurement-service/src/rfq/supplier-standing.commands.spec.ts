import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { DemandAggregation } from '../generated/prisma';
import { QuotationService } from '../quotation/quotation.service';
import { criteriaDigest } from './dto';
import { EnvKekProvider } from './key-provider';
import { RfqService } from './rfq.service';
import type { StandingOfOrganization } from './supplier-standing.client';

const at = '2026-10-22T08:00:00.000Z';
const later = '2026-10-22T08:00:00.001Z';
const closing = '2026-10-23T08:00:00.000Z';
const supplier = 'ORG_SUPPLIER';
const buyer = 'ORG_BUYER';
const eligible: StandingOfOrganization = {
  organizationId: supplier,
  asOf: at,
  goodsSupplyApprovedAt: at,
  contractingApprovedAt: null,
  suspensions: [],
};
const open = { suspensionId: 'SUS_1', suspendedAt: at, reinstatedAt: null };
const first = {
  ...open,
  suspendedAt: '2026-10-22T07:00:00Z',
  reinstatedAt: '2026-10-22T07:30:00Z',
};
const second = { suspensionId: 'SUS_2', suspendedAt: '2026-10-22T07:15:00Z', reinstatedAt: at };
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  PROCUREMENT_RFQ_MAX_INVITEES: 2,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30_000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 0,
  PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 1000,
  PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 0,
} as ProcurementEnv;

type Command = 'issue' | 'submit' | 'revise';

function fixture(
  command: Command,
  changes: Partial<StandingOfOrganization> = {},
  {
    membershipAgeMs = 0,
    lockWaitMs = env.PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS + 1,
    issueDeadline = closing,
    lockedChanges = {} as Partial<DemandAggregation>,
    ownRevision = command === 'revise' ? 1 : null,
  } = {},
) {
  const issuing = command === 'issue';
  const organizationId = issuing ? buyer : supplier;
  const roles = issuing ? ['ORGANIZATION_ADMIN'] : ['SUPPLIER'];
  const access = new ProcurementAccess(env);
  const fetchStanding = jest.fn(async (id: string) =>
    id === supplier ? { ...eligible, ...changes } : { ...eligible, organizationId: id },
  );
  const standing = { fetchStanding };
  const createProof = jest.fn();
  const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) =>
    work({ idempotencyKey: { create: createProof } }),
  );
  const prisma = { client: {}, transaction };
  const fence = { hold: jest.fn(), complete: jest.fn() };
  const publisher = { enqueue: jest.fn() };
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  jest.spyOn(keys, 'wrap');
  const window = {
    id: 'AGG_1',
    organizationId: buyer,
    version: 1,
    status: 'READY',
    productId: 'PRD_1',
    totalQuantity: 9n,
    demandIdsSha256: 'a'.repeat(64),
  };
  const criteria = [
    {
      code: 'PRICE',
      label: 'Price',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE' as const,
      maxScore: 100,
    },
  ];
  const rfq = {
    id: 'RFQ_1',
    organizationId: buyer,
    criteriaCount: criteria.length,
    criteriaDigest: criteriaDigest(criteria),
    status: 'PUBLISHED',
    totalQuantity: 1,
    issuedAt: new Date(at),
    quotationClosingAt: new Date(closing),
  };
  const rows = criteria.map((criterion, index) => ({
    ...criterion,
    organizationId: buyer,
    rfqId: rfq.id,
    position: index + 1,
  }));
  const rfqs = {
    invitedRecord: jest.fn(async () => ({ rfq, criteria: rows })),
    insertRfq: jest.fn(),
  };
  const memberships = {
    read: async () => ({
      asOf: new Date(Date.parse(at) - membershipAgeMs).toISOString(),
      memberships: [{ organizationId: buyer, roles }],
    }),
  };
  let now = new Date(at);
  const clock = { now: async () => now };
  const wait = jest.fn(() => {
    now = new Date(Date.parse(at) + lockWaitMs);
  });
  const demands = {
    issueRfq: jest.fn(),
    findAggregation: async () => window,
    lockWindow: jest.fn(async () => {
      wait();
      return { ...window, ...lockedChanges };
    }),
  };
  const quotations = {
    lockCriteria: async () => rows,
    lockInvitedRfq: async () => rfq,
    lockOwnQuotation: async () => {
      wait();
      return ownRevision === null ? null : { id: 'QOT_1', revision: ownRevision };
    },
    insert: jest.fn(),
    reseal: jest.fn(),
    insertReceipt: jest.fn(),
  };
  const issue = new RfqService(
    ...([
      prisma,
      rfqs,
      demands,
      access,
      publisher,
      clock,
      {},
      standing,
      keys,
      env,
      memberships,
    ] as unknown as ConstructorParameters<typeof RfqService>),
  );
  const quote = new QuotationService(
    ...([
      prisma,
      quotations,
      rfqs,
      access,
      publisher,
      clock,
      standing,
      keys,
      env,
    ] as unknown as ConstructorParameters<typeof QuotationService>),
  );
  const run = (): Promise<unknown> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: 'USR_1',
        issuer: 'issuer',
        subject: 'sub',
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
      } as RequestContext,
      async () => {
        if (issuing)
          return issue.issue(
            window.id,
            {
              expectedVersion: 1,
              procurementNature: 'INQUIRY',
              quotationClosingAt: issueDeadline,
              criteria,
              invitedSupplierOrganizationIds: ['ORG_OTHER', supplier],
            },
            fence,
          );
        return quote.put(
          rfq.id,
          {
            ...(command === 'revise' ? { expectedRevision: 1 } : {}),
            content: { unitPriceMinor: '1', answers: [{ criterionCode: 'PRICE', answer: 'yes' }] },
          },
          fence,
        );
      },
    );
  const assertNoWrites = (): void => {
    expect(fetchStanding).toHaveBeenCalledWith(supplier);
    for (const write of [
      createProof,
      demands.issueRfq,
      rfqs.insertRfq,
      quotations.insert,
      quotations.reseal,
      quotations.insertReceipt,
      publisher.enqueue,
      fence.complete,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  };
  return {
    run,
    transaction,
    createProof,
    keys,
    wait,
    assertNoWrites,
    rfqs,
    demands,
    publisher,
    fence,
  };
}

it.each([
  ['tenant', { organizationId: 'ORG_OTHER' }, 'NOT_FOUND'],
  ['aggregation', { id: 'AGG_OTHER' }, 'NOT_FOUND'],
  ['product', { productId: 'PRD_OTHER' }, 'INTERNAL_ERROR'],
  ['quantity', { totalQuantity: 88n }, 'INTERNAL_ERROR'],
  ['frozen demands', { demandIdsSha256: 'b'.repeat(64) }, 'INTERNAL_ERROR'],
  ['unfinished digest', { demandIdsSha256: null }, 'CONFLICT'],
  ['stale foreign window', { organizationId: 'ORG_OTHER', version: 2 }, 'NOT_FOUND'],
  ['concurrent cancellation', { status: 'CANCELLED', version: 2 }, 'OPTIMISTIC_LOCK_FAILED'],
] as const)(
  'rejects a substituted %s at the issue lock before any writes',
  async (_, lockedChanges, code) => {
    const f = fixture('issue', {}, { lockWaitMs: 0, lockedChanges });
    await expect(f.run()).rejects.toMatchObject({ code });
    expect(f.fence.hold).toHaveBeenCalledTimes(1);
    expect(f.demands.lockWindow).toHaveBeenCalledWith(expect.anything(), buyer, 'AGG_1');
    f.assertNoWrites();
  },
);

it('cannot complete issuance without inserting issuer evidence in the same transaction', async () => {
  const f = fixture('issue', {}, { lockWaitMs: 0 });
  const failure = new Error('proof insert failed');
  f.createProof.mockRejectedValueOnce(failure);
  await expect(f.run()).rejects.toBe(failure);
  expect(f.transaction).toHaveBeenCalledTimes(1);
  const [tx, issued] = f.rfqs.insertRfq.mock.calls[0]!;
  expect(issued).toMatchObject({
    organizationId: buyer,
    aggregationId: 'AGG_1',
    productId: 'PRD_1',
    totalQuantity: 9,
  });
  expect(tx.idempotencyKey.create).toBe(f.createProof);
  expect(f.createProof.mock.calls[0]?.[0].data).toMatchObject({
    organizationId: buyer,
    key: issued.id,
    createdAt: issued.issuedAt,
    responseBody: {
      issuer: expect.stringMatching(/^[0-9a-f]{64}$/),
      subject: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  });
  expect(f.publisher.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it('audits issue membership expired at lock while supplier standing remains fresh', async () => {
  const f = fixture('issue', {}, { membershipAgeMs: 29_900, lockWaitMs: 101 });
  await expect(f.run()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
  expect(f.wait).toHaveBeenCalledTimes(1);
  expect(f.rfqs.insertRfq).not.toHaveBeenCalled();
  expect(f.demands.issueRfq).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
  expect(f.transaction).toHaveBeenCalledTimes(2);
  expect(f.publisher.enqueue).toHaveBeenCalledTimes(1);
  expect(f.publisher.enqueue).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      eventName: 'RFQ_ISSUE_DENIED',
      aggregateId: 'AGG_1',
      organizationId: buyer,
      payload: {
        organizationId: buyer,
        actorId: 'USR_1',
        aggregationId: 'AGG_1',
        refusalCode: 'UPSTREAM_UNAVAILABLE',
      },
    }),
  );
});

describe.each<Command>(['issue', 'submit', 'revise'])('%s standing gate', (command) => {
  let audit: jest.SpyInstance;
  beforeEach(() => {
    audit = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    audit.mockRestore();
  });

  function assertStandingWarning(): void {
    expect(audit.mock.calls).toStrictEqual([
      [
        {
          action: 'SUPPLIER_STANDING_UNCONFIRMED',
          command,
          targetId: command === 'issue' ? 'AGG_1' : 'RFQ_1',
          organizationId: command === 'issue' ? buyer : supplier,
          actorId: 'USR_1',
          correlationId: 'corr',
          refusalCode: 'UPSTREAM_UNAVAILABLE',
        },
      ],
    ]);
  }

  it.each<[string, StandingOfOrganization['suspensions']]>([
    ['overlapping closed suspensions', [second, first]],
    [
      'a reused suspension ID',
      [first, { ...open, suspendedAt: '2026-10-22T07:45:00Z', reinstatedAt: at }],
    ],
    ['an open suspension overlapping a closed one', [first, { ...second, reinstatedAt: null }]],
  ])('audits %s without disclosing standing or writing a receipt', async (_, suspensions) => {
    const f = fixture(command, { suspensions }, { lockWaitMs: 0 });
    await expect(f.run()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    assertStandingWarning();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.fence.hold).not.toHaveBeenCalled();
    expect(f.keys.wrap).not.toHaveBeenCalled();
    f.assertNoWrites();
  });

  it.each<[string, Partial<StandingOfOrganization>, number]>([
    ['future approval', { goodsSupplyApprovedAt: later }, 503],
    ['future reinstatement', { suspensions: [{ ...open, reinstatedAt: later }] }, 503],
    [
      'reversed suspension',
      { suspensions: [{ ...open, reinstatedAt: '2026-10-21T08:00:00Z' }] },
      503,
    ],
    ['future snapshot', { asOf: later }, 503],
    [
      'stale snapshot',
      { asOf: '2026-10-22T07:59:58Z', goodsSupplyApprovedAt: '2026-10-21T08:00:00Z' },
      503,
    ],
    ['active suspension', { suspensions: [open] }, 422],
    ['no goods approval', { goodsSupplyApprovedAt: null }, 422],
  ])('refuses %s before the write transaction', async (_, changes, status) => {
    const f = fixture(command, changes);
    await expect(f.run()).rejects.toMatchObject({
      status,
      code: status === 503 ? 'UPSTREAM_UNAVAILABLE' : 'BUSINESS_RULE_VIOLATION',
    });
    if (status === 503) assertStandingWarning();
    else expect(audit).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.keys.wrap).not.toHaveBeenCalled();
    f.assertNoWrites();
  });

  it('refuses standing that expired while waiting for the last lock', async () => {
    const f = fixture(command);
    await expect(f.run()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.wait).toHaveBeenCalledTimes(1);
    expect(f.fence.hold).toHaveBeenCalledTimes(1);
    f.assertNoWrites();
    assertStandingWarning();
  });

  it('passes the inclusive standing limit without warning at the last lock', async () => {
    // Reach the next guard without fabricating a successful write or receipt.
    const lockWaitMs = env.PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS;
    const f = fixture(
      command,
      {},
      {
        lockWaitMs,
        issueDeadline: new Date(Date.parse(at) + lockWaitMs).toISOString(),
        ownRevision: 2,
      },
    );
    const nextRefusal = {
      issue: { status: 422, details: [{ code: 'QUOTATION_CLOSING_NOT_IN_FUTURE' }] },
      submit: { status: 409, code: 'ALREADY_EXISTS' },
      revise: { status: 409, code: 'OPTIMISTIC_LOCK_FAILED' },
    };
    await expect(f.run()).rejects.toMatchObject(nextRefusal[command]);
    expect(f.wait).toHaveBeenCalledTimes(1);
    expect(audit).not.toHaveBeenCalled();
    f.assertNoWrites();
  });
});
