import { Test, type TestingModule } from '@nestjs/testing';
import {
  AUDIT_EVENT_RECORDED,
  AUDIT_TRAIL_TOPIC,
  auditTrailPayloadSchemaV1,
  parseEnvelope,
} from '@rasta/contracts';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { openRewardMemberApi } from '../../test/reward-member-api.fixture';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { WalletService } from '../wallet/wallet.service';
import { RewardService } from './reward.service';

const organizationId = 'ORG-TEST-BUYER';
const userId = 'USR-TEST-BUYER';
const principal = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-compensation',
});
const request = { organizationId, reversalId: `SRV_${'1'.repeat(26)}` };
const purchase = { orderId: `ORD_${'2'.repeat(26)}`, settlementId: `STL_${'3'.repeat(26)}` };
const target = { ...purchase, reversalId: request.reversalId, status: 'APPLIED' };
const grants = [7, 11].map((points, index) => ({
  id: `RWD_${String(index + 4).repeat(26)}`,
  ruleId: `RWR_${String(index + 6).repeat(26)}`,
  userId,
  points,
}));
const rules = grants.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points }));
const full = {
  status: 'REVERSED',
  cases: ['APPLIED', 'REJECTED'],
  fullyReversed: true,
  grants,
  evaluation: { userId, rules },
};
const partial = { ...full, status: 'PARTIALLY_REVERSED', fullyReversed: false };
const links = grants.map(({ id, points }) => ({
  id,
  reservedPoints: points,
  ruleCount: rules.length,
  compensationPoints: null,
}));
const levels = [
  { id: 'low', status: 'ACTIVE', name: 'برنزی', minPoints: 1, rank: 1 },
  { id: 'high', status: 'ACTIVE', name: 'نقره‌ای', minPoints: 20, rank: 2 },
];

describe('recovery of posted purchase points', () => {
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['parts', 'rewards'] },
    SERVICE_VERSION: '0.0.0',
    MARKETPLACE_SERVICE_URL: 'https://marketplace.invalid',
    ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
    ECONOMIC_PLATFORM_ORGANIZATION_ID: 'ORG-TEST-PLATFORM',
    INTERNAL_TOKEN_SECRET: 'x'.repeat(40),
  };
  const tx = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $queryRawUnsafe: jest.fn(),
    outboxStreamSequence: { findUnique: jest.fn() },
    outboxMessage: { create: jest.fn() },
    rewardLevel: { findMany: jest.fn(), findFirst: jest.fn() },
    rewardBalance: { update: jest.fn(), findUnique: jest.fn() },
    reward: { findMany: jest.fn() },
  };
  const transaction = jest.fn();
  const enqueue = jest.fn();
  const audit = jest.fn();
  let module: TestingModule;
  let rewards: RewardService;
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        RewardService,
        {
          provide: PrismaService,
          useValue: { transaction, client: { $transaction: transaction } },
        },
        { provide: LedgerService, useValue: { enqueue } },
        { provide: WalletService, useValue: {} },
        { provide: ENV, useValue: env },
      ],
    }).compile();
    rewards = module.get(RewardService);
  });
  afterAll(async () => module.close());
  beforeEach(() => {
    jest.resetAllMocks();
    env.ECONOMIC_PURCHASE_REWARD_MODE = 'POINTS';
    transaction.mockImplementation((run: (client: typeof tx) => Promise<unknown>) => run(tx));
    tx.rewardLevel.findMany.mockResolvedValue(levels);
    tx.$executeRaw.mockResolvedValue(grants.length);
    tx.$queryRawUnsafe.mockResolvedValue([{ allocated: 1n }]);
    tx.outboxStreamSequence.findUnique.mockResolvedValue(null);
    tx.outboxMessage.create.mockImplementation(({ data }: { data: { id: string } }) => ({
      id: data.id,
    }));
    audit.mockResolvedValue(1);
  });
  function evidence(snapshot: unknown = full, matches: unknown = links, totalPoints = 23): void {
    tx.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([purchase])
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([snapshot])
      .mockResolvedValueOnce(matches)
      .mockResolvedValueOnce([{ totalPoints, levelId: 'high' }]);
  }
  function reconcile(input: unknown = request): Promise<string> {
    return runWithContext(principal, () => rewards.reconcilePurchaseReversal(input, audit));
  }
  const client = tx as unknown as ExtendedPrismaClient;
  function inTransaction(input: unknown = request): Promise<string> {
    return runWithContext(principal, () =>
      rewards.reconcilePurchaseReversalInTransaction(client, input),
    );
  }
  function expectNoFinancialEffect(): void {
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.rewardBalance.update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  }
  function expectNoEffect(): void {
    expectNoFinancialEffect();
    expect(tx.outboxStreamSequence.findUnique).not.toHaveBeenCalled();
    expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(tx.outboxMessage.create).not.toHaveBeenCalled();
  }

  describe('reconcilePurchaseReversalInTransaction', () => {
    it('receipts the verified case once, rechecks replays and offsets exactly once on full coverage', async () => {
      const resourceType = 'PurchaseRewardPartialRefund';
      const partitionKey = `${organizationId}:${resourceType}:${request.reversalId}`;
      evidence(partial);
      await expect(inTransaction()).resolves.toBe('PARTIALLY_APPLIED');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
      expect(tx.outboxStreamSequence.findUnique).toHaveBeenCalledWith({
        where: { topic_partitionKey: { topic: AUDIT_TRAIL_TOPIC, partitionKey } },
        select: { nextSeq: true },
      });
      const { data } = tx.outboxMessage.create.mock.calls[0][0] as { data: { payload: unknown } };
      const envelope = parseEnvelope(data.payload, auditTrailPayloadSchemaV1);
      expect(envelope).toMatchObject({
        tenantId: organizationId,
        correlationId: principal.correlationId,
        eventName: AUDIT_EVENT_RECORDED,
        aggregateId: request.reversalId,
        streamSeq: 1,
        streamKey: partitionKey,
      });
      expect(envelope.payload).toEqual({
        organizationId,
        actor: { type: 'SERVICE', id: principal.callerService, roles: ['SYSTEM'] },
        action: 'reward.purchase.observe_partial_refund',
        resourceType,
        resourceId: request.reversalId,
        outcome: 'SUCCESS',
        occurrenceCount: 1,
      });

      tx.$queryRaw.mockReset();
      tx.outboxStreamSequence.findUnique.mockResolvedValue({ nextSeq: 2n });
      evidence(partial);
      await expect(inTransaction()).resolves.toBe('PARTIALLY_APPLIED');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
      expect(tx.outboxStreamSequence.findUnique).toHaveBeenCalledTimes(2);
      expect(tx.$queryRawUnsafe).toHaveBeenCalledTimes(1);
      expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
      expectNoFinancialEffect();

      tx.$queryRaw.mockReset();
      evidence();
      await expect(inTransaction()).resolves.toBe('COMPENSATED');
      evidence(
        full,
        links.map((link) => ({ ...link, compensationPoints: -link.reservedPoints })),
      );
      await expect(inTransaction()).resolves.toBe('ALREADY_COMPENSATED');
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.rewardBalance.update).toHaveBeenCalledTimes(1);
      expect(tx.outboxMessage.create).toHaveBeenCalledTimes(2);
      expect(tx.outboxStreamSequence.findUnique).toHaveBeenCalledTimes(2);
    });

    it.each(['lookup', 'invalid stream', 'wrong sequence', 'insert', 'foreign id'])(
      'requires rollback on partial audit failure at %s and accepts a verified retry',
      async (stage) => {
        evidence(partial);
        const failure = new Error('private upstream detail');
        if (stage === 'lookup') tx.outboxStreamSequence.findUnique.mockRejectedValueOnce(failure);
        if (stage === 'invalid stream')
          tx.outboxStreamSequence.findUnique.mockResolvedValueOnce({ nextSeq: 3n });
        if (stage === 'wrong sequence')
          tx.$queryRawUnsafe.mockResolvedValueOnce([{ allocated: 2n }]);
        if (stage === 'insert') tx.outboxMessage.create.mockRejectedValueOnce(failure);
        if (stage === 'foreign id')
          tx.outboxMessage.create.mockResolvedValueOnce({ id: 'foreign' });
        await expect(inTransaction()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
        expectNoFinancialEffect();
        tx.$queryRaw.mockReset();
        tx.outboxMessage.create.mockClear();
        evidence(partial);
        await expect(inTransaction()).resolves.toBe('PARTIALLY_APPLIED');
        expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
        expectNoFinancialEffect();
      },
    );

    it('records a points-only audit on the supplied transaction even without a level change', async () => {
      evidence(full, links, 50);
      await expect(inTransaction()).resolves.toBe('COMPENSATED');
      expect(transaction).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(tx.rewardBalance.update).toHaveBeenCalledWith({
        where: { organizationId_userId: { organizationId, userId } },
        data: { totalPoints: 32, levelId: 'high' },
      });
      const partitionKey = `${organizationId}:${purchase.orderId}`;
      expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
        expect.any(String),
        AUDIT_TRAIL_TOPIC,
        partitionKey,
      );
      expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
      const { data } = tx.outboxMessage.create.mock.calls[0][0] as { data: { payload: unknown } };
      expect(data).toMatchObject({
        organizationId,
        topic: AUDIT_TRAIL_TOPIC,
        partitionKey,
        streamSeq: 1,
      });
      const envelope = parseEnvelope(data.payload, auditTrailPayloadSchemaV1);
      const actor = { type: 'SERVICE', id: principal.callerService };
      expect(envelope).toMatchObject({
        tenantId: organizationId,
        correlationId: principal.correlationId,
        eventName: AUDIT_EVENT_RECORDED,
        aggregateId: request.reversalId,
        actor,
        producer: principal.callerService,
        streamSeq: 1,
        streamKey: partitionKey,
      });
      expect(envelope.payload).toEqual({
        organizationId,
        actor: { ...actor, roles: ['SYSTEM'] },
        action: 'reward.purchase.compensate',
        resourceType: 'PurchaseRewardCompensation',
        resourceId: request.reversalId,
        outcome: 'SUCCESS',
        occurrenceCount: 1,
        changes: [{ field: 'totalPoints', from: 50, to: 32 }],
      });
    });

    it('requires a transaction and rejects untrusted or ambiguous claims before reading', async () => {
      const root = { ...tx, $transaction: transaction } as unknown as ExtendedPrismaClient;
      await expect(
        runWithContext(principal, () =>
          rewards.reconcilePurchaseReversalInTransaction(root, request),
        ),
      ).resolves.toBe('SOURCE_UNCONFIRMED');
      await expect(rewards.reconcilePurchaseReversalInTransaction(client, request)).resolves.toBe(
        'SOURCE_UNCONFIRMED',
      );
      for (const caller of [
        { ...principal, userId },
        { ...principal, roles: [] },
        { ...principal, callerService: 'marketplace-service' },
        { ...principal, authType: 'USER' as const },
      ]) {
        await expect(
          runWithContext(caller, () =>
            rewards.reconcilePurchaseReversalInTransaction(client, request),
          ),
        ).resolves.toBe('SOURCE_UNCONFIRMED');
      }
      for (const input of [
        null,
        { ...request, points: 1 },
        { ...request, organizationId: 'ORG-OTHER' },
        { ...request, reversalId: purchase.orderId },
        { ...request, reversalId: request.reversalId + "'" },
      ])
        await expect(inTransaction(input)).resolves.toBe('SOURCE_UNCONFIRMED');
      env.ECONOMIC_PURCHASE_REWARD_MODE = 'DISABLED';
      await expect(inTransaction()).resolves.toBe('DISABLED');
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expectNoEffect();
    });

    it('rechecks settlement and refund postings on retry and refuses missing or unavailable evidence', async () => {
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([purchase])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([purchase])
        .mockRejectedValueOnce(new Error('private posting evidence'));

      await expect(inTransaction()).resolves.toBe('SOURCE_UNCONFIRMED');
      await expect(inTransaction()).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'A required service is temporarily unavailable',
      });
      expectNoEffect();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(6);
      for (const index of [2, 5]) {
        const query = tx.$queryRaw.mock.calls[index]?.[1] as { sql: string; values: unknown[] };
        expect(query.sql).toContain('original.organization_id = ? AND original.id = s.journal_id');
        expect(query.sql).toContain(
          "original.transaction_id = t.id AND original.journal_type = 'SETTLEMENT'",
        );
        expect(query.sql).toContain(
          'reversal.organization_id = ? AND reversal.reverses_id = original.id',
        );
        expect(query.sql).toContain('reversal.organization_id = ? AND reversal.reverses_id = j.id');
        expect(query.sql).toContain('AND t.original_posted');
        expect(query.values).toContain(organizationId);
      }
    });

    it.each(['conflict', 'balance', 'level', 'sequence', 'audit', 'mismatched receipt'])(
      'throws a sanitized error for settlement rollback on %s failure',
      async (step) => {
        evidence();
        const failure = new Error('private upstream details');
        if (step === 'conflict') tx.$executeRaw.mockResolvedValue(1);
        if (step === 'balance') tx.rewardBalance.update.mockRejectedValue(failure);
        if (step === 'level') enqueue.mockRejectedValue(failure);
        if (step === 'sequence') tx.$queryRawUnsafe.mockRejectedValue(failure);
        if (step === 'audit') tx.outboxMessage.create.mockRejectedValue(failure);
        if (step === 'mismatched receipt')
          tx.outboxMessage.create.mockResolvedValue({ id: 'foreign' });
        await expect(inTransaction()).rejects.toMatchObject({
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'A required service is temporarily unavailable',
        });
        expect(transaction).not.toHaveBeenCalled();
        if (step === 'audit' || step === 'mismatched receipt') {
          expect(tx.rewardBalance.update).toHaveBeenCalledTimes(1);
          expect(enqueue).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ eventName: 'REWARD_LEVEL_CHANGED' }),
          );
          expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
        } else expect(tx.outboxMessage.create).not.toHaveBeenCalled();
      },
    );
  });

  it('offsets only the two immutable awards, preserves other points and demotes once', async () => {
    evidence();
    await expect(reconcile()).resolves.toBe('COMPENSATED');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual([
      organizationId,
      'ORDER_COMPLETED',
      purchase.orderId,
      grants.map((g) => g.ruleId),
      [7, 11],
    ]);
    expect(tx.rewardBalance.update).toHaveBeenCalledWith({
      where: { organizationId_userId: { organizationId, userId } },
      data: { totalPoints: 5, levelId: 'low' },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        organizationId,
        eventName: 'REWARD_LEVEL_CHANGED',
        payload: expect.objectContaining({ userId, totalPoints: 5, from: 'نقره‌ای', to: 'برنزی' }),
      }),
    );
    expect(audit).toHaveBeenCalledWith(tx, {
      ...request,
      ...purchase,
      userId,
      actor: 'economic-service',
      correlationId: principal.correlationId,
      grants,
      points: 18,
      totalPoints: 5,
      previousLevelId: 'high',
      levelId: 'low',
      occurredAt: expect.any(String),
    });
  });

  it('shows only the member’s net balance and original grants through /me after a refund', async () => {
    const owner = { organizationId, userId };
    const at = new Date('2026-03-01T00:00:00.000Z');
    const balance = {
      ...owner,
      totalPoints: 23,
      levelId: 'high',
      lifetimeCreditMinor: 0n,
      updatedAt: at,
    };
    const history = grants.map((grant) => ({
      ...grant,
      organizationId,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: purchase.orderId,
      creditAmountMinor: 0n,
      currency: 'IRR',
      monetised: false,
      journalId: null,
      grantedAt: at,
    }));
    function sameMember(row: typeof owner): boolean {
      return row.organizationId === organizationId && row.userId === userId;
    }
    tx.rewardBalance.findUnique.mockImplementation(
      ({ where }: { where: { organizationId_userId: typeof owner } }) =>
        sameMember(where.organizationId_userId) ? balance : null,
    );
    tx.rewardLevel.findFirst.mockImplementation(({ where }: { where: { id: string } }) => ({
      ...levels.find((level) => level.id === where.id),
      organizationId,
    }));
    tx.reward.findMany.mockImplementation(({ where }: { where: typeof owner }) =>
      sameMember(where) ? history : [],
    );
    tx.rewardBalance.update.mockImplementation(
      ({ data }: { data: Pick<typeof balance, 'totalPoints' | 'levelId'> }) => {
        balance.totalPoints = data.totalPoints;
        balance.levelId = data.levelId;
      },
    );
    const foreign = 'ORG-OTHER';
    const api = await openRewardMemberApi(rewards, { buyer: organizationId, foreign, userId });
    async function check(totalPoints: number, id: string): Promise<void> {
      expect(await api.me('buyer')).toMatchObject({
        balance: { ...owner, totalPoints, level: { id }, lifetimeCreditMinor: '0' },
        rewards: grants,
      });
      expect(await api.me('foreign')).toEqual({ balance: null, rewards: [] });
    }
    try {
      await expect(reconcile({ ...request, organizationId: foreign })).resolves.toBe(
        'SOURCE_UNCONFIRMED',
      );
      evidence(partial);
      await expect(reconcile()).resolves.toBe('PARTIALLY_APPLIED');
      expectNoFinancialEffect();
      expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
      await check(23, 'high');
      tx.$queryRaw.mockReset();
      evidence();
      await expect(reconcile()).resolves.toBe('COMPENSATED');
      await check(5, 'low');
      evidence(
        full,
        links.map((link) => ({ ...link, compensationPoints: -link.reservedPoints })),
      );
      await expect(reconcile()).resolves.toBe('ALREADY_COMPENSATED');
      await check(5, 'low');
      expect(audit).toHaveBeenCalledTimes(1);
    } finally {
      await api.close();
    }
  });

  it('clears the last level and ignores an unposted reservation', async () => {
    evidence({ ...full, grants: [grants[0]] }, [links[0]], 7);
    tx.$executeRaw.mockResolvedValue(1);
    await expect(reconcile()).resolves.toBe('COMPENSATED');
    expect(tx.rewardBalance.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ totalPoints: 0, levelId: null }),
      }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ points: 7, previousLevelId: 'high', levelId: null }),
    );
  });

  it('applies only the remaining grant when a sibling already offset one', async () => {
    evidence(full, [{ ...links[0], compensationPoints: -7 }, links[1]]);
    tx.$executeRaw.mockResolvedValue(1);
    await expect(inTransaction()).resolves.toBe('COMPENSATED');
    expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual([
      organizationId,
      'ORDER_COMPLETED',
      purchase.orderId,
      [grants[1].ruleId],
      [11],
    ]);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ organizationId, eventName: 'REWARD_LEVEL_CHANGED' }),
    );
    const { data } = tx.outboxMessage.create.mock.calls[0][0] as { data: { payload: unknown } };
    expect(parseEnvelope(data.payload, auditTrailPayloadSchemaV1).payload.changes).toEqual([
      { field: 'totalPoints', from: 23, to: 12 },
      { field: 'levelId', from: 'high', to: 'low' },
    ]);
  });

  it.each([
    [
      'partial coverage with an open sibling',
      { ...partial, cases: ['APPLIED', 'OPEN'] },
      links,
      'PARTIALLY_APPLIED',
    ],
    ['partial coverage without posted points', { ...partial, grants: [] }, [], 'PARTIALLY_APPLIED'],
    ['reservations alone', { ...full, grants: [] }, [], 'NO_GRANTS'],
    [
      'duplicate or sibling case',
      full,
      links.map((l) => ({ ...l, compensationPoints: -l.reservedPoints })),
      'ALREADY_COMPENSATED',
    ],
  ] as const)('leaves %s unchanged', async (_label, snapshot, matches, result) => {
    evidence(snapshot, matches);
    await expect(inTransaction()).resolves.toBe(result);
    expectNoEffect();
  });

  it.each([
    [
      'partial with a foreign member',
      { ...partial, evaluation: { userId: 'USR-OTHER', rules } },
      links,
    ],
    ['partial with missing grant links', partial, []],
    [
      'late partial after a posted offset',
      partial,
      links.map((link) => ({ ...link, compensationPoints: -link.reservedPoints })),
    ],
    ['pending case', { ...full, cases: ['APPLIED', 'OPEN'] }, links],
    ['ambiguous coverage', { ...full, fullyReversed: false }, links],
    ['unfrozen award', { ...full, evaluation: null }, links],
    ['different member', { ...full, evaluation: { userId: 'USR-OTHER', rules } }, links],
    ['changed award', { ...full, grants: [{ ...grants[0], points: 8 }, grants[1]] }, links],
    ['missing detail', { ...full, evaluation: { userId, rules: [rules[0]] } }, links],
    ['filtered non-points award', { ...full, grants: [grants[1]] }, links],
    ['stale period', full, [{ ...links[0], reservedPoints: null }, links[1]]],
    ['inconsistent offset', full, [{ ...links[0], compensationPoints: -1 }, links[1]]],
  ] as const)('refuses the whole correction on %s', async (_label, snapshot, matches) => {
    evidence(snapshot, matches);
    await expect(inTransaction()).resolves.toBe('SOURCE_UNCONFIRMED');
    expectNoEffect();
  });

  it('refuses an absent, foreign or mismatched case and insufficient points', async () => {
    for (const cases of [
      [],
      [{ ...target, status: 'OPEN' }],
      [{ ...target, orderId: `ORD_${'8'.repeat(26)}` }],
    ]) {
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([purchase])
        .mockResolvedValueOnce(cases);
      await expect(inTransaction()).resolves.toBe('SOURCE_UNCONFIRMED');
    }
    evidence(full, links, 17);
    await expect(inTransaction()).resolves.toBe('SOURCE_UNCONFIRMED');
    expectNoEffect();
  });

  it('requires one settlement and every posted refund for the whole order, even with an exact case', async () => {
    tx.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([purchase])
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([purchase])
      .mockResolvedValueOnce([target])
      .mockRejectedValueOnce(new Error('private refund details'));
    await expect(inTransaction()).resolves.toBe('SOURCE_UNCONFIRMED');
    await expect(reconcile()).resolves.toBe('UPSTREAM_UNAVAILABLE');
    for (const index of [3, 7]) {
      const filter = tx.$queryRaw.mock.calls[index][1] as { sql: string; values: unknown[] };
      expect(filter.values).toContain(purchase.orderId);
      expect(filter.values).not.toContain(purchase.settlementId);
      expect(filter.values).toContain(env.ECONOMIC_PLATFORM_ORGANIZATION_ID);
      expect(filter.sql).toContain("e.direction = 'CREDIT' AND e.amount_minor = r.gross_minor");
      expect(filter.sql).toContain("e.direction = 'DEBIT' AND e.amount_minor = r.net_minor");
      expect(filter.sql).toContain("e.direction = 'DEBIT' AND e.amount_minor = r.commission_minor");
      expect(filter.sql).toContain(
        "a.organization_id = t.payee_organization_id AND a.purpose = 'WALLET'",
      );
      expect(filter.sql).toContain("a.organization_id = ? AND a.purpose = 'COMMISSION_REVENUE'");
      expect(filter.sql).toContain('e.currency = t.currency AND e.posted_at = j.posted_at');
      expect(filter.sql).toContain('e.journal_id = j.id AND j.organization_id = ?');
    }
    expectNoEffect();
  });

  it('requires economic SYSTEM, a bound tenant and only an exact case key before any reads', async () => {
    await expect(rewards.reconcilePurchaseReversal(request, audit)).resolves.toBe(
      'SOURCE_UNCONFIRMED',
    );
    for (const caller of [
      { ...principal, organizationId: 'ORG-OTHER' },
      { ...principal, callerService: 'marketplace-service' },
      { ...principal, roles: [] },
      { ...principal, authType: 'USER' as const },
    ]) {
      await expect(
        runWithContext(caller, () => rewards.reconcilePurchaseReversal(request, audit)),
      ).resolves.toBe('SOURCE_UNCONFIRMED');
    }
    await expect(reconcile({ ...request, points: 1 })).resolves.toBe('SOURCE_UNCONFIRMED');
    await expect(reconcile({ ...request, reversalId: purchase.orderId })).resolves.toBe(
      'SOURCE_UNCONFIRMED',
    );
    env.ECONOMIC_PURCHASE_REWARD_MODE = 'DISABLED';
    await expect(reconcile()).resolves.toBe('DISABLED');
    expect(transaction).not.toHaveBeenCalled();
    expectNoEffect();
  });

  it.each(['conflict', 'outbox', 'audit', 'missing audit row', 'commit'])(
    'does not acknowledge a failed %s',
    async (step) => {
      evidence();
      const failure = new Error('private upstream details');
      if (step === 'conflict') tx.$executeRaw.mockResolvedValue(1);
      if (step === 'outbox') enqueue.mockRejectedValue(failure);
      if (step === 'audit') audit.mockRejectedValue(failure);
      if (step === 'missing audit row') audit.mockResolvedValue(0);
      if (step === 'commit')
        transaction.mockImplementation(async (run: (client: typeof tx) => Promise<unknown>) => {
          await run(tx);
          throw failure;
        });
      await expect(reconcile()).resolves.toBe('UPSTREAM_UNAVAILABLE');
      if (step === 'conflict') expect(tx.rewardBalance.update).not.toHaveBeenCalled();
      if (step === 'outbox') expect(audit).not.toHaveBeenCalled();
    },
  );
});
