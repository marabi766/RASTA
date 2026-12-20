import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { ECONOMIC_EVENTS } from '../events/events';
import type { LockedWallet } from '../wallet/wallet.repository';
import { REFUND_HOLD_REFERENCE_TYPE } from '../wallet/wallet.service';
import { MockPaymentProvider } from './mock.provider';
import { PaymentReconciler } from './payment-reconciler';
import { PAYMENT_RECONCILER, type ClaimedTask } from './payment-reconciliation.repository';

const MAX_ATTEMPTS = 10;

function fixture(kind: ClaimedTask['kind']) {
  const held = kind === 'REFUND';
  const task: ClaimedTask = {
    kind,
    id: 'sample-task',
    paymentIntentId: 'sample-intent',
    organizationId: 'sample-organization',
    attempts: 0,
    createdAt: new Date(),
    correlationId: 'sample-correlation',
    leaseToken: 'sample-lease',
  };
  const intent = {
    id: task.paymentIntentId,
    organizationId: task.organizationId,
    provider: 'mock',
    simulated: true,
    providerReference: 'mock_sample-intent',
    idempotencyKey: 'sample-key',
    transactionId: 'sample-transaction',
    status: held ? 'CAPTURED' : 'AUTHORIZED',
    failureReason: held ? 'REFUND_UNKNOWN' : 'CAPTURED_REFUND_UNKNOWN',
    walletId: 'sample-wallet',
    amountMinor: 2300n,
    currency: 'IRR',
  };
  const paymentIntent = {
    findUnique: jest.fn().mockResolvedValue(intent),
    findUniqueOrThrow: async () => intent,
    update: jest.fn(),
  };
  const wallet = {
    id: intent.walletId,
    organizationId: task.organizationId,
    currency: intent.currency,
  };
  const locked: LockedWallet = {
    ...wallet,
    status: 'ACTIVE',
    ledgerAccountId: 'sample-account',
    ledgerBalanceMinor: held ? intent.amountMinor : 0n,
    pendingBalanceMinor: held ? intent.amountMinor : 0n,
    availableBalanceMinor: 0n,
  };
  const hold = {
    id: 'sample-hold',
    status: 'ACTIVE',
    referenceType: REFUND_HOLD_REFERENCE_TYPE,
    reference: intent.id,
    walletId: wallet.id,
    organizationId: wallet.organizationId,
    currency: wallet.currency,
    amountMinor: intent.amountMinor,
  };
  const tx = { paymentIntent };
  const prisma = {
    client: { paymentIntent, wallet: { findUnique: jest.fn().mockResolvedValue(wallet) } },
    transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  };
  const payments = {
    lockIntent: async () => intent.status,
    returnDeclinedHold: jest.fn(),
    recordRefund: jest.fn(),
    recordFailure: jest.fn(),
  };
  const finish = jest.fn().mockResolvedValue(1);
  const escalate = jest.fn().mockResolvedValue(1);
  const tasks = {
    ownershipOf: () => ({ verify: async () => true, finish, escalate }),
    recordOutcome: jest.fn(),
    retryLater: jest.fn().mockResolvedValue(1),
  };
  const provider = new MockPaymentProvider();
  const ask = jest.spyOn(provider, 'getRefundStatus');
  const ledger = { enqueue: jest.fn() };
  const wallets = {
    lock: jest.fn().mockResolvedValue([locked]),
    findActiveHold: jest.fn().mockResolvedValue(held ? hold : null),
  };
  const env = {
    ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS: MAX_ATTEMPTS,
    ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS: 1,
    ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS: 1,
    ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS: 10,
  };
  const worker = new PaymentReconciler(
    ...([
      prisma,
      payments,
      tasks,
      provider,
      ledger,
      wallets,
      env,
    ] as unknown as ConstructorParameters<typeof PaymentReconciler>),
  );
  const reconcile = (organizationId = task.organizationId) =>
    runWithContext(createSystemContext({ correlationId: task.correlationId, organizationId }), () =>
      worker.reconcile(task),
    );
  const noSettlement = (): void => {
    for (const effect of [
      payments.returnDeclinedHold,
      payments.recordRefund,
      payments.recordFailure,
      paymentIntent.update,
      tasks.recordOutcome,
      finish,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  const retried = (reason: string): void => {
    noSettlement();
    expect(tasks.retryLater).toHaveBeenCalledTimes(1);
    expect(tasks.retryLater).toHaveBeenCalledWith(task, reason, 1, true);
    expect(escalate).not.toHaveBeenCalled();
    expect(ledger.enqueue).not.toHaveBeenCalled();
  };
  const eventTerms = {
    paymentIntentId: intent.id,
    organizationId: task.organizationId,
    walletId: intent.walletId,
    kind,
    marker: intent.failureReason,
    amountMinor: '2300',
    currency: 'IRR',
  };
  const escalated = (reason: string, countAttempt = false): void => {
    noSettlement();
    expect(tasks.retryLater).not.toHaveBeenCalled();
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(escalate).toHaveBeenCalledWith(tx, reason, countAttempt);
    expect(ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(ledger.enqueue).toHaveBeenCalledWith(tx, {
      eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_ESCALATED,
      aggregateId: task.paymentIntentId,
      organizationId: task.organizationId,
      payload: {
        ...eventTerms,
        provider: expect.any(String),
        simulated: expect.any(Boolean),
        lastOutcome: reason,
        attempts: task.attempts + Number(countAttempt),
        escalatedAt: expect.any(String),
      },
    });
  };
  const resolved = (outcome: 'REFUNDED' | 'DECLINED', resolution: string): void => {
    expect(escalate).not.toHaveBeenCalled();
    expect(tasks.recordOutcome).toHaveBeenCalledTimes(1);
    expect(tasks.recordOutcome).toHaveBeenCalledWith(tx, {
      organizationId: task.organizationId,
      paymentIntentId: task.paymentIntentId,
      kind,
      attemptKey: attempt.idempotencyKey,
      outcome,
      providerReference: null,
    });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(tx, resolution, PAYMENT_RECONCILER);
    expect(ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(ledger.enqueue).toHaveBeenCalledWith(tx, {
      eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_RESOLVED,
      aggregateId: task.paymentIntentId,
      organizationId: task.organizationId,
      payload: {
        ...eventTerms,
        provider: 'mock',
        simulated: true,
        providerRefund: outcome,
        resolution,
        resolvedBy: PAYMENT_RECONCILER,
        attempts: task.attempts,
        resolvedAt: expect.any(String),
      },
    });
  };
  const attempt = {
    amountMinor: intent.amountMinor,
    currency: intent.currency,
    paymentIntentId: intent.id,
    providerReference: intent.providerReference,
    idempotencyKey: held ? 'sample-key:refund' : 'sample-key:uncredited',
  };
  return {
    intent,
    attempt,
    provider,
    ask,
    reconcile,
    task,
    tx,
    wallet,
    locked,
    wallets,
    hold,
    escalate,
    escalated,
    retried,
    noSettlement,
    resolved,
    payments,
    paymentIntent,
    tasks,
    finish,
    ledger,
  };
}

describe.each(['REFUND', 'UNCREDITED_REFUND'] as const)('%s reconciliation', (kind) => {
  it('applies the mock provider’s stored refund for this exact attempt', async () => {
    const f = fixture(kind);
    const capture = { ...f.attempt, idempotencyKey: f.intent.idempotencyKey };
    await f.provider.authorize({ ...capture, organizationId: f.intent.organizationId });
    await f.provider.capture(capture);
    await f.provider.refund({ ...f.attempt, reason: 'sample refund' });
    const held = kind === 'REFUND';
    await expect(f.reconcile()).resolves.toBe(held ? 'resolved_refunded' : 'resolved_uncredited');
    expect(f.payments.recordRefund).toHaveBeenCalledTimes(Number(held));
    expect(f.payments.recordFailure).toHaveBeenCalledTimes(Number(!held));
    expect(f.payments.returnDeclinedHold).not.toHaveBeenCalled();
    expect(f.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.tasks.retryLater).not.toHaveBeenCalled();
    expect(f.ask).toHaveBeenCalledWith(f.attempt);
    expect(f.wallets.lock).toHaveBeenCalledWith(f.tx, [f.wallet.id], f.task.organizationId);
    expect(f.wallets.findActiveHold).toHaveBeenCalledWith(f.tx, {
      walletId: f.wallet.id,
      organizationId: f.task.organizationId,
      reference: f.intent.id,
      referenceType: REFUND_HOLD_REFERENCE_TYPE,
    });
    if (held) {
      expect(f.payments.recordRefund).toHaveBeenCalledWith(
        f.tx,
        f.intent,
        f.locked,
        PAYMENT_RECONCILER,
        expect.any(String),
        undefined,
        f.hold.id,
      );
    } else {
      expect(f.payments.recordFailure).toHaveBeenCalledWith(
        f.tx,
        f.intent,
        f.locked,
        'CAPTURED_REFUND_UNKNOWN',
        'CAPTURE_NOT_CREDITED',
      );
    }
    f.resolved('REFUNDED', held ? 'REFUNDED' : 'UNCREDITED_REFUNDED');
  });

  it('rejects a claim outside the active tenant before reading the intent', async () => {
    const f = fixture(kind);
    await expect(f.reconcile('other-organization')).resolves.toBe('lost_lease');
    expect(f.paymentIntent.findUnique).not.toHaveBeenCalled();
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.escalate).not.toHaveBeenCalled();
    expect(f.tasks.retryLater).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
    f.noSettlement();
  });

  it('rejects another tenant’s wallet before asking the provider', async () => {
    const f = fixture(kind);
    f.wallet.organizationId = 'other-organization';
    await expect(f.reconcile()).resolves.toBe('escalated');
    expect(f.ask).not.toHaveBeenCalled();
    f.escalated('WALLET_MISMATCH');
  });

  it('checks the locked wallet currency before applying a refund', async () => {
    const f = fixture(kind);
    f.locked.currency = 'USD';
    f.ask.mockResolvedValueOnce({
      ...f.attempt,
      refund: 'REFUNDED',
      authoritative: true,
      simulated: true,
    });
    await expect(f.reconcile()).resolves.toBe('escalated');
    expect(f.ask).toHaveBeenCalledWith(f.attempt);
    f.escalated('WALLET_MISMATCH');
  });

  it.each([
    [{ amountMinor: 2301n }, 'INTENT_MISMATCH'],
    [{ currency: 'USD' }, 'INTENT_MISMATCH'],
    [{ organizationId: 'other-organization' }, 'INTENT_MISMATCH'],
    [{ providerReference: 'new' }, 'INTENT_MISMATCH'],
    [{ idempotencyKey: 'new' }, 'INTENT_MISMATCH'],
    [{ walletId: 'other-wallet' }, 'INTENT_MISMATCH'],
    [{ transactionId: 'other-transaction' }, 'INTENT_MISMATCH'],
    [{ simulated: false }, 'PROVIDER_MISMATCH'],
    [{ provider: 'other' }, 'PROVIDER_MISMATCH'],
  ] as const)('checks the locked capture again after lookup %#', async (drift, reason) => {
    const f = fixture(kind);
    f.ask.mockImplementationOnce(async () => {
      Object.assign(f.intent, drift);
      return { ...f.attempt, refund: 'REFUNDED', authoritative: true, simulated: true };
    });
    await expect(f.reconcile()).resolves.toBe('escalated');
    expect(f.ask).toHaveBeenCalledWith(f.attempt);
    f.escalated(reason);
  });

  it.each(['REFUNDED', 'DECLINED'] as const)('rejects unidentified %s evidence', async (refund) => {
    const f = fixture(kind);
    const reply = { refund, authoritative: true, simulated: true };
    f.ask.mockResolvedValueOnce(reply as Awaited<ReturnType<typeof f.provider.getRefundStatus>>);
    await expect(f.reconcile()).resolves.toBe('escalated');
    f.escalated('PROVIDER_MISMATCH');
  });

  it.each([
    [{ provider: 'another' }, 'PROVIDER_MISMATCH'],
    [{ simulated: false }, 'PROVIDER_MISMATCH'],
    [{ providerReference: ' ' }, 'INTENT_MISMATCH'],
  ] as const)('does not query an unverified capture %#', async (drift, reason) => {
    const f = fixture(kind);
    Object.assign(f.intent, drift);
    await expect(f.reconcile()).resolves.toBe('escalated');
    expect(f.ask).not.toHaveBeenCalled();
    f.escalated(reason);
  });

  it.each([
    { refund: 'REFUNDED', authoritative: true, simulated: true, amountMinor: 2301n },
    { refund: 'REFUNDED', authoritative: true, simulated: true, currency: 'USD' },
    { refund: 'DECLINED', authoritative: true, simulated: true, amountMinor: 2301n },
    { refund: 'DECLINED', authoritative: true, simulated: true, currency: 'USD' },
    { refund: 'REFUNDED', authoritative: true, simulated: true, paymentIntentId: 'other' },
    { refund: 'DECLINED', authoritative: true, simulated: true, providerReference: 'other' },
    {
      refund: 'DECLINED',
      authoritative: true,
      simulated: true,
      idempotencyKey: kind === 'REFUND' ? 'sample-key:uncredited' : 'sample-key:refund',
    },
    { refund: 'DECLINED', authoritative: true, simulated: true, failureCode: 'ALREADY_REFUNDED' },
    { refund: 'REFUNDED', authoritative: true, simulated: false },
  ] as const)('escalates inconsistent provider evidence %#', async (reply) => {
    const f = fixture(kind);
    f.ask.mockResolvedValueOnce({ ...f.attempt, ...reply });
    await expect(f.reconcile()).resolves.toBe('escalated');
    expect(f.ask).toHaveBeenCalledWith(f.attempt);
    f.escalated('PROVIDER_MISMATCH');
  });

  it('does not publish an escalation after losing ownership', async () => {
    const f = fixture(kind);
    f.escalate.mockResolvedValueOnce(0);
    f.intent.providerReference = ' ';
    await expect(f.reconcile()).resolves.toBe('lost_lease');
    expect(f.escalate).toHaveBeenCalledWith(f.tx, 'INTENT_MISMATCH', false);
    expect(f.tasks.retryLater).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
    f.noSettlement();
  });

  it('escalates an unreachable provider at the attempt limit', async () => {
    const f = fixture(kind);
    f.task.attempts = MAX_ATTEMPTS - 1;
    f.ask.mockRejectedValueOnce(new Error('sample timeout'));
    await expect(f.reconcile()).resolves.toBe('escalated');
    f.escalated('PROVIDER_UNREACHABLE', true);
  });

  it.each([
    { refund: 'DECLINED', authoritative: false, simulated: true },
    { refund: 'REFUNDED', authoritative: false, simulated: true },
    { refund: 'UNKNOWN', authoritative: false, simulated: true },
    { refund: 'NOT_FOUND', authoritative: true, simulated: true },
  ] as const)('leaves the attempt open until a verified refusal arrives %#', async (reply) => {
    const f = fixture(kind);
    const held = kind === 'REFUND';
    f.ask.mockResolvedValueOnce({ ...f.attempt, ...reply }).mockResolvedValueOnce({
      ...f.attempt,
      refund: 'DECLINED',
      authoritative: true,
      simulated: true,
      failureCode: 'NOT_PERMITTED',
    });
    await expect(f.reconcile()).resolves.toBe('retried');
    f.retried(
      reply.refund === 'NOT_FOUND' ? 'PROVIDER_NOT_FOUND_UNCERTAIN' : 'PROVIDER_OUTCOME_UNKNOWN',
    );
    const attemptKey = held ? 'sample-key:refund' : 'sample-key:uncredited';
    await expect(f.reconcile()).resolves.toBe(held ? 'resolved_declined' : 'resolved_uncredited');
    for (const [query] of f.ask.mock.calls) {
      expect(query).toEqual({
        amountMinor: f.intent.amountMinor,
        currency: f.intent.currency,
        paymentIntentId: f.intent.id,
        providerReference: f.intent.providerReference,
        idempotencyKey: attemptKey,
      });
    }
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.payments.returnDeclinedHold).toHaveBeenCalledTimes(Number(held));
    expect(f.paymentIntent.update).toHaveBeenCalledTimes(Number(!held));
    if (!held)
      expect(f.paymentIntent.update).toHaveBeenCalledWith({
        where: { id: f.intent.id, organizationId: f.intent.organizationId },
        data: { failureReason: 'CAPTURED_NOT_CREDITED' },
      });
    if (held) {
      expect(f.payments.returnDeclinedHold).toHaveBeenCalledWith(
        f.tx,
        f.intent,
        f.locked,
        PAYMENT_RECONCILER,
        'DECLINED',
        f.hold.id,
      );
    }
    expect(f.payments.recordRefund).not.toHaveBeenCalled();
    expect(f.payments.recordFailure).not.toHaveBeenCalled();
    expect(f.tasks.retryLater).toHaveBeenCalledTimes(1);
    f.resolved('DECLINED', held ? 'REFUND_DECLINED' : 'UNCREDITED_DECLINED');
  });
});

it.each([{ amountMinor: 2301n }, { organizationId: 'other-organization' }, { currency: 'USD' }])(
  'keeps a mismatched refund hold untouched %#',
  async (drift) => {
    const f = fixture('REFUND');
    Object.assign(f.hold, drift);
    f.ask.mockResolvedValueOnce({
      ...f.attempt,
      refund: 'REFUNDED',
      authoritative: true,
      simulated: true,
    });
    await expect(f.reconcile()).resolves.toBe('retried');
    f.retried('APPLY_FAILED');
  },
);
