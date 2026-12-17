import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  readPurchaseReversalImpact,
  readPurchaseReversalSummary,
} from './purchase-reversal-impact';

const buyer = 'test-buyer';
const principal = createSystemContext({
  organizationId: buyer,
  callerService: 'economic-service',
  correlationId: 'test-reversal-review',
});
const first = { id: 'test-first', userId: 'test-b', ruleId: 'test-rule-b', points: 2_147_483_647 };
const second = { id: 'test-second', userId: 'test-a', ruleId: 'test-rule-a', points: 7 };
const awaitingGrants = [{ userId: first.userId, ruleId: second.ruleId }];
const evidence = {
  status: 'SETTLED',
  cases: ['PROPOSED', 'REJECTED'],
  fullyReversed: false,
  grants: [first, second, first, { ...first, id: 'test-third', ruleId: 'test-rule-c' }],
  evaluation: { userId: first.userId, ruleIds: [first.ruleId, second.ruleId, second.ruleId] },
};
const members = [
  { userId: 'test-a', points: 7n },
  { userId: 'test-b', points: 4_294_967_294n },
];

describe('internal purchase reversal impact', () => {
  it.each([
    undefined,
    { ...principal, authType: 'USER' as const },
    { ...principal, roles: [] },
    { ...principal, callerService: 'marketplace-service' },
    { ...principal, organizationId: 'test-foreign' },
  ])('refuses unauthorized member disclosure before reading (case %#)', async (caller) => {
    const db = { $queryRaw: jest.fn() };
    const read = (): ReturnType<typeof readPurchaseReversalImpact> =>
      readPurchaseReversalImpact(db, buyer, 'test-order', 'test-settlement');
    await expect(caller ? runWithContext(caller, read) : read()).resolves.toBeNull();
    const summary = (): ReturnType<typeof readPurchaseReversalSummary> =>
      readPurchaseReversalSummary(db, buyer, 'test-order', 'test-settlement');
    await expect(caller ? runWithContext(caller, summary) : summary()).resolves.toBeNull();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    [evidence, { status: 'PENDING', members, awaitingGrants }],
    [
      { ...evidence, evaluation: null },
      { status: 'PENDING', members, awaitingGrants: [] },
    ],
    [
      { ...evidence, grants: [first, { ...second, userId: first.userId }] },
      {
        status: 'PENDING',
        members: [{ userId: first.userId, points: 2_147_483_654n }],
        awaitingGrants: [],
      },
    ],
    [
      { ...evidence, cases: ['REJECTED'] },
      { status: 'REJECTED', members: [], awaitingGrants: [] },
    ],
    [
      { ...evidence, grants: [] },
      {
        status: 'PENDING',
        members: [],
        awaitingGrants: [{ userId: first.userId, ruleId: first.ruleId }, ...awaitingGrants],
      },
    ],
    [
      { ...evidence, status: 'PARTIALLY_REVERSED', cases: ['OPEN', 'APPLIED'] },
      { status: 'PARTIALLY_APPLIED', members, awaitingGrants },
    ],
    [
      { ...evidence, status: 'REVERSED', cases: ['APPLIED', 'REJECTED'], fullyReversed: true },
      { status: 'APPLIED', members, awaitingGrants },
    ],
    [{ ...evidence, status: 'REVERSED', cases: ['APPLIED'] }, null],
    [{ ...evidence, grants: [first, { ...first, userId: second.userId }] }, null],
    [{ ...evidence, grants: [first, { ...first, ruleId: second.ruleId }] }, null],
    [{ ...evidence, grants: [{ ...first, ruleId: '' }] }, null],
    [{ ...evidence, evaluation: { userId: ' ', ruleIds: [first.ruleId] } }, null],
    [{ ...evidence, evaluation: { userId: first.userId, ruleIds: [''] } }, null],
    [{ ...evidence, grants: [first, { ...first, points: 1 }] }, null],
    [{ ...evidence, grants: [{ ...first, id: '' }] }, null],
    [{ ...evidence, grants: [{ ...first, userId: ' ' }] }, null],
    [{ ...evidence, grants: [{ ...first, points: 0 }] }, null],
  ])('counts each verified grant once or fails closed (case %#)', async (row, expected) => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
    await expect(
      runWithContext(principal, () =>
        readPurchaseReversalImpact(db, buyer, 'test-order', 'test-settlement'),
      ),
    ).resolves.toStrictEqual(expected);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('internal order reversal summary', () => {
  it.each([
    [evidence, 4_294_967_301n, 2, 1],
    [{ ...evidence, grants: [] }, 0n, 0, 2],
    [{ ...evidence, evaluation: null }, 4_294_967_301n, 2, 0],
  ] as const)(
    'returns only totals from a single snapshot (case %#)',
    async (row, points, count, waiting) => {
      const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
      await expect(
        runWithContext(principal, () =>
          readPurchaseReversalSummary(db, buyer, 'test-order', 'test-settlement'),
        ),
      ).resolves.toStrictEqual({
        status: 'PENDING',
        matchedGrossPoints: points,
        affectedMemberCount: count,
        outstandingFrozenGrantCount: waiting,
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses a conflicting replay instead of reporting a zero total', async () => {
    const conflict = { ...evidence, grants: [first, { ...first, points: 1 }] };
    const db = { $queryRaw: jest.fn().mockResolvedValue([conflict]) };
    await expect(
      runWithContext(principal, () =>
        readPurchaseReversalSummary(db, buyer, 'test-order', 'test-settlement'),
      ),
    ).resolves.toBeNull();
  });
});
