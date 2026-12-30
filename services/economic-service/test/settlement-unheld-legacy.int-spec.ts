import './legacy-settlement-profile.fixture';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  asActor,
  cleanup,
  fundWallet,
  newPrisma,
  readBalances,
  tenants,
  wire,
  type Wiring,
} from './helpers';

describe('historical unheld maintenance obligations on PostgreSQL (ADR-032)', () => {
  let prisma: PrismaService;
  let wiring: Wiring;
  const org = tenants();

  beforeAll(async () => {
    prisma = newPrisma();
    wiring = wire(prisma);
    await fundWallet(wiring, org.b, 0n);
  });

  afterAll(async () => {
    await cleanup(prisma, [org.b, org.c]);
    await prisma.stop();
  });

  it('settles an obligation that was never held, from the spendable balance', async () => {
    // The maintenance case (ADR-032): the work is done and the amount is owed,
    // so there is no escrow behind it and the payer pays from what they have.
    const payer = `${org.c}-NOHOLD`;
    const { walletId } = await fundWallet(wiring, payer, 4_000_000n);

    const obligation = await asActor({ organizationId: payer }, () =>
      prisma.transaction((tx) =>
        wiring.transactions.recordAuthorisedObligation(tx, {
          organizationId: payer,
          counterpartyOrganizationId: org.b,
          transactionType: 'MAINTENANCE_SERVICE',
          businessLine: 'MAINTENANCE',
          grossAmountMinor: 1_200_000n,
          currency: 'IRR',
          occurredAt: new Date(),
          sourceType: 'MAINTENANCE_REQUEST',
          sourceReference: `MNT_ITEST_${Date.now()}`,
          causationId: `EVT_ITEST_${Date.now()}`,
        }),
      ),
    );

    // Recorded, and nothing moved yet — that is the whole point of ADR-032.
    const beforeSettle = await readBalances(prisma, walletId);
    expect(beforeSettle.available).toBe(4_000_000n);
    expect(beforeSettle.pending).toBe(0n);

    const settlement = await asActor({ organizationId: payer }, () =>
      wiring.settlements.settle(obligation.id, 'USR-ITEST'),
    );

    expect(settlement.netAmountMinor).toBe(1_200_000n);

    const after = await readBalances(prisma, walletId);
    expect(after.available).toBe(2_800_000n);
    expect(after.pending).toBe(0n);

    await cleanup(prisma, [payer]);
  });

  it('refuses an unheld obligation the payer cannot afford, and changes nothing', async () => {
    const payer = `${org.c}-POOR`;
    const { walletId } = await fundWallet(wiring, payer, 100n);

    const obligation = await asActor({ organizationId: payer }, () =>
      prisma.transaction((tx) =>
        wiring.transactions.recordAuthorisedObligation(tx, {
          organizationId: payer,
          counterpartyOrganizationId: org.b,
          transactionType: 'MAINTENANCE_SERVICE',
          businessLine: 'MAINTENANCE',
          grossAmountMinor: 5_000_000n,
          currency: 'IRR',
          occurredAt: new Date(),
          sourceType: 'MAINTENANCE_REQUEST',
          sourceReference: `MNT_ITEST_POOR_${Date.now()}`,
          causationId: `EVT_ITEST_POOR_${Date.now()}`,
        }),
      ),
    );

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(obligation.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'INSUFFICIENT_BALANCE' }));

    // The obligation survives — it is still owed, and still visible in the
    // pending-settlement queue. That is the outcome ADR-032 chose over
    // dead-lettering an approval.
    const after = await asActor({ organizationId: payer }, () =>
      wiring.transactions.get(obligation.id),
    );
    expect(after.status).toBe('PENDING_SETTLEMENT');
    expect((await readBalances(prisma, walletId)).available).toBe(100n);

    await cleanup(prisma, [payer]);
  });
});
