import { RastaError, createSystemContext, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import type { WalletRepository } from '../wallet/wallet.repository';
import { PaymentReconciliationController } from './payment-reconciliation.controller';
import { PaymentReconciliationOperator } from './payment-reconciliation.operator';
import type { PaymentReconciliationRepository } from './payment-reconciliation.repository';
import type { PaymentReconciler } from './payment-reconciler';
import type { PaymentService } from './payment.service';
import type { PaymentProvider } from './provider';

const organizationId = 'org-caller';
const id = 'intent-sample';
const resolutionId = 'resolution-sample';
const intent = { id, organizationId };
const resolution = { id: resolutionId, paymentIntentId: id, organizationId };
const routes = ['requeue', 'propose', 'approve', 'reject'] as const;
const states = ['fresh', 'conflicting', 'retained'] as const;
const reason = 'sample operator decision';
const key = 'sample-reconciliation-key';

// Match just the predicates the real operator supplied. Dropping a tenant or
// parent predicate would make the foreign or mismatched row visible.
function lookup(row: Record<string, string> | null) {
  return jest.fn(async ({ where }: { where: Record<string, string> }) =>
    row && Object.entries(where).every(([field, value]) => row[field] === value)
      ? { id: row.id }
      : null,
  );
}

function fixture(
  route: (typeof routes)[number],
  state: (typeof states)[number],
  intentRow: typeof intent | null = intent,
  resolutionRow: typeof resolution | null = resolution,
) {
  const readIntent = lookup(intentRow);
  const readResolution = lookup(resolutionRow);
  const client = {
    paymentIntent: { findFirst: readIntent },
    paymentReconciliationResolution: { findFirst: readResolution },
  };
  const transaction = jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client));
  const prisma = { client, transaction } as unknown as PrismaService;
  const env = {
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: ['SYSTEM_ADMIN'],
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES: true,
  } as EconomicEnv;
  const lockIntent = jest.fn().mockResolvedValue(undefined);
  const operator = new PaymentReconciliationOperator(
    prisma,
    { lockIntent } as unknown as PaymentService,
    {} as PaymentReconciler,
    {} as PaymentReconciliationRepository,
    {} as WalletRepository,
    {} as LedgerService,
    {} as PaymentProvider,
    env,
  );
  const store = new IdempotencyStore(prisma, env);
  const run = jest.spyOn(store, 'run');
  const claim = jest.spyOn(store, 'claim');
  const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
  if (state === 'fresh') claim.mockResolvedValue({ kind: 'PROCEED', token: 'sample-claim' });
  else if (state === 'conflicting') claim.mockRejectedValue(RastaError.idempotencyKeyReused());
  else claim.mockResolvedValue({ kind: 'REPLAY', status: 200, body: { id: 'sample-stored' } });

  const controller = new PaymentReconciliationController(operator, store);
  const request = (role: 'SYSTEM_ADMIN' | 'UNION_ADMIN' = 'SYSTEM_ADMIN'): Promise<unknown> =>
    runWithContext(
      createSystemContext({
        correlationId: 'sample-reconciliation',
        authType: 'USER',
        roles: [role],
        userId: 'user-sample',
        platformUserId: true,
        issuer: 'https://issuer.test',
        subject: 'sample-subject',
        organizationId,
        organizationIds: [organizationId],
      }),
      async () => {
        if (route === 'requeue') return controller.requeue(id, key, { reason });
        if (route === 'propose') {
          return controller.propose(id, key, {
            reason,
            evidenceReference: 'sample-evidence',
            providerOutcome: 'NOT_REACHED',
          });
        }
        return controller[route](id, resolutionId, key, { reason });
      },
    );

  function expectNoStoreAccess(): void {
    expect(run).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  }
  return { request, readIntent, readResolution, lockIntent, claim, release, expectNoStoreAccess };
}

describe.each(routes)('%s reconciliation target authorization', (route) => {
  const decision = route === 'approve' || route === 'reject';

  describe.each(states)('%s key', (state) => {
    it.each([
      { target: 'missing', row: null },
      { target: 'foreign', row: { ...intent, organizationId: 'org-other' } },
    ])('conceals a $target intent before key access', async ({ row }) => {
      const test = fixture(route, state, row);
      await expect(test.request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(test.readIntent).toHaveBeenCalledWith({ where: intent, select: { id: true } });
      expect(test.readResolution).not.toHaveBeenCalled();
      test.expectNoStoreAccess();
    });

    if (decision) {
      it.each([
        { target: 'missing', row: null },
        { target: 'foreign', row: { ...resolution, organizationId: 'org-other' } },
        { target: 'mismatched', row: { ...resolution, paymentIntentId: 'intent-other' } },
      ])('conceals a $target resolution before key access', async ({ row }) => {
        const test = fixture(route, state, intent, row);
        await expect(test.request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(test.readResolution).toHaveBeenCalledWith({
          where: resolution,
          select: { id: true },
        });
        test.expectNoStoreAccess();
      });
    }
  });

  it('refuses an unconfigured resolver before any lookup', async () => {
    const test = fixture(route, 'retained');
    await expect(test.request('UNION_ADMIN')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(test.readIntent).not.toHaveBeenCalled();
    expect(test.readResolution).not.toHaveBeenCalled();
    test.expectNoStoreAccess();
  });

  it('reports a key conflict for an authorized target', async () => {
    const { request, claim } = fixture(route, 'conflicting');
    await expect(request()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('rechecks the target before returning a retained answer', async () => {
    const { request, readIntent, readResolution, claim, release } = fixture(route, 'retained');
    const read = decision ? readResolution : readIntent;
    read.mockResolvedValueOnce({ id: decision ? resolutionId : id }).mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
  });

  it('still checks the intent under lock and releases a fresh claim on loss', async () => {
    const { request, lockIntent, claim, release } = fixture(route, 'fresh');
    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(lockIntent).toHaveBeenCalledWith(expect.anything(), id, organizationId);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
