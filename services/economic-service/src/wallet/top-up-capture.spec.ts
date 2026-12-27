import { createSystemContext, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { PaymentIntent } from '../generated/prisma';
import { MockPaymentProvider, MockPaymentProviderFixtureStore } from '../payment/mock.provider';
import {
  bindCaptureNotification,
  captureRequest,
  confirmsInterruptedCapture,
  markInterruptedCapture,
  verifyInterruptedCapture,
  type CaptureTarget,
} from './top-up-capture';

const env = { NODE_ENV: 'test', ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: 100 } as EconomicEnv;
const target: CaptureTarget = {
  source: 'initial',
  intentId: 'PAY_00000000000000000000000001',
  organizationId: 'org-a',
  walletId: 'wallet-a',
  ledgerAccountId: 'account-a',
  requestHash: 'a'.repeat(64),
  providerReference: 'mock_PAY_00000000000000000000000001',
  idempotencyKey: 'fixture-capture-1',
  amountMinor: 9_007_199_254_740_993n,
  currency: 'IRR',
};
const route = {
  organizationId: target.organizationId,
  providerReference: target.providerReference,
  paymentIntentId: target.intentId,
};
const intent: PaymentIntent = {
  ...route,
  id: target.intentId,
  walletId: target.walletId,
  provider: 'mock',
  simulated: true,
  idempotencyKey: target.idempotencyKey,
  amountMinor: target.amountMinor,
  currency: target.currency,
  requestHash: target.requestHash,
  status: 'AUTHORIZED',
  transactionId: null,
  createdBy: 'owner',
  createdByIssuer: 'issuer',
  createdBySubject: 'subject',
  correlationId: 'correlation',
  failureReason: null,
  createdAt: new Date(),
  authorizedAt: new Date(),
  capturedAt: null,
  failedAt: null,
  refundedAt: null,
};

async function authorize(provider: MockPaymentProvider): Promise<void> {
  const reply = await provider.authorize({
    organizationId: target.organizationId,
    paymentIntentId: target.intentId,
    idempotencyKey: target.idempotencyKey,
    amountMinor: target.amountMinor,
    currency: target.currency,
  });
  expect(reply).toMatchObject({
    outcome: 'AUTHORIZED',
    providerReference: target.providerReference,
  });
}

async function capture(provider: MockPaymentProvider): Promise<void> {
  const reply = await provider.capture(captureRequest(target));
  expect(reply).toMatchObject({ outcome: 'CAPTURED', simulated: true });
}

describe('evidence for an interrupted fixture top-up', () => {
  let store: MockPaymentProviderFixtureStore;
  let provider: MockPaymentProvider;
  beforeEach(async () => {
    store = new MockPaymentProviderFixtureStore();
    provider = new MockPaymentProvider(0, store);
    await authorize(provider);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('distinguishes an authorization and a normal capture from a lost reply across fixture clients', async () => {
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(false);
    await capture(provider);
    expect(await verifyInterruptedCapture(provider, env, target, intent)).toBe(false);
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(true);
    const observer = new MockPaymentProvider(0, store);
    expect(await verifyInterruptedCapture(observer, env, target, intent)).toBe(true);
    expect(
      await verifyInterruptedCapture(
        new MockPaymentProvider(0, new MockPaymentProviderFixtureStore()),
        env,
        target,
        intent,
      ),
    ).toBe(false);
  });

  it('never promotes an ordinary mock or a non-local environment to a trusted fixture', async () => {
    const ordinary = new MockPaymentProvider(0);
    await authorize(ordinary);
    await capture(ordinary);
    expect(markInterruptedCapture(ordinary, env, target, intent)).toBe(false);
    await capture(provider);
    expect(
      markInterruptedCapture(provider, { ...env, NODE_ENV: 'production' }, target, intent),
    ).toBe(false);
    expect(markInterruptedCapture(provider, env, target, { createdByIssuer: null })).toBe(false);
  });

  it.each([
    { organizationId: 'org-b' },
    { intentId: 'PAY_00000000000000000000000002' },
    { providerReference: target.providerReference + 'x' },
    { amountMinor: target.amountMinor - 1n },
    { currency: 'USD' },
    { idempotencyKey: target.idempotencyKey + '-other' },
    { requestHash: 'b'.repeat(64) },
    { walletId: 'wallet-b' },
    { ledgerAccountId: 'account-b' },
  ])('refuses to rebind a capture to different terms %p', async (different) => {
    await capture(provider);
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(true);
    const swapped = { ...target, ...different };
    expect(markInterruptedCapture(provider, env, swapped, intent)).toBe(false);
    expect(confirmsInterruptedCapture(provider, env, swapped, intent)).toBe(false);
    expect(confirmsInterruptedCapture(provider, env, target, intent)).toBe(true);
  });

  it.each([
    { createdBySubject: 'other-subject' },
    { createdByIssuer: 'other-issuer' },
    { createdBySubject: null },
    { authorizedAt: null },
    { capturedAt: new Date() },
    { refundedAt: new Date() },
    { failedAt: new Date() },
    { transactionId: 'other-posting' },
    { failureReason: 'CAPTURED_REFUND_UNKNOWN' },
    { failureReason: 'CAPTURED_NOT_CREDITED' },
  ])('fails closed on a changed owner or contradictory lifecycle %p', async (different) => {
    await capture(provider);
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(true);
    expect(confirmsInterruptedCapture(provider, env, target, { ...intent, ...different })).toBe(
      false,
    );
  });

  it('revokes evidence on refund and never accepts a stale positive status alone', async () => {
    await capture(provider);
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(true);
    await provider.refund({
      ...captureRequest(target),
      idempotencyKey: target.idempotencyKey + ':uncredited',
      reason: 'fixture refund',
    });
    const lookup = jest.spyOn(provider, 'getStatus').mockResolvedValue('CAPTURED');
    expect(await verifyInterruptedCapture(provider, env, target, intent)).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects unknown, unavailable and timed-out evidence without repeating a capture', async () => {
    await capture(provider);
    expect(markInterruptedCapture(provider, env, target, intent)).toBe(true);
    const repeat = jest.spyOn(provider, 'capture');
    jest.useFakeTimers();
    jest
      .spyOn(provider, 'getStatus')
      .mockResolvedValueOnce('UNKNOWN')
      .mockResolvedValueOnce('AUTHORIZED')
      .mockRejectedValueOnce(new Error('private provider message'))
      .mockImplementationOnce(() => new Promise<never>(() => {}));
    for (let i = 0; i < 3; i++)
      expect(await verifyInterruptedCapture(provider, env, target, intent)).toBe(false);
    const pending = verifyInterruptedCapture(provider, env, target, intent);
    await jest.advanceTimersByTimeAsync(env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS);
    expect(await pending).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(repeat).not.toHaveBeenCalled();
  });

  it('accepts only a tenant-bound local SYSTEM service route with no asserted outcome', () => {
    const context = createSystemContext({
      correlationId: 'local-callback',
      organizationId: target.organizationId,
    });
    const bind = (input: unknown = route) => bindCaptureNotification(input, provider, env);
    expect(runWithContext(context, () => bind())).toEqual(route);
    expect(() => runWithContext({ ...context, authType: 'USER' }, () => bind())).toThrow();
    expect(() => runWithContext({ ...context, roles: [] }, () => bind())).toThrow();
    expect(() => runWithContext({ ...context, organizationId: 'org-b' }, () => bind())).toThrow();
    for (const input of [
      { ...route, providerReference: route.providerReference + 'x' },
      { ...route, paymentIntentId: 'malformed' },
      { ...route, outcome: 'CAPTURED' },
      { ...route, amountMinor: '1' },
    ])
      expect(() => runWithContext(context, () => bind(input))).toThrow();
  });
});
