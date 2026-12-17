import { MockPaymentProvider } from './mock.provider';
import { PaymentReconciler } from './payment-reconciler';
import type { ClaimedTask } from './payment-reconciliation.repository';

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
    status: held ? 'CAPTURED' : 'AUTHORIZED',
    failureReason: held ? 'REFUND_UNKNOWN' : 'CAPTURED_REFUND_UNKNOWN',
    walletId: 'sample-wallet',
    amountMinor: 2300n,
    currency: 'IRR',
  };
  const paymentIntent = {
    findUnique: async () => intent,
    findUniqueOrThrow: async () => intent,
    update: jest.fn(),
  };
  const prisma = {
    client: { paymentIntent },
    transaction: (run: (tx: unknown) => Promise<unknown>) => run({ paymentIntent }),
  };
  const payments = {
    lockIntent: async () => intent.status,
    returnDeclinedHold: jest.fn(),
    recordRefund: jest.fn(),
    recordFailure: jest.fn(),
  };
  const finish = jest.fn().mockResolvedValue(1);
  const tasks = {
    ownershipOf: () => ({ verify: async () => true, finish }),
    recordOutcome: jest.fn(),
    retryLater: jest.fn().mockResolvedValue(1),
  };
  const provider = new MockPaymentProvider();
  const ask = jest.spyOn(provider, 'getRefundStatus');
  const ledger = { enqueue: jest.fn() };
  const wallets = {
    lock: async () => [
      { id: intent.walletId, organizationId: task.organizationId, status: 'ACTIVE' },
    ],
    findActiveHold: async () => (held ? { reference: intent.id } : null),
  };
  const env = {
    ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS: 10,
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
  const reconcile = () => worker.reconcile(task);
  const unchanged = (): void => {
    expect(tasks.retryLater).toHaveBeenCalledWith(
      task,
      expect.stringMatching(/^PROVIDER_/),
      1,
      true,
    );
    for (const effect of [
      payments.returnDeclinedHold,
      payments.recordRefund,
      payments.recordFailure,
      paymentIntent.update,
      tasks.recordOutcome,
      finish,
      ledger.enqueue,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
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
    unchanged,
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
    expect(f.tasks.recordOutcome).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ attemptKey: f.attempt.idempotencyKey, outcome: 'REFUNDED' }),
    );
    expect(f.finish).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    { amountMinor: 2301n },
    { currency: 'USD' },
    { organizationId: 'other-organization' },
    { providerReference: 'new' },
    { idempotencyKey: 'new' },
    { simulated: false },
    { provider: 'other' },
  ])('checks the locked capture again after lookup %#', async (drift) => {
    const f = fixture(kind);
    f.ask.mockImplementationOnce(async () => {
      Object.assign(f.intent, drift);
      return { ...f.attempt, refund: 'REFUNDED', authoritative: true, simulated: true };
    });
    await expect(f.reconcile()).resolves.toBe('retried');
    f.unchanged();
  });

  it.each(['REFUNDED', 'DECLINED'] as const)('rejects unidentified %s evidence', async (refund) => {
    const f = fixture(kind);
    const reply = { refund, authoritative: true, simulated: true };
    f.ask.mockResolvedValueOnce(reply as Awaited<ReturnType<typeof f.provider.getRefundStatus>>);
    await expect(f.reconcile()).resolves.toBe('retried');
    f.unchanged();
  });

  it.each([{ provider: 'another' }, { simulated: false }, { providerReference: ' ' }])(
    'does not query an unverified capture %#',
    async (drift) => {
      const f = fixture(kind);
      Object.assign(f.intent, drift);
      await expect(f.reconcile()).resolves.toBe('retried');
      expect(f.ask).not.toHaveBeenCalled();
      f.unchanged();
    },
  );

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
    { refund: 'DECLINED', authoritative: false, simulated: true },
    { refund: 'DECLINED', authoritative: true, simulated: true, failureCode: 'ALREADY_REFUNDED' },
    { refund: 'REFUNDED', authoritative: true, simulated: false },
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
    f.unchanged();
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
    expect(f.tasks.recordOutcome).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ attemptKey, outcome: 'DECLINED' }),
    );
    expect(f.finish).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
  });
});
