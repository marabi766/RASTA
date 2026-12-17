import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { rfqIssuedPayloadSchema } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { DemandRepository } from '../demand/demand.repository';
import type { DemandAggregation, IdempotencyKey, Rfq } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { QuotationService } from '../quotation/quotation.service';
import { criteriaDigest, type RfqView } from './dto';
import { EnvKekProvider } from './key-provider';
import { RfqRepository, type NewRfq, type RfqRecord } from './rfq.repository';
import { RfqService } from './rfq.service';
import type { StandingOfOrganization } from './supplier-standing.client';

const at = '2026-10-22T08:00:00.000Z';
const later = '2026-10-22T08:00:00.001Z';
const closing = '2026-10-23T08:00:00.000Z';
const supplier = 'ORG-SUPPLIER';
const buyer = 'ORG-BUYER';
const otherSupplier = 'ORG-ZZZ';
const aggregationId = 'AGG_01J00000000000000000000001';
const productId = 'PRD_01J00000000000000000000002';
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
type ProofScope = Pick<IdempotencyKey, 'organizationId' | 'endpoint' | 'key'>;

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
  let storedProof: IdempotencyKey | null = null;
  const createProof = jest.fn(async ({ data }: { data: IdempotencyKey }) => {
    storedProof = structuredClone(data);
  });
  const findProof = jest.fn(({ where }: { where: ProofScope }) =>
    storedProof &&
    storedProof.organizationId === where.organizationId &&
    storedProof.endpoint === where.endpoint &&
    storedProof.key === where.key
      ? structuredClone(storedProof)
      : null,
  );
  const demandAggregation = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findFirst: jest.fn(),
  };
  const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) =>
    work({ idempotencyKey: { create: createProof, findFirst: findProof }, demandAggregation }),
  );
  const prisma = { client: {}, transaction };
  const fence = { hold: jest.fn(), complete: jest.fn() };
  const publisher = { enqueue: jest.fn() };
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  jest.spyOn(keys, 'wrap');
  const window = {
    id: aggregationId,
    organizationId: buyer,
    version: 1,
    status: 'READY',
    productId,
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
    invitedRecord: jest.fn().mockResolvedValue({ rfq, criteria: rows }),
    insertRfq: jest.fn(),
    findRfq: jest.fn(),
    buyerRecord: jest.fn(),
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
  const repository = new DemandRepository(prisma as unknown as PrismaService);
  const demands = {
    issueRfq: jest.fn(repository.issueRfq.bind(repository)),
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
              invitedSupplierOrganizationIds: [otherSupplier, supplier],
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
    issue,
    transaction,
    createProof,
    keys,
    wait,
    assertNoWrites,
    rfqs,
    demands,
    demandAggregation,
    publisher,
    fence,
  };
}

it.each([
  ['tenant', { organizationId: otherSupplier }, 'NOT_FOUND'],
  ['aggregation', { id: 'AGG_OTHER' }, 'NOT_FOUND'],
  ['product', { productId: 'PRD_OTHER' }, 'INTERNAL_ERROR'],
  ['quantity', { totalQuantity: 88n }, 'INTERNAL_ERROR'],
  ['frozen demands', { demandIdsSha256: 'b'.repeat(64) }, 'INTERNAL_ERROR'],
  ['unfinished digest', { demandIdsSha256: null }, 'CONFLICT'],
  ['stale foreign window', { organizationId: otherSupplier, version: 2 }, 'NOT_FOUND'],
  ['concurrent cancellation', { status: 'CANCELLED', version: 2 }, 'OPTIMISTIC_LOCK_FAILED'],
] as const)(
  'rejects a substituted %s at the issue lock before any writes',
  async (_, lockedChanges, code) => {
    const f = fixture('issue', {}, { lockWaitMs: 0, lockedChanges });
    await expect(f.run()).rejects.toMatchObject({ code });
    expect(f.fence.hold).toHaveBeenCalledTimes(1);
    expect(f.demands.lockWindow).toHaveBeenCalledWith(expect.anything(), buyer, aggregationId);
    f.assertNoWrites();
  },
);

function issueFixture(header: Partial<Rfq> = {}, record: Partial<Rfq> = {}, invitees?: string[]) {
  const f = fixture('issue', {}, { lockWaitMs: 0 });
  let inserted: NewRfq;
  f.rfqs.insertRfq.mockImplementation((_tx: unknown, input: NewRfq) => {
    inserted = input;
  });
  const issuedAggregation = () => ({
    organizationId: buyer,
    id: aggregationId,
    status: 'RFQ_ISSUED',
    version: 2,
    rfqId: inserted.id,
  });
  f.demandAggregation.findFirst.mockImplementation(issuedAggregation);
  f.rfqs.findRfq.mockImplementation(() => {
    const { key, criteria, invitedSupplierOrganizationIds, ...fields } = inserted;
    return {
      ...fields,
      status: 'PUBLISHED',
      version: 1,
      closedAt: null,
      closedBy: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReasonCode: null,
      cancelReason: null,
      criteriaCount: criteria.length,
      invitationCount: invitedSupplierOrganizationIds.length,
      keyId: key.keyId,
      publicKeyPem: key.publicKeyPem,
      kekId: key.kekId,
      wrapNonce: new Uint8Array(key.nonce),
      wrappedPrivateKey: new Uint8Array(key.ciphertext),
      wrapTag: new Uint8Array(key.tag),
      ...header,
    };
  });
  f.rfqs.buyerRecord.mockImplementation((row: Rfq) => {
    const rfq = { ...row, ...record };
    const scope = { organizationId: rfq.organizationId, rfqId: rfq.id };
    return {
      rfq,
      criteria: inserted.criteria.map((c, i) => ({ ...scope, ...c, position: i + 1 })),
      invitations: [...(invitees ?? inserted.invitedSupplierOrganizationIds)]
        .reverse()
        .map((supplierOrganizationId) => ({ ...scope, supplierOrganizationId })),
    };
  });
  f.fence.complete.mockImplementation((_tx: unknown, view: unknown) => view);
  return { ...f, issuedAggregation };
}

it('preserves the optimistic conflict when the aggregation update loses the race', async () => {
  const f = issueFixture();
  f.demandAggregation.updateMany.mockResolvedValueOnce({ count: 0 });
  await expect(f.run()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
  expect(f.demandAggregation.findFirst).not.toHaveBeenCalled();
  expect(f.publisher.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it.each([
  ['missing row', null],
  ['foreign buyer', { organizationId: 'ORG-FOREIGN' }],
  ['substituted aggregation', { id: 'AGG_OTHER' }],
  ['unmoved status', { status: 'READY' }],
  ['stale version', { version: 1 }],
  ['skipped version', { version: 3 }],
  ['missing link', { rfqId: null }],
  ['substituted link', { rfqId: 'RFQ_OTHER' }],
] as const)('aborts RFQ issuance on aggregation readback with %s', async (_, change) => {
  const f = issueFixture();
  f.demandAggregation.findFirst.mockImplementationOnce(() =>
    change === null ? null : { ...f.issuedAggregation(), ...change },
  );
  await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.demandAggregation.updateMany).toHaveBeenCalledTimes(1);
  expect(f.demandAggregation.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { organizationId: buyer, id: aggregationId } }),
  );
  expect(f.rfqs.findRfq).not.toHaveBeenCalled();
  expect(f.publisher.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it('cannot publish or complete a claim when the inserted RFQ is missing', async () => {
  const f = issueFixture();
  f.rfqs.findRfq.mockResolvedValueOnce(null);
  await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.rfqs.buyerRecord).not.toHaveBeenCalled();
  expect(f.publisher.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it.each(['issuedAt', 'quotationClosingAt'] as const)(
  'rejects an in-place mutation of %s during RFQ insertion',
  async (field) => {
    const f = issueFixture();
    const insert = f.rfqs.insertRfq.getMockImplementation()!;
    f.rfqs.insertRfq.mockImplementationOnce((tx: unknown, input: NewRfq) => {
      input[field].setTime(Date.parse(later));
      return insert(tx, input);
    });

    await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.rfqs.buyerRecord).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  },
);

it.each(['nonce', 'ciphertext', 'tag'] as const)(
  'rejects an in-place mutation of the wrapped key %s during RFQ insertion',
  async (field) => {
    const f = issueFixture();
    const insert = f.rfqs.insertRfq.getMockImplementation()!;
    f.rfqs.insertRfq.mockImplementationOnce((tx: unknown, input: NewRfq) => {
      const bytes = input.key[field];
      bytes[0] = bytes[0]! ^ 1;
      return insert(tx, input);
    });

    await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.rfqs.buyerRecord).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  },
);

it.each([
  ['generated ID', { id: 'RFQ_OTHER' }],
  ['buyer', { organizationId: 'ORG-FOREIGN' }],
  ['foreign receipt', { organizationId: 'ORG-FOREIGN', cancelReason: 'private-marker' }],
  ['aggregation', { aggregationId: 'AGG_OTHER' }],
  ['issuer', { issuedBy: 'USR_OTHER' }],
  ['correlation', { issuedCorrelationId: 'other' }],
  ['issue time', { issuedAt: new Date(later) }],
  ['state', { status: 'CANCELLED' }],
  ['version', { version: 2 }],
  ['close', { closedAt: new Date(later) }],
  ['cancellation', { cancelledBy: 'USR_OTHER' }],
  ['private reason', { cancelReason: 'private-marker' }],
  ['product', { productId: 'PRD_OTHER' }],
  ['quantity', { totalQuantity: 10 }],
  ['nature', { procurementNature: 'RFP' }],
  ['deadline', { quotationClosingAt: new Date(later) }],
  ['criteria digest', { criteriaDigest: 'b'.repeat(64) }],
  ['key ID', { keyId: 'KEY_OTHER' }],
  ['wrapped key', { wrappedPrivateKey: new Uint8Array(1) }],
] as const)(
  'rejects a changed %s before reading buyer details or publishing',
  async (_, header) => {
    const f = issueFixture(header);
    await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.rfqs.buyerRecord).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  },
);

it.each([
  [
    'crossed buyer record',
    { organizationId: 'ORG-FOREIGN', cancelReason: 'private-marker' },
    undefined,
  ],
  ['replaced invitee', {}, [supplier, 'ORG-FOREIGN']],
  ['duplicate invitee', {}, [supplier, supplier]],
] as const)('rejects a %s before publishing or completing the claim', async (_, record, ids) => {
  const f = issueFixture({}, record, ids && [...ids]);
  await expect(f.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.publisher.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it('accepts the same invitees in storage order and binds the receipt to the issued event', async () => {
  const f = issueFixture();
  const receipt = await f.run();
  const [tx, input] = f.rfqs.insertRfq.mock.calls[0]!;
  expect(tx.demandAggregation).toBe(f.demandAggregation);
  expect(f.demandAggregation.updateMany).toHaveBeenCalledWith({
    where: { organizationId: buyer, id: aggregationId, status: 'READY', version: 1 },
    data: { status: 'RFQ_ISSUED', version: 2, rfqId: input.id, updatedAt: input.issuedAt },
  });
  expect(f.demandAggregation.findFirst).toHaveBeenCalledTimes(1);
  expect(f.demandAggregation.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
    f.demandAggregation.findFirst.mock.invocationCallOrder[0]!,
  );
  const event = rfqIssuedPayloadSchema.parse(f.publisher.enqueue.mock.calls[0]![1].payload);
  expect(event).toMatchObject({ issuedAt: at, quotationClosingAt: closing });
  expect(receipt).toMatchObject({
    id: input.id,
    organizationId: buyer,
    totalQuantity: 9,
    criteriaDigest: event.criteriaDigest,
    quotationClosingAt: event.quotationClosingAt,
    cancelReason: null,
    invitedSupplierOrganizationIds: [supplier, otherSupplier],
  });
  expect(f.publisher.enqueue).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      eventName: 'RFQ_ISSUED',
      aggregateId: input.id,
      organizationId: buyer,
      payload: expect.objectContaining({
        rfqId: input.id,
        invitedSupplierOrganizationIds: [otherSupplier, supplier],
      }),
    }),
  );
  expect(f.fence.complete).toHaveBeenCalledWith(tx, receipt);
});

it('allows just the two invited supplier tenants to read the issued group without the invitation list', async () => {
  const f = issueFixture();
  await f.run();
  const record = f.rfqs.buyerRecord.mock.results[0]!.value as RfqRecord;
  const id = record.rfq.id;
  // Use the invitations written at issuance to back the supplier-side repository read.
  const findHeader = jest.fn().mockResolvedValue(record.rfq);
  const repository = new RfqRepository({
    client: {
      rfqInvitation: {
        findFirst: ({ where }: { where: { rfqId: string; supplierOrganizationId: string } }) =>
          record.invitations?.find(
            (row) =>
              row.rfqId === where.rfqId &&
              row.supplierOrganizationId === where.supplierOrganizationId,
          ) ?? null,
      },
      rfq: { findFirst: findHeader },
      rfqCriterion: { findMany: jest.fn().mockResolvedValue(record.criteria) },
    },
  } as unknown as PrismaService);
  f.rfqs.findRfq.mockResolvedValue(null);
  f.rfqs.invitedRecord.mockImplementation(repository.invitedRecord.bind(repository));
  const read = (organizationId: string): Promise<RfqView> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: 'USR_2',
        issuer: 'issuer',
        subject: 'sub',
        platformUserId: true,
        roles: ['SUPPLIER'],
        organizationId,
        organizationIds: [organizationId],
      } as RequestContext,
      () => f.issue.getRfq(id),
    );
  await expect(read('ORG-FOREIGN')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(findHeader).not.toHaveBeenCalled();
  for (const organizationId of [supplier, otherSupplier]) {
    const view = await read(organizationId);
    expect(view).toMatchObject({ id, organizationId: buyer, aggregationId, totalQuantity: 9 });
    expect(view).not.toHaveProperty('invitedSupplierOrganizationIds');
    expect(view).not.toHaveProperty('cancelReason');
    expect(view).not.toHaveProperty('wrappedPrivateKey');
  }
  expect(findHeader).toHaveBeenCalledTimes(2);
  expect(findHeader).toHaveBeenCalledWith({ where: { organizationId: buyer, id } });
});

it('cannot complete issuance without inserting issuer evidence in the same transaction', async () => {
  const f = fixture('issue', {}, { lockWaitMs: 0 });
  const failure = new Error('proof insert failed');
  f.createProof.mockRejectedValueOnce(failure);
  await expect(f.run()).rejects.toBe(failure);
  expect(f.transaction).toHaveBeenCalledTimes(1);
  const [tx, issued] = f.rfqs.insertRfq.mock.calls[0]!;
  expect(issued).toMatchObject({
    organizationId: buyer,
    aggregationId,
    productId,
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
      aggregateId: aggregationId,
      organizationId: buyer,
      payload: {
        organizationId: buyer,
        actorId: 'USR_1',
        aggregationId,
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
          targetId: command === 'issue' ? aggregationId : 'RFQ_1',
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
