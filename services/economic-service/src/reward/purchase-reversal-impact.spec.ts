import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { readPurchaseReversalImpact } from './purchase-reversal-impact';

const buyer = 'test-buyer';
const principal = createSystemContext({
  organizationId: buyer,
  callerService: 'economic-service',
  correlationId: 'test-reversal-review',
});
const first = { id: 'test-first', userId: 'test-b', points: 2_147_483_647 };
const second = { id: 'test-second', userId: 'test-a', points: 7 };
const evidence = {
  status: 'SETTLED',
  cases: ['PROPOSED', 'REJECTED'],
  fullyReversed: false,
  grants: [first, second, first, { ...first, id: 'test-third' }],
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
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    [evidence, { status: 'PENDING', members }],
    [
      { ...evidence, cases: ['REJECTED'] },
      { status: 'REJECTED', members: [] },
    ],
    [
      { ...evidence, grants: [] },
      { status: 'PENDING', members: [] },
    ],
    [
      { ...evidence, status: 'PARTIALLY_REVERSED', cases: ['OPEN', 'APPLIED'] },
      { status: 'PARTIALLY_APPLIED', members },
    ],
    [
      { ...evidence, status: 'REVERSED', cases: ['APPLIED', 'REJECTED'], fullyReversed: true },
      { status: 'APPLIED', members },
    ],
    [{ ...evidence, status: 'REVERSED', cases: ['APPLIED'] }, null],
    [{ ...evidence, grants: [first, { ...first, userId: second.userId }] }, null],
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
