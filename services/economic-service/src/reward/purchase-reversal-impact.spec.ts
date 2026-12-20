import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  readAppliedPurchaseReversalCases,
  readAppliedPurchaseReversals,
  readPendingPurchaseReversalCases,
  readPurchaseReversalCase,
  readPurchaseReversalWorklist,
} from './purchase-reversal';
import {
  readPurchaseReversalImpact,
  readPurchaseReversalRuleBreakdown,
  readPurchaseReversalRuleReport,
  readPurchaseReversalSummary,
} from './purchase-reversal-impact';

const buyer = 'test-buyer';
const order = `ORD_${'1'.repeat(26)}`;
const settlement = `STL_${'2'.repeat(26)}`;
const reversalId = `SRV_${'3'.repeat(26)}`;
const frozenRuleId = `RWR_${'4'.repeat(26)}`;
const principal = createSystemContext({
  organizationId: buyer,
  callerService: 'economic-service',
  correlationId: 'test-reversal-review',
});
const first = { id: 'test-first', userId: 'test-b', ruleId: 'test-rule-b', points: 2_147_483_647 };
const second = { id: 'test-second', userId: 'test-a', ruleId: 'test-rule-a', points: 7 };
const awaitingGrants = [{ userId: first.userId, ruleId: second.ruleId }];
const noOutstanding = {
  outstandingFrozenGrantCount: 0,
  knownOutstandingFrozenPoints: 0n,
  missingOutstandingReservationDetailCount: 0,
};
const noReservationIssues = {
  reservationPointMismatchCount: 0,
  reservationExcessPoints: 0n,
  reservationShortfallPoints: 0n,
  missingReservationDetailCount: 0,
};
const firstRule = { ruleId: first.ruleId, reservedPoints: first.points };
const secondRule = { ruleId: second.ruleId, reservedPoints: null };
const evidence = {
  status: 'SETTLED',
  cases: ['PROPOSED', 'REJECTED'],
  fullyReversed: false,
  grants: [first, second, first, { ...first, id: 'test-third', ruleId: 'test-rule-c' }],
  evaluation: { userId: first.userId, rules: [firstRule, secondRule, secondRule] },
};
const members = [
  { userId: 'test-a', points: 7n },
  { userId: 'test-b', points: 4_294_967_294n },
];
const reviews = [
  readPurchaseReversalImpact,
  readPurchaseReversalSummary,
  readPurchaseReversalRuleBreakdown,
];
const lists = [readPurchaseReversalWorklist, readAppliedPurchaseReversals];
const caseReaders = [readAppliedPurchaseReversalCases, readPendingPurchaseReversalCases];

describe('internal purchase reversal impact', () => {
  it.each([
    undefined,
    { ...principal, authType: 'USER' as const },
    { ...principal, roles: ['SERVICE'] },
    { ...principal, roles: [] },
    { ...principal, callerService: 'marketplace-service' },
    { ...principal, organizationId: 'test-foreign' },
  ])('refuses unauthorized member disclosure before reading (case %#)', async (caller) => {
    const db = { $queryRaw: jest.fn() };
    const resolve = () => readPurchaseReversalCase(db, buyer, reversalId);
    await expect(caller ? runWithContext(caller, resolve) : resolve()).resolves.toBeNull();
    const report = () => readPurchaseReversalRuleReport(db, buyer, frozenRuleId);
    await expect(caller ? runWithContext(caller, report) : report()).resolves.toBeNull();
    for (const cases of caseReaders) {
      const read = (): Promise<unknown> => cases(db, buyer, order, settlement);
      await expect(caller ? runWithContext(caller, read) : read()).resolves.toBeNull();
    }
    for (const list of lists) {
      const read = (): Promise<unknown> => list(db, buyer);
      await expect(caller ? runWithContext(caller, read) : read()).resolves.toBeNull();
    }
    const filtered = (): Promise<unknown> =>
      readPurchaseReversalWorklist(db, buyer, { postedGrantsOnly: true, proposedOnly: true });
    await expect(caller ? runWithContext(caller, filtered) : filtered()).resolves.toBeNull();
    for (const review of reviews) {
      for (const settlement of [undefined, 'test-settlement']) {
        const read = (): Promise<unknown> => review(db, buyer, 'test-order', settlement);
        await expect(caller ? runWithContext(caller, read) : read()).resolves.toBeNull();
      }
    }
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  describe('frozen rule report', () => {
    const totals = {
      settlementCount: 2n,
      purchaseCount: 2n,
      postedGrantCount: 1n,
      postedGrossPoints: 5n,
      missingReservationDetailCount: 1n,
      knownOutstandingFrozenPoints: 7n,
      missingOutstandingReservationDetailCount: 0n,
    };

    it('requires an exact rule identifier before querying', async () => {
      const db = { $queryRaw: jest.fn() };
      await runWithContext(principal, async () => {
        for (const key of ['', ' ', order, 'RWR_invalid', frozenRuleId + ' ']) {
          await expect(readPurchaseReversalRuleReport(db, buyer, key)).resolves.toBeNull();
        }
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('projects only rule totals from one snapshot', async () => {
      const db = {
        $queryRaw: jest.fn().mockResolvedValue([{ ...totals, userId: 'private', order }]),
      };
      await expect(
        runWithContext(principal, () => readPurchaseReversalRuleReport(db, buyer, frozenRuleId)),
      ).resolves.toStrictEqual({
        ruleId: frozenRuleId,
        settlementCount: 2,
        purchaseCount: 2,
        postedGrantCount: 1,
        postedGrossPoints: 5n,
        missingReservationDetailCount: 1,
        outstandingFrozenGrantCount: 1,
        knownOutstandingFrozenPoints: 7n,
        missingOutstandingReservationDetailCount: 0,
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it.each([
      { rows: [] },
      { rows: [totals, totals] },
      { rows: [{ ...totals, settlementCount: 1n }] },
      { rows: [{ ...totals, settlementCount: 9007199254740992n }] },
      { rows: [{ ...totals, postedGrantCount: 3n }] },
      { rows: [{ ...totals, postedGrossPoints: 0n }] },
      { rows: [{ ...totals, missingReservationDetailCount: 2n }] },
      { rows: [{ ...totals, missingOutstandingReservationDetailCount: 1n }] },
    ])('refuses absent or inconsistent aggregates (case %#)', async ({ rows }) => {
      const db = { $queryRaw: jest.fn().mockResolvedValue(rows) };
      await expect(
        runWithContext(principal, () => readPurchaseReversalRuleReport(db, buyer, frozenRuleId)),
      ).resolves.toBeNull();
    });
  });

  it('rejects blank keys instead of falling back to an order lookup', async () => {
    const db = { $queryRaw: jest.fn() };
    await runWithContext(principal, async () => {
      for (const review of reviews) {
        await expect(review(db, buyer, '  ')).resolves.toBeNull();
        await expect(review(db, buyer, 'test-order', '')).resolves.toBeNull();
        await expect(review(db, buyer, 'test-order', '  ')).resolves.toBeNull();
      }
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['PARTIALLY_REVERSED', false, 'PARTIALLY_APPLIED'],
    ['REVERSED', true, 'APPLIED'],
  ] as const)(
    'replays %s by order in one read per view',
    async (status, fullyReversed, expected) => {
      const row = { ...evidence, status, fullyReversed, cases: ['APPLIED'] };
      await runWithContext(principal, async () => {
        for (const review of reviews) {
          const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
          const explicit = await review(db, buyer, 'test-order', 'test-settlement');
          expect(explicit?.status).toBe(expected);
          await expect(review(db, buyer, 'test-order')).resolves.toStrictEqual(explicit);
          await expect(review(db, buyer, 'test-order')).resolves.toStrictEqual(explicit);
          expect(db.$queryRaw).toHaveBeenCalledTimes(3);
        }
      });
    },
  );

  it('returns no order review for absent or ambiguous evidence', async () => {
    await runWithContext(principal, async () => {
      for (const review of reviews) {
        const db = {
          $queryRaw: jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([evidence, evidence]),
        };
        await expect(review(db, buyer, 'test-order')).resolves.toBeNull();
        await expect(review(db, buyer, 'test-order')).resolves.toBeNull();
      }
    });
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
    [{ ...evidence, evaluation: { userId: ' ', rules: [firstRule] } }, null],
    [
      { ...evidence, evaluation: { userId: first.userId, rules: [{ ...firstRule, ruleId: '' }] } },
      null,
    ],
    [
      {
        ...evidence,
        evaluation: { userId: first.userId, rules: [{ ...firstRule, reservedPoints: 0 }] },
      },
      null,
    ],
    [
      {
        ...evidence,
        evaluation: {
          userId: first.userId,
          rules: [firstRule, { ...firstRule, reservedPoints: null }],
        },
      },
      null,
    ],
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
    if (expected === null) {
      await expect(
        runWithContext(principal, () =>
          readPurchaseReversalRuleBreakdown(db, buyer, 'test-order', 'test-settlement'),
        ),
      ).resolves.toBeNull();
    }
  });
});

describe('internal reversal rule breakdown', () => {
  const matched = [
    {
      ruleId: second.ruleId,
      matchedGrossPoints: 7n,
      frozenMatchedGrossPoints: 0n,
      unattributedGrossPoints: 7n,
      ...noReservationIssues,
      outstandingFrozenGrantCount: 1,
      knownOutstandingFrozenPoints: 0n,
      missingOutstandingReservationDetailCount: 1,
    },
    {
      ruleId: first.ruleId,
      matchedGrossPoints: 2_147_483_647n,
      frozenMatchedGrossPoints: 2_147_483_647n,
      unattributedGrossPoints: 0n,
      ...noReservationIssues,
      ...noOutstanding,
    },
    {
      ruleId: 'test-rule-c',
      matchedGrossPoints: 2_147_483_647n,
      frozenMatchedGrossPoints: 0n,
      unattributedGrossPoints: 2_147_483_647n,
      ...noReservationIssues,
      ...noOutstanding,
    },
  ];
  it.each([
    {
      row: { ...evidence, status: 'PARTIALLY_REVERSED', cases: ['APPLIED', 'REJECTED'] },
      status: 'PARTIALLY_APPLIED',
      rules: matched,
    },
    { row: { ...evidence, cases: ['REJECTED'] }, status: 'REJECTED', rules: [] },
    {
      row: { ...evidence, evaluation: null },
      status: 'PENDING',
      rules: matched.map((rule) => ({
        ...rule,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: rule.matchedGrossPoints,
        ...noReservationIssues,
        ...noOutstanding,
      })),
    },
    {
      row: { ...evidence, grants: [] },
      status: 'PENDING',
      rules: [second.ruleId, first.ruleId].map((ruleId) => ({
        ruleId,
        matchedGrossPoints: 0n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 0n,
        ...noReservationIssues,
        outstandingFrozenGrantCount: 1,
        knownOutstandingFrozenPoints: ruleId === first.ruleId ? BigInt(first.points) : 0n,
        missingOutstandingReservationDetailCount: ruleId === second.ruleId ? 1 : 0,
      })),
    },
    {
      row: {
        ...evidence,
        grants: [...evidence.grants, { ...first, id: 'test-fourth', ruleId: second.ruleId }],
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
      },
      status: 'APPLIED',
      rules: [
        {
          ruleId: second.ruleId,
          matchedGrossPoints: 2_147_483_654n,
          frozenMatchedGrossPoints: 2_147_483_647n,
          unattributedGrossPoints: 7n,
          ...noReservationIssues,
          missingReservationDetailCount: 1,
          ...noOutstanding,
        },
        ...matched.slice(1),
      ],
    },
  ])(
    'reconciles $status rows on replay without changing grants',
    async ({ row, status, rules }) => {
      const before = row.grants.map((grant) => ({ ...grant }));
      const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
      const args = [db, buyer, 'test-order', 'test-settlement'] as const;
      const summary = await runWithContext(principal, () => readPurchaseReversalSummary(...args));
      const read = (): ReturnType<typeof readPurchaseReversalRuleBreakdown> =>
        runWithContext(principal, () => readPurchaseReversalRuleBreakdown(...args));
      const result = await read();
      expect(result).toStrictEqual({ ...summary, status, rules });
      if (!result || !summary) throw new Error('Expected review');
      for (const subtotal of [summary, ...result.rules]) {
        expect(subtotal.frozenMatchedGrossPoints + subtotal.unattributedGrossPoints).toBe(
          subtotal.matchedGrossPoints,
        );
      }
      for (const key of [
        'matchedGrossPoints',
        'frozenMatchedGrossPoints',
        'unattributedGrossPoints',
        'knownOutstandingFrozenPoints',
        'reservationExcessPoints',
        'reservationShortfallPoints',
      ] as const) {
        expect(result.rules.reduce((sum, rule) => sum + rule[key], 0n)).toBe(summary[key]);
      }
      for (const key of [
        'outstandingFrozenGrantCount',
        'missingOutstandingReservationDetailCount',
        'reservationPointMismatchCount',
        'missingReservationDetailCount',
      ] as const) {
        expect(result.rules.reduce((sum, rule) => sum + rule[key], 0)).toBe(summary[key]);
      }
      const impact = await runWithContext(principal, () => readPurchaseReversalImpact(...args));
      expect(impact?.awaitingGrants).toHaveLength(summary.outstandingFrozenGrantCount);
      expect(impact?.members.reduce((sum, member) => sum + member.points, 0n)).toBe(
        summary.matchedGrossPoints,
      );
      await expect(read()).resolves.toStrictEqual(result);
      expect(db.$queryRaw).toHaveBeenCalledTimes(4);
      expect(row.grants).toStrictEqual(before);
    },
  );

  it('keeps offsetting partial reversal discrepancies exact across rules and replay', async () => {
    const entries = [
      { ruleId: 'test-a', points: 2_147_483_647, reservedPoints: 1 },
      { ruleId: 'test-b', points: 1, reservedPoints: 2_147_483_647 },
      { ruleId: 'test-c', points: 9, reservedPoints: 2 },
      { ruleId: 'test-d', points: 2, reservedPoints: 9 },
    ];
    const grants = entries.map(({ ruleId, points }) => ({
      id: `test-grant-${ruleId}`,
      userId: first.userId,
      ruleId,
      points,
    }));
    const row = {
      status: 'PARTIALLY_REVERSED',
      cases: ['APPLIED', 'OPEN'],
      fullyReversed: false,
      grants: [...grants, ...grants],
      evaluation: { userId: first.userId, rules: entries },
    };
    const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
    const totals = {
      status: 'PARTIALLY_APPLIED',
      hasPendingCase: true,
      matchedGrossPoints: 2_147_483_659n,
      frozenMatchedGrossPoints: 2_147_483_659n,
      unattributedGrossPoints: 0n,
      affectedMemberCount: 1,
      ...noOutstanding,
      reservationPointMismatchCount: 4,
      reservationExcessPoints: 2_147_483_653n,
      reservationShortfallPoints: 2_147_483_653n,
      missingReservationDetailCount: 0,
    };
    await runWithContext(principal, async () => {
      await expect(readPurchaseReversalSummary(db, buyer, 'test-order')).resolves.toStrictEqual(
        totals,
      );
      const read = (): ReturnType<typeof readPurchaseReversalRuleBreakdown> =>
        readPurchaseReversalRuleBreakdown(db, buyer, 'test-order', 'test-settlement');
      const review = await read();
      expect(review).toMatchObject({
        ...totals,
        rules: [
          {
            ruleId: 'test-a',
            reservationExcessPoints: 2_147_483_646n,
            reservationShortfallPoints: 0n,
          },
          {
            ruleId: 'test-b',
            reservationExcessPoints: 0n,
            reservationShortfallPoints: 2_147_483_646n,
          },
          { ruleId: 'test-c', reservationExcessPoints: 7n, reservationShortfallPoints: 0n },
          { ruleId: 'test-d', reservationExcessPoints: 0n, reservationShortfallPoints: 7n },
        ],
      });
      await expect(read()).resolves.toStrictEqual(review);
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it.each([
    { reservedPoints: 3, reservationExcessPoints: 1n, reservationShortfallPoints: 0n },
    { reservedPoints: 5, reservationExcessPoints: 0n, reservationShortfallPoints: 1n },
  ])(
    'separates missing evidence from a mismatch against $reservedPoints points',
    async ({ reservedPoints, ...difference }) => {
      const grant = { ...second, id: 'test-posted', userId: first.userId, points: 4 };
      const row = {
        ...evidence,
        cases: ['APPLIED'],
        grants: [first, second, grant, grant, first],
        evaluation: {
          userId: first.userId,
          rules: [
            { ...firstRule, reservedPoints: null },
            { ...secondRule, reservedPoints },
          ],
        },
      };
      const db = { $queryRaw: jest.fn() };
      const read = (): ReturnType<typeof readPurchaseReversalRuleBreakdown> =>
        runWithContext(principal, () => readPurchaseReversalRuleBreakdown(db, buyer, 'test-order'));
      for (const [status, fullyReversed, expected] of [
        ['PARTIALLY_REVERSED', false, 'PARTIALLY_APPLIED'],
        ['REVERSED', true, 'APPLIED'],
      ] as const) {
        db.$queryRaw.mockResolvedValue([{ ...row, status, fullyReversed }]);
        const review = await read();
        expect(review).toMatchObject({
          status: expected,
          matchedGrossPoints: 2_147_483_658n,
          frozenMatchedGrossPoints: 2_147_483_651n,
          unattributedGrossPoints: 7n,
          ...noOutstanding,
          reservationPointMismatchCount: 1,
          ...difference,
          missingReservationDetailCount: 1,
          rules: [
            {
              ruleId: second.ruleId,
              ...difference,
              reservationPointMismatchCount: 1,
              missingReservationDetailCount: 0,
            },
            {
              ruleId: first.ruleId,
              ...noReservationIssues,
              missingReservationDetailCount: 1,
            },
          ],
        });
        await expect(read()).resolves.toStrictEqual(review);
      }
      expect(db.$queryRaw).toHaveBeenCalledTimes(4);
    },
  );

  it('reconciles known and missing reservations across late grants and partial-to-full replay', async () => {
    const waitingRule = { ...firstRule, ruleId: 'test-rule-c' };
    const partial = {
      ...evidence,
      status: 'PARTIALLY_REVERSED',
      cases: ['APPLIED'],
      grants: [second],
      evaluation: {
        userId: first.userId,
        rules: [firstRule, secondRule, waitingRule, waitingRule, secondRule],
      },
    };
    const late = { ...second, id: 'test-late', userId: first.userId, points: 4 };
    const posted = { ...partial, grants: [late, second, late] };
    const matched = { ...partial, grants: [first, late, second, first, late] };
    const full = { ...matched, status: 'REVERSED', fullyReversed: true };
    const db = { $queryRaw: jest.fn() };
    await runWithContext(principal, async () => {
      for (const [snapshot, status, frozen, waiting, known, missing] of [
        [partial, 'PARTIALLY_APPLIED', 0n, 3, 4_294_967_294n, 1],
        [posted, 'PARTIALLY_APPLIED', 4n, 2, 4_294_967_294n, 0],
        [matched, 'PARTIALLY_APPLIED', 2_147_483_651n, 1, 2_147_483_647n, 0],
        [full, 'APPLIED', 2_147_483_651n, 1, 2_147_483_647n, 0],
      ] as const) {
        db.$queryRaw.mockResolvedValue([snapshot]);
        const read = (): ReturnType<typeof readPurchaseReversalRuleBreakdown> =>
          readPurchaseReversalRuleBreakdown(db, buyer, 'test-order');
        const review = await read();
        const totals = {
          status,
          hasPendingCase: false,
          affectedMemberCount: missing ? 1 : 2,
          matchedGrossPoints: frozen + 7n,
          frozenMatchedGrossPoints: frozen,
          unattributedGrossPoints: 7n,
          ...noReservationIssues,
          missingReservationDetailCount: 1 - missing,
          outstandingFrozenGrantCount: waiting,
          knownOutstandingFrozenPoints: known,
          missingOutstandingReservationDetailCount: missing,
        };
        await expect(readPurchaseReversalSummary(db, buyer, 'test-order')).resolves.toStrictEqual(
          totals,
        );
        expect(review).toMatchObject(totals);
        expect(review?.rules[0]).toStrictEqual({
          ruleId: second.ruleId,
          matchedGrossPoints: missing ? 7n : 11n,
          frozenMatchedGrossPoints: missing ? 0n : 4n,
          unattributedGrossPoints: 7n,
          ...noReservationIssues,
          missingReservationDetailCount: 1 - missing,
          outstandingFrozenGrantCount: missing,
          knownOutstandingFrozenPoints: 0n,
          missingOutstandingReservationDetailCount: missing,
        });
        const firstRuleMatched = snapshot === matched || snapshot === full;
        expect(review?.rules.slice(1)).toStrictEqual([
          {
            ruleId: first.ruleId,
            matchedGrossPoints: firstRuleMatched ? 2_147_483_647n : 0n,
            frozenMatchedGrossPoints: firstRuleMatched ? 2_147_483_647n : 0n,
            unattributedGrossPoints: 0n,
            ...noReservationIssues,
            outstandingFrozenGrantCount: firstRuleMatched ? 0 : 1,
            knownOutstandingFrozenPoints: firstRuleMatched ? 0n : 2_147_483_647n,
            missingOutstandingReservationDetailCount: 0,
          },
          {
            ruleId: waitingRule.ruleId,
            matchedGrossPoints: 0n,
            frozenMatchedGrossPoints: 0n,
            unattributedGrossPoints: 0n,
            ...noReservationIssues,
            outstandingFrozenGrantCount: 1,
            knownOutstandingFrozenPoints: 2_147_483_647n,
            missingOutstandingReservationDetailCount: 0,
          },
        ]);
        expect(
          review?.rules.reduce((sum, rule) => sum + rule.knownOutstandingFrozenPoints, 0n),
        ).toBe(known);
        await expect(read()).resolves.toStrictEqual(review);
      }
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(12);
  });
});

describe('internal order reversal summary', () => {
  it.each([
    [evidence, 4_294_967_301n, 2_147_483_647n, 2, 1],
    [
      { ...evidence, grants: [first, first, { ...first, id: 'test-distinct' }] },
      4_294_967_294n,
      4_294_967_294n,
      1,
      1,
    ],
    [{ ...evidence, grants: [] }, 0n, 0n, 0, 2],
    [{ ...evidence, evaluation: null }, 4_294_967_301n, 0n, 2, 0],
  ] as const)(
    'returns only totals from a single snapshot (case %#)',
    async (row, points, frozen, count, waiting) => {
      const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
      await expect(
        runWithContext(principal, () =>
          readPurchaseReversalSummary(db, buyer, 'test-order', 'test-settlement'),
        ),
      ).resolves.toStrictEqual({
        status: 'PENDING',
        hasPendingCase: true,
        matchedGrossPoints: points,
        frozenMatchedGrossPoints: frozen,
        unattributedGrossPoints: points - frozen,
        affectedMemberCount: count,
        ...noReservationIssues,
        outstandingFrozenGrantCount: waiting,
        knownOutstandingFrozenPoints: waiting === 2 ? BigInt(first.points) : 0n,
        missingOutstandingReservationDetailCount: waiting === 0 ? 0 : 1,
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['PARTIALLY_REVERSED', false, 'PARTIALLY_APPLIED'],
    ['REVERSED', true, 'APPLIED'],
  ] as const)(
    'tracks pending cases independently of %s',
    async (status, fullyReversed, applied) => {
      const row = { ...evidence, status, fullyReversed };
      const db = { $queryRaw: jest.fn() };
      const args = [db, buyer, 'test-order', 'test-settlement'] as const;
      for (const [cases, hasPendingCase] of [
        [['OPEN', 'APPLIED'], true],
        [['APPLIED', 'PROPOSED', 'REJECTED'], true],
        [['REJECTED', 'APPLIED'], false],
      ] as const) {
        db.$queryRaw.mockResolvedValue([{ ...row, cases }]);
        const expected = {
          status: applied,
          hasPendingCase,
          matchedGrossPoints: 4_294_967_301n,
          frozenMatchedGrossPoints: 2_147_483_647n,
          unattributedGrossPoints: 2_147_483_654n,
          affectedMemberCount: 2,
          ...noReservationIssues,
          outstandingFrozenGrantCount: 1,
          knownOutstandingFrozenPoints: 0n,
          missingOutstandingReservationDetailCount: 1,
        };
        await expect(
          runWithContext(principal, () => readPurchaseReversalSummary(...args)),
        ).resolves.toStrictEqual(expected);
        await expect(
          runWithContext(principal, () => readPurchaseReversalRuleBreakdown(...args)),
        ).resolves.toMatchObject(expected);
      }
      expect(db.$queryRaw).toHaveBeenCalledTimes(6);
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

describe('exact purchase reversal case', () => {
  const reference = { reversalId, orderId: order, settlementId: settlement, status: 'OPEN' };

  it('rejects invalid keys and tenant overrides before SQL', async () => {
    const db = { $queryRaw: jest.fn() };
    await runWithContext(principal, async () => {
      for (const key of [
        '',
        order,
        settlement,
        'SRV_invalid',
        reversalId + ' ',
        reversalId.toLowerCase(),
      ]) {
        await expect(readPurchaseReversalCase(db, buyer, key)).resolves.toBeNull();
      }
      await expect(readPurchaseReversalCase(db, 'test-foreign', reversalId)).resolves.toBeNull();
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(['OPEN', 'PROPOSED', 'APPLIED'])(
    'projects only the %s case reference on replay',
    async (status) => {
      const expected = { ...reference, status };
      const row = Object.freeze({
        ...expected,
        grossMinor: 123n,
        reason: 'private',
        userId: 'private',
      });
      const db = { $queryRaw: jest.fn().mockResolvedValue([row]) };
      await runWithContext(principal, async () => {
        await expect(readPurchaseReversalCase(db, buyer, reversalId)).resolves.toStrictEqual(
          expected,
        );
        await expect(readPurchaseReversalCase(db, buyer, reversalId)).resolves.toStrictEqual(
          expected,
        );
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    },
  );

  it('withholds absent, ambiguous or inconsistent references and propagates outages', async () => {
    const db = { $queryRaw: jest.fn() };
    await runWithContext(principal, async () => {
      for (const rows of [
        [],
        [reference, reference],
        [{ ...reference, reversalId: `SRV_${'4'.repeat(26)}` }],
        [{ ...reference, orderId: settlement }],
        [{ ...reference, settlementId: order }],
        [{ ...reference, status: 'REJECTED' }],
        [{ ...reference, status: 'PARTIALLY_APPLIED' }],
      ]) {
        db.$queryRaw.mockResolvedValueOnce(rows);
        await expect(readPurchaseReversalCase(db, buyer, reversalId)).resolves.toBeNull();
      }
      db.$queryRaw.mockRejectedValueOnce(new Error('unavailable'));
      await expect(readPurchaseReversalCase(db, buyer, reversalId)).rejects.toThrow('unavailable');
    });
  });
});

describe('internal purchase reversal worklist', () => {
  it.each([
    { flag: { postedGrantsOnly: true }, invalid: { postedGrantsOnly: 'false' } },
    { flag: { proposedOnly: true }, invalid: { proposedOnly: 'false' } },
  ])('accepts strict $flag only for pending settlement discovery', async ({ flag, invalid }) => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([]) };
    const query = { limit: 1, ...flag };
    await runWithContext(principal, async () => {
      await expect(
        // @ts-expect-error A string must not silently enable or disable this filter.
        readPurchaseReversalWorklist(db, buyer, invalid),
      ).resolves.toBeNull();
      await expect(readAppliedPurchaseReversals(db, buyer, query)).resolves.toBeNull();
      for (const cases of caseReaders) {
        await expect(cases(db, buyer, order, settlement, query)).resolves.toBeNull();
      }
      expect(db.$queryRaw).not.toHaveBeenCalled();
      await expect(readPurchaseReversalWorklist(db, buyer, query)).resolves.toStrictEqual({
        items: [],
      });
      await expect(
        readPurchaseReversalWorklist(db, buyer, { postedGrantsOnly: false, proposedOnly: false }),
      ).resolves.toStrictEqual({ items: [] });
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    });
  });

  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { cursor: '' },
    { cursor: 'ORD_invalid' },
    { limit: 1, organizationId: 'test-foreign' },
  ])('rejects invalid page inputs before reading (case %#)', async (query) => {
    const db = { $queryRaw: jest.fn() };
    for (const cases of caseReaders) {
      await expect(
        runWithContext(principal, async () => cases(db, buyer, order, settlement, query)),
      ).resolves.toBeNull();
    }
    for (const list of lists) {
      await expect(runWithContext(principal, () => list(db, buyer, query))).resolves.toBeNull();
    }
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('requires both identifiers and rejects settlement cursors before reading cases', async () => {
    const db = { $queryRaw: jest.fn() };
    await runWithContext(principal, async () => {
      for (const cases of caseReaders) {
        await expect(cases(db, buyer, '', settlement)).resolves.toBeNull();
        await expect(cases(db, buyer, order, '')).resolves.toBeNull();
        await expect(
          cases(db, buyer, order, settlement, { cursor: settlement }),
        ).resolves.toBeNull();
      }
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns only pending IDs and statuses and never masks missing or unavailable evidence', async () => {
    const open = { reversalId: `SRV_${'1'.repeat(26)}`, status: 'OPEN' };
    const proposed = { reversalId: `SRV_${'2'.repeat(26)}`, status: 'PROPOSED' };
    const db = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ ...open, reason: 'private' }, proposed])
        .mockResolvedValueOnce([{ ...proposed, grossMinor: 5n, userId: 'private' }])
        .mockResolvedValueOnce([{ reversalId: null, status: null }])
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('unavailable')),
    };
    await runWithContext(principal, async () => {
      const read = (cursor?: string) =>
        readPendingPurchaseReversalCases(db, buyer, order, settlement, { limit: 1, cursor });
      await expect(read()).resolves.toStrictEqual({ items: [open], nextCursor: open.reversalId });
      await expect(read(open.reversalId)).resolves.toStrictEqual({ items: [proposed] });
      await expect(read(proposed.reversalId)).resolves.toStrictEqual({ items: [] });
      await expect(read()).resolves.toBeNull();
      await expect(read()).rejects.toThrow('unavailable');
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(5);
  });

  it('projects only exact case amounts and distinguishes exhaustion from missing evidence', async () => {
    const a = {
      reversalId: `SRV_${'1'.repeat(26)}`,
      grossMinor: 9007199254740993n,
      commissionMinor: 1n,
      netMinor: 9007199254740992n,
    };
    const b = {
      reversalId: `SRV_${'2'.repeat(26)}`,
      grossMinor: 2n,
      commissionMinor: 0n,
      netMinor: 2n,
    };
    const db = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ ...a, userId: 'private', journalId: 'private' }, b])
        .mockResolvedValueOnce([b])
        .mockResolvedValueOnce([{ reversalId: null }])
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('unavailable')),
    };
    await runWithContext(principal, async () => {
      const read = (cursor?: string) =>
        readAppliedPurchaseReversalCases(db, buyer, order, settlement, { limit: 1, cursor });
      await expect(read()).resolves.toStrictEqual({ items: [a], nextCursor: a.reversalId });
      await expect(read(a.reversalId)).resolves.toStrictEqual({ items: [b] });
      await expect(read(b.reversalId)).resolves.toStrictEqual({ items: [] });
      await expect(read()).resolves.toBeNull();
      await expect(read()).rejects.toThrow('unavailable');
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(5);
  });

  it('pages applied settlements with and without pending cases', async () => {
    const partial = {
      settlementId: `STL_${'1'.repeat(26)}`,
      orderId: `ORD_${'1'.repeat(26)}`,
      status: 'PARTIALLY_APPLIED',
      hasPendingCase: true,
    };
    const full = {
      settlementId: `STL_${'2'.repeat(26)}`,
      orderId: `ORD_${'2'.repeat(26)}`,
      status: 'APPLIED',
      hasPendingCase: false,
    };
    const db = {
      $queryRaw: jest.fn().mockResolvedValueOnce([partial, full]).mockResolvedValueOnce([full]),
    };
    await runWithContext(principal, async () => {
      const firstPage = await readAppliedPurchaseReversals(db, buyer, { limit: 1 });
      expect(firstPage).toStrictEqual({ items: [partial], nextCursor: partial.settlementId });
      await expect(
        readAppliedPurchaseReversals(db, buyer, { limit: 1, cursor: firstPage?.nextCursor }),
      ).resolves.toStrictEqual({ items: [full] });
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('uses the last returned settlement as cursor only when a further row exists', async () => {
    const rows = ['1', '2'].map((digit) => ({
      settlementId: `STL_${digit.repeat(26)}`,
      orderId: `ORD_${digit.repeat(26)}`,
      status: 'PENDING',
      openCaseCount: 2,
      proposedCaseCount: 1,
    }));
    const db = {
      $queryRaw: jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(1)),
    };
    await runWithContext(principal, async () => {
      const cursor = rows[0]!.settlementId;
      await expect(readPurchaseReversalWorklist(db, buyer, { limit: 1 })).resolves.toStrictEqual({
        items: [rows[0]],
        nextCursor: cursor,
      });
      await expect(
        readPurchaseReversalWorklist(db, buyer, { limit: 1, cursor }),
      ).resolves.toStrictEqual({
        items: [rows[1]],
      });
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('does not turn a failed read into an empty worklist', async () => {
    const db = { $queryRaw: jest.fn().mockRejectedValue(new Error('unavailable')) };
    for (const list of lists) {
      await expect(runWithContext(principal, () => list(db, buyer))).rejects.toThrow('unavailable');
    }
  });
});
