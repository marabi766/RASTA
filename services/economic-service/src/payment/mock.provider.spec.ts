import {
  ALREADY_REFUNDED,
  MOCK_DIRECTIVE_CODES,
  MockPaymentProvider,
  UNSUPPORTED,
  mockReferenceWithDirective,
} from './mock.provider';
import { failureCodeFrom } from './payment.service';
import type { RefundStatusQuery } from './provider';
import { matchesRefundAttempt, refundResultSchema, refundStatusSchema } from './refund-evidence';

describe('failureCodeFrom — what a provider code may become in storage, events and logs', () => {
  it('keeps a code-shaped value', () => {
    expect(failureCodeFrom('INSUFFICIENT_FUNDS', 'X')).toBe('INSUFFICIENT_FUNDS');
  });

  it.each([undefined, '', '4111111111111111', 'CARD4111', 'lower_case', 'WITH SPACE'])(
    'replaces anything else with the fallback: %s',
    (code) => {
      expect(failureCodeFrom(code, 'PROVIDER_DECLINED')).toBe('PROVIDER_DECLINED');
    },
  );
});

/**
 * The simulated payment provider (ADR-024).
 *
 * Two properties are being asserted, and both are requirements rather than
 * conveniences:
 *
 *   **It always says it is simulated.** ADR-024 forbids any claim of a real
 *   bank connection, and a result indistinguishable from a real payment *is*
 *   such a claim.
 *
 *   **Failure is provoked, never random.** A provider that failed one call in
 *   twenty would land its failure on a different test each run and prove
 *   nothing. The request asks for the failure, so the compensation paths are
 *   reachable deterministically.
 */

let provider: MockPaymentProvider;
beforeEach(() => {
  provider = new MockPaymentProvider();
});

const authorizeRequest = {
  paymentIntentId: 'PAY_1',
  organizationId: 'ORG-A',
  amountMinor: 10_000_000n,
  currency: 'IRR',
  idempotencyKey: 'idem-key-0001',
};

describe('disclosure', () => {
  it('names itself and admits it is simulated', () => {
    expect(provider.name).toBe('mock');
    expect(provider.simulated).toBe(true);
  });

  it('marks every result simulated, on every path', async () => {
    const authorized = await provider.authorize(authorizeRequest);
    const captured = await provider.capture({
      paymentIntentId: 'PAY_1',
      providerReference: authorized.providerReference,
      amountMinor: 10_000_000n,
      currency: 'IRR',
      idempotencyKey: 'idem-key-0001',
    });
    const failed = await provider.authorize({
      ...authorizeRequest,
      paymentIntentId: 'PAY_2',
      idempotencyKey: 'idem-key-0002',
      instrument: 'fail:INSUFFICIENT_FUNDS',
    });

    expect(authorized.simulated).toBe(true);
    expect(captured.simulated).toBe(true);
    expect(failed.simulated).toBe(true);
  });
});

describe('authorize', () => {
  it('keeps a decline binding even when the directive is removed or the reference changes', async () => {
    const request = { ...authorizeRequest, instrument: 'fail:INSUFFICIENT_FUNDS' };
    const declined = await provider.authorize(request);
    expect(declined).toEqual({
      outcome: 'FAILED',
      failureCode: 'INSUFFICIENT_FUNDS',
      providerReference: 'mock_PAY_1',
      simulated: true,
    });
    const error = { code: 'INTERNAL_ERROR' };
    await expect(provider.authorize(authorizeRequest)).rejects.toMatchObject(error);
    const instrument = 'fail-refund:NOT_PERMITTED';
    const alternate = mockReferenceWithDirective(request.paymentIntentId, instrument);
    await expect(provider.authorize({ ...request, instrument })).rejects.toMatchObject(error);
    for (const providerReference of [declined.providerReference, alternate]) {
      await expect(
        provider.capture({ ...authorizeRequest, providerReference }),
      ).rejects.toMatchObject(error);
    }
    expect(await provider.authorize(request)).toEqual(declined);
    expect(await provider.getStatus(declined.providerReference)).toBe('FAILED');
    expect(await provider.getStatus(alternate)).toBe('UNKNOWN');
  });

  it.each([
    { organizationId: 'ORG-B' },
    { paymentIntentId: 'PAY_2' },
    { idempotencyKey: 'different-key' },
    { instrument: 'tok_other' },
    { instrument: 'fail-capture:ISSUER_TIMEOUT' },
    { amountMinor: 9_007_199_254_740_992n },
    { currency: 'USD' },
  ])('rejects changed authorization terms %# without replacing the original', async (change) => {
    const request = {
      ...authorizeRequest,
      instrument: 'tok_sample',
      amountMinor: 9_007_199_254_740_993n,
    };
    const first = await provider.authorize(request);
    await expect(provider.authorize({ ...request, ...change })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(await provider.authorize(request)).toEqual(first);
    expect(await provider.getStatus(first.providerReference)).toBe('AUTHORIZED');
  });

  it('isolates the same key across organizations on separate intents', async () => {
    await provider.authorize({ ...authorizeRequest, instrument: 'fail:NOT_PERMITTED' });
    const other = { ...authorizeRequest, organizationId: 'ORG-B', paymentIntentId: 'PAY_2' };
    await expect(provider.authorize(other)).resolves.toMatchObject({
      outcome: 'AUTHORIZED',
      providerReference: 'mock_PAY_2',
    });
    expect(await provider.getStatus('mock_PAY_1')).toBe('FAILED');
  });

  it('snapshots concurrent requests and never exposes mutable authorization evidence', async () => {
    const request = { ...authorizeRequest, instrument: 'fail:NOT_PERMITTED' };
    const original = { ...request };
    const pending = provider.authorize(request);
    request.instrument = 'tok_other';
    const other = provider.authorize(request);
    const first = await pending;
    await expect(other).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    first.outcome = 'AUTHORIZED';
    expect(await provider.authorize(original)).toMatchObject({
      outcome: 'FAILED',
      failureCode: 'NOT_PERMITTED',
    });
  });

  it('succeeds deterministically', async () => {
    const first = await provider.authorize(authorizeRequest);
    const second = await provider.authorize(authorizeRequest);

    expect(first.outcome).toBe('AUTHORIZED');
    expect(second.outcome).toBe('AUTHORIZED');
    expect(first.providerReference).toBe(second.providerReference);
  });

  it('fails when the request asks it to, with the code it asked for', async () => {
    const result = await provider.authorize({
      ...authorizeRequest,
      instrument: 'fail:INSUFFICIENT_FUNDS',
    });

    expect(result.outcome).toBe('FAILED');
    expect(result.failureCode).toBe('INSUFFICIENT_FUNDS');
  });

  it('supplies a generic code when the directive names none', async () => {
    const result = await provider.authorize({ ...authorizeRequest, instrument: 'fail:' });
    expect(result).toMatchObject({ outcome: 'FAILED', failureCode: 'PROVIDER_DECLINED' });
  });

  it('takes the success path for an ordinary instrument reference', async () => {
    const result = await provider.authorize({ ...authorizeRequest, instrument: 'tok_abc123' });
    expect(result.outcome).toBe('AUTHORIZED');
  });
});

describe('capture', () => {
  const captureRequest = {
    paymentIntentId: 'PAY_1',
    providerReference: 'mock_PAY_1',
    amountMinor: 10_000_000n,
    currency: 'IRR',
    idempotencyKey: 'idem-key-0001',
  };

  it('captures an authorised payment', async () => {
    await provider.authorize(authorizeRequest);
    const result = await provider.capture(captureRequest);
    expect(result.outcome).toBe('CAPTURED');
  });

  it('requires local authorization after restart and binds subsequent retries', async () => {
    await provider.authorize(authorizeRequest);
    const restarted = new MockPaymentProvider();
    const error = { code: 'INTERNAL_ERROR' };
    await expect(restarted.capture(captureRequest)).rejects.toMatchObject(error);
    expect(await restarted.getStatus(captureRequest.providerReference)).toBe('UNKNOWN');
    const authorization = await restarted.authorize(authorizeRequest);
    const request = { ...captureRequest };
    const pending = restarted.capture(request);
    request.amountMinor += 1n;
    await expect(pending).rejects.toMatchObject(error);
    expect(await restarted.getStatus(captureRequest.providerReference)).toBe('AUTHORIZED');
    const captured = await restarted.capture(captureRequest);
    expect(captured.outcome).toBe('CAPTURED');
    await expect(restarted.capture(request)).rejects.toMatchObject(error);
    expect(await restarted.authorize(authorizeRequest)).toEqual(authorization);
    expect(await restarted.capture(captureRequest)).toEqual(captured);
    expect(await restarted.getStatus(captured.providerReference)).toBe('CAPTURED');
  });

  it.each([
    { paymentIntentId: 'PAY_2' },
    { amountMinor: 1n },
    { currency: 'USD' },
    { idempotencyKey: 'another-key' },
    { providerReference: 'mock_PAY_1_fail-refund:ISSUER_TIMEOUT' },
  ])('checks the first capture and its retries against the authorization %#', async (change) => {
    const first = await provider.authorize(authorizeRequest);
    const changed = { ...captureRequest, ...change };
    const error = { code: 'INTERNAL_ERROR' };
    await expect(provider.capture(changed)).rejects.toMatchObject(error);
    expect(await provider.getStatus(first.providerReference)).toBe('AUTHORIZED');
    const captured = await provider.capture(captureRequest);
    expect(captured.outcome).toBe('CAPTURED');
    await expect(provider.capture(changed)).rejects.toMatchObject(error);
    expect(await provider.authorize(authorizeRequest)).toEqual(first);
    expect(await provider.capture(captureRequest)).toEqual(captured);
    expect(await provider.getStatus(first.providerReference)).toBe('CAPTURED');
  });

  it('checks a decline before interpreting a carried capture directive', async () => {
    const request = {
      ...authorizeRequest,
      instrument: 'fail:NOT_PERMITTED fail-capture:ISSUER_TIMEOUT',
    };
    const declined = await provider.authorize(request);
    await expect(
      provider.capture({ ...captureRequest, providerReference: declined.providerReference }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await provider.authorize(request)).toEqual(declined);
    expect(await provider.getStatus(declined.providerReference)).toBe('FAILED');
  });

  it('fails when the reference carries a capture directive', async () => {
    // The path that matters: an authorisation that succeeds and a capture that
    // does not is exactly the case where crediting on authorise would have put
    // money in a wallet that has to be clawed back.
    await provider.authorize({ ...authorizeRequest, instrument: 'fail-capture:ISSUER_TIMEOUT' });
    const result = await provider.capture({
      ...captureRequest,
      providerReference: 'mock_PAY_1_fail-capture:ISSUER_TIMEOUT',
    });

    expect(result).toMatchObject({ outcome: 'FAILED', failureCode: 'ISSUER_TIMEOUT' });
  });
});

describe('bound attempts', () => {
  const auth = { ...authorizeRequest, amountMinor: 100n };
  const capture = {
    paymentIntentId: auth.paymentIntentId,
    providerReference: 'mock_PAY_1',
    idempotencyKey: auth.idempotencyKey,
    amountMinor: auth.amountMinor,
    currency: auth.currency,
  };
  const refund = {
    ...capture,
    idempotencyKey: auth.idempotencyKey + ':refund',
    reason: 'cancelled',
  };

  it.each(['fail:INSUFFICIENT_FUNDS', 'fail:INVALID'])(
    'keeps a failed authorization terminal (%s)',
    async (instrument) => {
      const declined = await provider.authorize({ ...auth, instrument });
      expect(declined).toMatchObject({
        outcome: 'FAILED',
        providerReference: capture.providerReference,
      });
      declined.outcome = 'AUTHORIZED';
      await expect(provider.capture(capture)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(provider.refund(refund)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(provider.authorize(auth)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect((await provider.authorize({ ...auth, instrument })).outcome).toBe('FAILED');
      expect(await provider.getStatus(capture.providerReference)).toBe('FAILED');
      expect(await provider.getRefundStatus(refund)).toMatchObject({
        refund: 'UNKNOWN',
        authoritative: false,
        simulated: true,
      });
    },
  );

  it('scopes keys to the organization and keeps references bound to their own intent', async () => {
    await provider.authorize(auth);
    const other = await provider.authorize({
      ...auth,
      organizationId: 'ORG-B',
      paymentIntentId: 'PAY_2',
    });
    expect(other.outcome).toBe('AUTHORIZED');
    await expect(
      provider.capture({ ...capture, providerReference: other.providerReference }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await provider.getStatus(other.providerReference)).toBe('AUTHORIZED');
  });

  it('keeps one capture through concurrent retries and refund replay', async () => {
    await provider.authorize(auth);
    const [first, duplicate] = await Promise.all([
      provider.capture(capture),
      provider.capture(capture),
    ]);
    expect(first).toEqual({
      outcome: 'CAPTURED',
      providerReference: capture.providerReference,
      simulated: true,
    });
    expect(duplicate).toEqual(first);
    const foreign = { ...refund, idempotencyKey: 'other:refund' };
    await expect(provider.refund(foreign)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await provider.getRefundStatus(foreign)).toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
    const result = await provider.refund(refund);
    expect(result.outcome).toBe('REFUNDED');
    expect(await provider.capture(capture)).toEqual(first);
    expect(await provider.refund(refund)).toEqual(result);
    expect(await provider.getStatus(capture.providerReference)).toBe('REFUNDED');
  });
});

describe('refund', () => {
  const refundRequest = {
    paymentIntentId: 'PAY_1',
    providerReference: 'mock_PAY_1',
    amountMinor: 10_000_000n,
    currency: 'IRR',
    idempotencyKey: 'idem-key-0001:refund',
    reason: 'cancelled',
  };

  it('rejects a crossed reference before capture, refund and cached refund replay', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize(authorizeRequest);
    const genuine = { ...refundRequest, providerReference };
    const crossed = { ...genuine, paymentIntentId: 'PAY_2' };
    const error = { code: 'INTERNAL_ERROR' };
    await expect(mock.capture(crossed)).rejects.toMatchObject(error);
    expect(await mock.getStatus(providerReference)).toBe('AUTHORIZED');
    await mock.capture({ ...authorizeRequest, providerReference });
    await expect(mock.refund(crossed)).rejects.toMatchObject(error);
    expect(await mock.getStatus(providerReference)).toBe('CAPTURED');
    await expect(mock.refund(genuine)).resolves.toMatchObject({ outcome: 'REFUNDED' });
    await expect(mock.refund(crossed)).rejects.toMatchObject(error);
  });

  it.each([
    'PAY_1',
    'mock_PAY_10',
    'mock_PAY_1_',
    'mock_PAY_1_fail-refund:OTHER',
    'mock_PAY_1_fail-refund:NOT_PERMITTED,fail-refund:NOT_PERMITTED',
    'mock_PAY_1_lose-refund:ISSUER_TIMEOUT,fail-refund:NOT_PERMITTED',
  ])(
    'rejects noncanonical refund reference %# without changing state',
    async (providerReference) => {
      const mock = new MockPaymentProvider();
      await expect(mock.refund({ ...refundRequest, providerReference })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(await mock.getStatus(providerReference)).toBe('UNKNOWN');
    },
  );

  it.each(['capture', 'refund'] as const)(
    'cannot create evidence for a substituted reference during %s',
    async (method) => {
      const mock = new MockPaymentProvider();
      const request = { ...refundRequest };
      const pending = mock[method](request);
      request.providerReference = 'mock_PAY_2';
      await expect(pending).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(await mock.getStatus(request.providerReference)).toBe('UNKNOWN');
    },
  );

  it('refunds a captured payment', async () => {
    const mock = new MockPaymentProvider();
    await mock.authorize(authorizeRequest);
    await mock.capture({ ...authorizeRequest, providerReference: refundRequest.providerReference });
    const result = await mock.refund(refundRequest);
    expect(result.outcome).toBe('REFUNDED');
  });

  it('keeps an authorization without capture unresolved and leaves the key usable', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize(authorizeRequest);
    await expect(mock.refund(refundRequest)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await mock.getStatus(providerReference)).toBe('AUTHORIZED');
    expect(await mock.getRefundStatus(refundRequest)).toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
    });
    await mock.capture({ ...authorizeRequest, providerReference });
    await expect(mock.refund(refundRequest)).resolves.toMatchObject({ outcome: 'REFUNDED' });
  });

  it('a failed capture cannot produce a refund or authoritative status', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize({
      ...authorizeRequest,
      instrument: 'fail-capture:ISSUER_TIMEOUT',
    });
    const request = { ...refundRequest, providerReference };
    expect((await mock.capture({ ...authorizeRequest, providerReference })).outcome).toBe('FAILED');
    await expect(mock.refund(request)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await mock.getStatus(providerReference)).toBe('FAILED');
    expect(await mock.getRefundStatus(request)).toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
    });
  });

  it('cannot turn a failed authorization into capture evidence', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize({
      ...authorizeRequest,
      instrument: 'fail:INSUFFICIENT_FUNDS',
    });
    await expect(mock.capture({ ...authorizeRequest, providerReference })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await expect(mock.refund(refundRequest)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await mock.getStatus(providerReference)).toBe('FAILED');
  });

  it('retains the original bigint capture even if the caller mutates its request', async () => {
    const mock = new MockPaymentProvider();
    const amountMinor = 9_007_199_254_740_993n;
    const request = { ...refundRequest, amountMinor };
    const capture = { ...request, idempotencyKey: authorizeRequest.idempotencyKey };
    await mock.authorize({ ...authorizeRequest, amountMinor });
    await mock.capture(capture);
    capture.amountMinor -= 1n;
    await expect(
      mock.refund({ ...request, amountMinor: capture.amountMinor }),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await expect(mock.refund(request)).resolves.toMatchObject({ outcome: 'REFUNDED' });
  });

  it('cannot recreate a refund from the reference and key after restart', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize(authorizeRequest);
    await mock.capture({ ...authorizeRequest, providerReference });
    expect((await mock.refund(refundRequest)).outcome).toBe('REFUNDED');

    const restarted = new MockPaymentProvider();
    await expect(restarted.refund(refundRequest)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await restarted.getStatus(providerReference)).toBe('UNKNOWN');
    expect(await restarted.getRefundStatus(refundRequest)).toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it.each([{ amountMinor: 99n }, { amountMinor: 101n }, { currency: 'USD' }])(
    'rejects changed terms %# before and after a genuine refund without poisoning retries',
    async (change) => {
      const mock = new MockPaymentProvider();
      const terms = { ...authorizeRequest, amountMinor: 100n };
      const { providerReference } = await mock.authorize(terms);
      const capture = { ...terms, providerReference };
      const request = { ...refundRequest, providerReference, amountMinor: terms.amountMinor };
      const changed = { ...request, ...change };
      const error = { code: 'INTERNAL_ERROR' };
      const captured = await mock.capture(capture);
      await expect(mock.refund(changed)).rejects.toMatchObject(error);
      expect(await mock.getStatus(providerReference)).toBe('CAPTURED');
      expect(await mock.getRefundStatus(request)).toMatchObject({
        refund: 'UNKNOWN',
        authoritative: false,
      });
      await expect(mock.capture({ ...capture, ...change })).rejects.toMatchObject(error);
      expect(await mock.capture(capture)).toEqual(captured);
      const success = await mock.refund(request);
      expect(success.outcome).toBe('REFUNDED');
      const original = { ...success };
      Object.assign(success, change);
      await expect(mock.refund(changed)).rejects.toMatchObject(error);
      expect(await mock.getRefundStatus(changed)).toMatchObject({
        refund: 'UNKNOWN',
        authoritative: false,
      });
      expect(await mock.refund(request)).toEqual(original);
      expect(await mock.getRefundStatus(request)).toMatchObject({
        refund: 'REFUNDED',
        authoritative: true,
      });
    },
  );

  it.each(['authorize', 'capture'] as const)(
    '%s replay cannot reopen a refunded reference for another refund key',
    async (operation) => {
      const mock = new MockPaymentProvider();
      const authorization = await mock.authorize(authorizeRequest);
      const { providerReference } = authorization;
      const captureRequest = { ...authorizeRequest, providerReference };
      const capture = await mock.capture(captureRequest);
      expect(authorization.outcome).toBe('AUTHORIZED');
      expect(capture.outcome).toBe('CAPTURED');

      const first = { ...refundRequest, providerReference };
      const second = { ...first, idempotencyKey: 'idem-key-0001:uncredited' };
      const refunded = await mock.refund(first);
      expect(refunded).toEqual({
        outcome: 'REFUNDED',
        paymentIntentId: first.paymentIntentId,
        providerReference,
        idempotencyKey: first.idempotencyKey,
        amountMinor: first.amountMinor,
        currency: first.currency,
        simulated: true,
      });

      if (operation === 'authorize') {
        expect(await mock.authorize(authorizeRequest)).toEqual(authorization);
      } else {
        expect(await mock.capture(captureRequest)).toEqual(capture);
      }
      const statusAfterReplay = await mock.getStatus(providerReference);
      expect(await mock.refund(first)).toEqual(refunded);
      const declined = await mock.refund(second);
      expect(declined).toEqual({
        paymentIntentId: second.paymentIntentId,
        idempotencyKey: second.idempotencyKey,
        amountMinor: second.amountMinor,
        currency: second.currency,
        outcome: 'FAILED',
        failureCode: ALREADY_REFUNDED,
        providerReference,
        simulated: true,
      });
      expect(statusAfterReplay).toBe('REFUNDED');
      expect(await mock.refund(second)).toEqual(declined);
      expect(await mock.getRefundStatus(first)).toMatchObject({ refund: 'REFUNDED' });
      expect(await mock.getRefundStatus(second)).toMatchObject({
        refund: 'DECLINED',
        failureCode: ALREADY_REFUNDED,
      });
      expect(await mock.getStatus(providerReference)).toBe('REFUNDED');
    },
  );

  it('a conflicting authorization sharing the plain reference cannot erase a refund', async () => {
    const mock = new MockPaymentProvider();
    const { providerReference } = await mock.authorize(authorizeRequest);
    await mock.capture({ ...authorizeRequest, providerReference });
    const first = { ...refundRequest, providerReference };
    expect((await mock.refund(first)).outcome).toBe('REFUNDED');

    await expect(
      mock.authorize({ ...authorizeRequest, instrument: 'fail:NOT_PERMITTED' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await mock.getStatus(providerReference)).toBe('REFUNDED');
    expect(
      await mock.refund({ ...first, idempotencyKey: 'idem-key-0001:uncredited' }),
    ).toMatchObject({
      outcome: 'FAILED',
      failureCode: ALREADY_REFUNDED,
    });
  });

  it('answers a repeated refund with the same key as the first time, and moves nothing again', async () => {
    const fresh = new MockPaymentProvider();
    const request = {
      ...refundRequest,
      paymentIntentId: 'PAY_DEDUPE',
      providerReference: 'mock_PAY_DEDUPE',
    };
    await fresh.authorize({ ...authorizeRequest, paymentIntentId: request.paymentIntentId });
    await fresh.capture({ ...request, idempotencyKey: authorizeRequest.idempotencyKey });
    expect(await fresh.refund(request)).toMatchObject({ outcome: 'REFUNDED' });
    expect(await fresh.refund(request)).toMatchObject({ outcome: 'REFUNDED' });
    expect(await fresh.getStatus('mock_PAY_DEDUPE')).toBe('REFUNDED');
  });

  it('refuses a second refund of one reference under another key', async () => {
    const fresh = new MockPaymentProvider();
    const request = {
      ...refundRequest,
      paymentIntentId: 'PAY_TWICE',
      providerReference: 'mock_PAY_TWICE',
    };
    await fresh.authorize({ ...authorizeRequest, paymentIntentId: request.paymentIntentId });
    await fresh.capture({ ...request, idempotencyKey: authorizeRequest.idempotencyKey });
    expect((await fresh.refund(request)).outcome).toBe('REFUNDED');
    expect(
      await fresh.refund({ ...request, idempotencyKey: 'idem-key-0001:uncredited' }),
    ).toMatchObject({
      outcome: 'FAILED',
      failureCode: ALREADY_REFUNDED,
    });
  });

  it('replays a refused refund as refused', async () => {
    const fresh = new MockPaymentProvider();
    const request = {
      ...refundRequest,
      paymentIntentId: 'PAY_2',
      providerReference: 'mock_PAY_2_fail-refund:NOT_PERMITTED',
    };
    await fresh.authorize({
      ...authorizeRequest,
      paymentIntentId: request.paymentIntentId,
      instrument: 'fail-refund:NOT_PERMITTED',
    });
    await fresh.capture({ ...request, idempotencyKey: authorizeRequest.idempotencyKey });
    const declined = await fresh.refund(request);
    await expect(fresh.refund({ ...request, currency: 'USD' })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(await fresh.refund(request)).toEqual(declined);
    expect(declined).toEqual({
      paymentIntentId: request.paymentIntentId,
      providerReference: request.providerReference,
      idempotencyKey: request.idempotencyKey,
      amountMinor: request.amountMinor,
      currency: request.currency,
      simulated: true,
      outcome: 'FAILED',
      failureCode: 'NOT_PERMITTED',
    });
  });

  it('fails when the reference carries a refund directive', async () => {
    const mock = new MockPaymentProvider();
    const providerReference = 'mock_PAY_1_fail-refund:NOT_PERMITTED';
    await mock.authorize({ ...authorizeRequest, instrument: 'fail-refund:NOT_PERMITTED' });
    await mock.capture({ ...authorizeRequest, providerReference });
    const result = await mock.refund({ ...refundRequest, providerReference });
    expect(result).toMatchObject({ outcome: 'FAILED', failureCode: 'NOT_PERMITTED' });
  });
});

describe('the reference carries the directives that act after authorisation (L7-20)', () => {
  const terms = {
    ...authorizeRequest,
    paymentIntentId: 'PAY_9',
    amountMinor: 1_000n,
    idempotencyKey: 'idem-key-0009',
  };
  const capture = (providerReference: string) => provider.capture({ ...terms, providerReference });
  const refund = (providerReference: string) =>
    provider.refund({
      paymentIntentId: 'PAY_9',
      providerReference,
      amountMinor: 1_000n,
      currency: 'IRR',
      idempotencyKey: 'idem-key-0009:refund',
      reason: 'cancelled',
    });

  it('keeps a refund directive from the instrument, so the refund later fails', async () => {
    const authorized = await provider.authorize({
      ...terms,
      instrument: 'fail-refund:NOT_PERMITTED',
    });
    expect(authorized.outcome).toBe('AUTHORIZED');
    expect(authorized.providerReference).toBe(
      mockReferenceWithDirective('PAY_9', 'fail-refund:NOT_PERMITTED'),
    );

    expect((await capture(authorized.providerReference)).outcome).toBe('CAPTURED');
    expect(await refund(authorized.providerReference)).toMatchObject({
      outcome: 'FAILED',
      failureCode: 'NOT_PERMITTED',
    });
  });

  it('keeps both directives, codes with underscores intact', async () => {
    const authorized = await provider.authorize({
      ...terms,
      instrument: 'fail-refund:NOT_PERMITTED fail-capture:ISSUER_TIMEOUT',
    });
    expect(await capture(authorized.providerReference)).toMatchObject({
      outcome: 'FAILED',
      failureCode: 'ISSUER_TIMEOUT',
    });
    await expect(refund(authorized.providerReference)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });

  it.each(['fail:4111111111111111', 'fail-capture:4111111111111111', 'fail-refund:DROP TABLE'])(
    'refuses a code outside the closed set, and carries none of it: %s',
    async (instrument) => {
      // Codex review of PR #121, finding 4.
      const authorized = await provider.authorize({
        ...authorizeRequest,
        paymentIntentId: 'PAY_9',
        instrument,
      });
      expect(authorized).toMatchObject({
        outcome: 'FAILED',
        failureCode: UNSUPPORTED,
        providerReference: 'mock_PAY_9',
      });
    },
  );

  it.each(MOCK_DIRECTIVE_CODES)('accepts the closed code %s', async (code) => {
    const result = await provider.authorize({ ...authorizeRequest, instrument: `fail:${code}` });
    expect(result).toMatchObject({ outcome: 'FAILED', failureCode: code });
  });

  it('issues a plain reference for an ordinary instrument, which carries no instrument data', async () => {
    const authorized = await provider.authorize({
      ...authorizeRequest,
      paymentIntentId: 'PAY_9',
      instrument: 'tok_abc123',
    });
    expect(authorized.providerReference).toBe('mock_PAY_9');
  });
});

describe('getStatus', () => {
  it.each([
    [undefined, 'CAPTURED'],
    ['fail-capture:ISSUER_TIMEOUT', 'FAILED'],
  ] as const)(
    'keeps the capture outcome for %s across authorization replay',
    async (instrument, outcome) => {
      const mock = new MockPaymentProvider();
      const request = { ...authorizeRequest, instrument };
      const authorization = await mock.authorize(request);
      const { providerReference } = authorization;
      const capture = await mock.capture({ ...authorizeRequest, providerReference });
      expect(capture.outcome).toBe(outcome);
      expect(await mock.authorize(request)).toEqual(authorization);
      expect(await mock.capture({ ...authorizeRequest, providerReference })).toEqual(capture);
      expect(await mock.getStatus(providerReference)).toBe(outcome);
    },
  );

  it('reports what it last did with a reference', async () => {
    const fresh = new MockPaymentProvider();
    await fresh.authorize({ ...authorizeRequest, paymentIntentId: 'PAY_STATUS' });
    expect(await fresh.getStatus('mock_PAY_STATUS')).toBe('AUTHORIZED');
  });

  it('answers UNKNOWN for a reference it never issued', async () => {
    // The honest answer, and the reason nothing reconciles against this
    // provider: it keeps no durable records, because it is not a real one. The
    // durable record is `payment_intent` in this service's own database.
    expect(await new MockPaymentProvider().getStatus('mock_SOMETHING_ELSE')).toBe('UNKNOWN');
  });
});

describe.each([0, 5])('refund input isolation with %i ms latency', (latencyMs) => {
  async function captureForRefund(
    mock: MockPaymentProvider,
    { organizationId, ...terms }: typeof authorizeRequest,
  ): Promise<RefundStatusQuery> {
    const { providerReference } = await mock.authorize({ ...terms, organizationId });
    const capture = { ...terms, providerReference };
    await expect(mock.capture(capture)).resolves.toMatchObject({ outcome: 'CAPTURED' });
    return { ...capture, idempotencyKey: `${terms.idempotencyKey}:refund` };
  }

  const otherPayment = {
    organizationId: 'ORG-B',
    paymentIntentId: 'PAY_2',
    idempotencyKey: 'sample-other-payment',
    amountMinor: 9_007_199_254_740_993n,
    currency: 'USD',
  };

  it('refunds only the submitted capture and replays the original key', async () => {
    const mock = new MockPaymentProvider(latencyMs);
    const original = await captureForRefund(mock, authorizeRequest);
    const other = await captureForRefund(mock, otherPayment);
    const request = { ...original, reason: 'cancelled' };
    const pending = mock.refund(request);
    Object.assign(request, other);

    const expected = { ...original, outcome: 'REFUNDED', simulated: true };
    await expect(pending).resolves.toStrictEqual(expected);
    await expect(mock.refund({ ...original, reason: 'cancelled' })).resolves.toStrictEqual(
      expected,
    );
    expect(await mock.getStatus(original.providerReference)).toBe('REFUNDED');
    expect(await mock.getStatus(other.providerReference)).toBe('CAPTURED');
    expect(await mock.getRefundStatus(other)).toStrictEqual({
      ...other,
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it('keeps concurrent status queries bound to their original organizations', async () => {
    const mock = new MockPaymentProvider(latencyMs);
    const original = await captureForRefund(mock, authorizeRequest);
    const other = await captureForRefund(mock, otherPayment);
    await mock.refund({ ...other, reason: 'cancelled' });
    const query = { ...original };
    const pending = mock.getRefundStatus(query);
    Object.assign(query, other);
    const otherQuery = { ...other };
    const pendingOther = mock.getRefundStatus(otherQuery);
    Object.assign(otherQuery, original);

    const unknown = { ...original, refund: 'UNKNOWN', authoritative: false, simulated: true };
    const refunded = {
      ...other,
      refund: 'REFUNDED',
      authoritative: true,
      simulated: true,
    };
    await expect(pending).resolves.toStrictEqual(unknown);
    await expect(pendingOther).resolves.toStrictEqual(refunded);
    expect(await mock.getRefundStatus(original)).toStrictEqual(unknown);
    expect(await mock.getRefundStatus(other)).toStrictEqual(refunded);
    expect(await mock.getStatus(original.providerReference)).toBe('CAPTURED');
  });
});

describe('simulated latency', () => {
  it('is zero by default, so tests are fast', async () => {
    const started = Date.now();
    await provider.authorize({ ...authorizeRequest, paymentIntentId: 'PAY_FAST' });
    expect(Date.now() - started).toBeLessThan(50);
  });

  it('is a fixed delay when configured, never a random one', async () => {
    // A random delay makes a demo look realistic and a test suite unreliable.
    const slow = new MockPaymentProvider(40);
    const started = Date.now();
    await slow.authorize({ ...authorizeRequest, paymentIntentId: 'PAY_SLOW' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });
});

/**
 * The status of one refund attempt (ADR-064 step B2, the § 3 amendment scoped
 * to refunds). What the reconciler asks before it resolves anything.
 *
 * The mock remembers what it did, and says so. What it did *not* see it
 * cannot vouch for: its memory is one process's, lost on restart and not
 * shared between replicas (Codex on #164, HIGH 2). So it declares
 * `authoritativeAbsence: false`, and an attempt it has no record of is
 * `UNKNOWN` — never `NOT_FOUND`.
 */
describe('getRefundStatus', () => {
  const refundKey = (id: string) => `KEY-${id}:refund`;

  async function captured(mock: MockPaymentProvider, id: string, instrument?: string) {
    const terms = {
      paymentIntentId: id,
      amountMinor: 1000n,
      currency: 'IRR',
      idempotencyKey: `KEY-${id}`,
    };
    const auth = await mock.authorize({ ...terms, organizationId: 'ORG-A', instrument });
    await mock.capture({ ...terms, providerReference: auth.providerReference });
    return auth.providerReference;
  }

  const refundOf = (id: string, providerReference: string) => ({
    paymentIntentId: id,
    providerReference,
    amountMinor: 1000n,
    currency: 'IRR',
    idempotencyKey: refundKey(id),
    reason: 'the suite refunds',
  });

  const query = (id: string, providerReference: string, idempotencyKey = refundKey(id)) => ({
    paymentIntentId: id,
    providerReference,
    idempotencyKey,
    amountMinor: 1000n,
    currency: 'IRR',
  });

  it('declares that it cannot vouch for an absence', () => {
    expect(new MockPaymentProvider().authoritativeAbsence).toBe(false);
  });

  it('answers REFUNDED for an attempt it refunded', async () => {
    const mock = new MockPaymentProvider();
    const reference = await captured(mock, 'PAY_RS_DONE');
    const request = refundOf('PAY_RS_DONE', reference);
    const immediate = refundResultSchema.parse(await mock.refund(request));
    const status = refundStatusSchema.parse(
      await mock.getRefundStatus(query('PAY_RS_DONE', reference)),
    );
    const expected = { ...query('PAY_RS_DONE', reference), simulated: true };
    expect(immediate).toEqual({ ...expected, outcome: 'REFUNDED' });
    for (const reply of [immediate, status]) {
      expect(matchesRefundAttempt(reply, expected)).toBe(true);
      expect(matchesRefundAttempt(reply, { ...expected, amountMinor: 101n })).toBe(false);
      expect(matchesRefundAttempt(reply, { ...expected, currency: 'USD' })).toBe(false);
    }
    const { amountMinor: _amount, currency: _currency, ...stripped } = expected;
    expect(refundResultSchema.safeParse({ ...stripped, outcome: 'REFUNDED' }).success).toBe(false);
    expect(
      refundStatusSchema.safeParse({ ...stripped, refund: 'REFUNDED', authoritative: true })
        .success,
    ).toBe(false);

    expect(status).toEqual({
      ...query('PAY_RS_DONE', reference),
      refund: 'REFUNDED',
      authoritative: true,
      simulated: true,
    });
  });

  it('does not rebind stored evidence to another intent on replay or status lookup', async () => {
    const mock = new MockPaymentProvider();
    const reference = await captured(mock, 'PAY_RS_BOUND');
    const original = refundOf('PAY_RS_BOUND', reference);
    const result = await mock.refund(original);
    const crossed = { ...original, paymentIntentId: 'PAY_RS_OTHER' };
    result.paymentIntentId = crossed.paymentIntentId;
    await expect(mock.refund(crossed)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await mock.refund(original)).toMatchObject(query(original.paymentIntentId, reference));
    expect(await mock.getRefundStatus(crossed)).toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it('answers DECLINED, with the code, for an attempt it refused', async () => {
    const mock = new MockPaymentProvider();
    const reference = await captured(mock, 'PAY_RS_NO', 'fail-refund:NOT_PERMITTED');
    await mock.refund(refundOf('PAY_RS_NO', reference));

    expect(await mock.getRefundStatus(query('PAY_RS_NO', reference))).toEqual({
      ...query('PAY_RS_NO', reference),
      refund: 'DECLINED',
      authoritative: true,
      failureCode: 'NOT_PERMITTED',
      simulated: true,
    });
  });

  it('answers UNKNOWN, never NOT_FOUND, for an attempt it has no record of', async () => {
    const mock = new MockPaymentProvider();
    expect(await mock.getRefundStatus(query('PAY_RS_NEVER', 'mock_PAY_RS_NEVER'))).toEqual({
      ...query('PAY_RS_NEVER', 'mock_PAY_RS_NEVER'),
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it('two replicas are two memories: B cannot see the refund A made', async () => {
    const replicaA = new MockPaymentProvider();
    const replicaB = new MockPaymentProvider();
    const reference = await captured(replicaA, 'PAY_RS_REPLICA');
    await replicaA.refund(refundOf('PAY_RS_REPLICA', reference));

    expect(await replicaB.getRefundStatus(query('PAY_RS_REPLICA', reference))).toEqual({
      ...query('PAY_RS_REPLICA', reference),
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it('knows an attempt only by its own key: another key of the same reference is unknown', async () => {
    const mock = new MockPaymentProvider();
    const reference = await captured(mock, 'PAY_RS_KEY');
    await mock.refund(refundOf('PAY_RS_KEY', reference));

    const other = query('PAY_RS_KEY', reference, 'KEY-PAY_RS_KEY:uncredited');
    expect(await mock.getRefundStatus(other)).toEqual({
      ...other,
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  it('does not attribute a known refund to another intent with the same reference and key', async () => {
    const mock = new MockPaymentProvider();
    const reference = await captured(mock, 'PAY_RS_OWNER');
    await mock.refund(refundOf('PAY_RS_OWNER', reference));
    const other = query('PAY_RS_OTHER', reference, refundKey('PAY_RS_OWNER'));
    expect(await mock.getRefundStatus(other)).toEqual({
      ...other,
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    });
  });

  describe('directives for the unknown outcomes', () => {
    it('lose-refund: refunds, then loses the answer — the status still tells the truth', async () => {
      const mock = new MockPaymentProvider();
      const reference = await captured(mock, 'PAY_RS_LOSE', 'lose-refund:');
      expect(reference).toContain('lose-refund');

      await expect(mock.refund(refundOf('PAY_RS_LOSE', reference))).rejects.toThrow(
        'simulated lost provider response',
      );
      const request = refundOf('PAY_RS_LOSE', reference);
      await expect(mock.refund({ ...request, amountMinor: 1n })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      await expect(mock.refund(request)).resolves.toEqual({
        ...query('PAY_RS_LOSE', reference),
        outcome: 'REFUNDED',
        simulated: true,
      });
      expect(await mock.getRefundStatus(query('PAY_RS_LOSE', reference))).toEqual({
        ...query('PAY_RS_LOSE', reference),
        refund: 'REFUNDED',
        authoritative: true,
        simulated: true,
      });
    });

    it('hang-refund: never answers and never refunds — for the call timeout', async () => {
      const mock = new MockPaymentProvider();
      const reference = await captured(mock, 'PAY_RS_HANG', 'hang-refund:');

      const outcome = await Promise.race([
        mock.refund(refundOf('PAY_RS_HANG', reference)).then(() => 'answered'),
        new Promise((resolve) => setTimeout(() => resolve('still waiting'), 30)),
      ]);
      expect(outcome).toBe('still waiting');
      expect(await mock.getRefundStatus(query('PAY_RS_HANG', reference))).toEqual({
        ...query('PAY_RS_HANG', reference),
        refund: 'UNKNOWN',
        authoritative: false,
        simulated: true,
      });
    });
  });
});
