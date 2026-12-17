import request from 'supertest';
import type { Server } from 'node:http';
import { runUnscoped } from '@rasta/nest-common';
import { admin, apiTenant, bearer, startApi, type ApiHarness } from './api-helpers';
import { MOCK_PROVIDER_NAME, mockAuthorizationTerms } from '../src/payment/mock.provider';
import { cleanup } from './helpers';
import type {
  AuthorizeRequest,
  AuthorizeResult,
  CaptureRequest,
  CaptureResult,
  PaymentProvider,
  ProviderPaymentStatus,
  RefundRequest,
  RefundResult,
  RefundStatusQuery,
  RefundStatusResult,
} from '../src/payment/provider';

/**
 * The mock contract fixes each top-up outcome, including its decline code.
 * Inject contradictory responses while keeping the wallet, ledger, outbox
 * and idempotency handling real. Refunds retain their separate contract.
 */
class SilentlyRefusingProvider implements PaymentProvider {
  readonly name = MOCK_PROVIDER_NAME;
  readonly simulated = true;
  readonly authoritativeAbsence = false;

  constructor(private readonly refuse: 'authorize' | 'capture' | 'refund') {}

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    const { providerReference } = mockAuthorizationTerms(
      request.paymentIntentId,
      request.instrument,
    );
    // FAILED with no `failureCode`. Permitted by the interface.
    return {
      outcome: this.refuse === 'authorize' ? 'FAILED' : 'AUTHORIZED',
      providerReference,
      simulated: true,
    };
  }

  async capture(request: CaptureRequest): Promise<CaptureResult> {
    if (this.refuse === 'capture') {
      return { outcome: 'FAILED', providerReference: request.providerReference, simulated: true };
    }
    return { outcome: 'CAPTURED', providerReference: request.providerReference, simulated: true };
  }

  async refund({
    paymentIntentId,
    providerReference,
    idempotencyKey,
    amountMinor,
    currency,
  }: RefundRequest): Promise<RefundResult> {
    return {
      paymentIntentId,
      providerReference,
      idempotencyKey,
      amountMinor,
      currency,
      outcome: this.refuse === 'refund' ? 'FAILED' : 'REFUNDED',
      simulated: true,
    };
  }

  async getStatus(): Promise<ProviderPaymentStatus> {
    return 'UNKNOWN';
  }

  async getRefundStatus(query: RefundStatusQuery): Promise<RefundStatusResult> {
    return {
      ...query,
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: true,
    };
  }
}

/** A provider that moves real money, so the disclosure must say so. */
class LiveProvider implements PaymentProvider {
  readonly name = 'live-test-double';
  readonly simulated = false;
  readonly authoritativeAbsence = false;

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    return {
      outcome: 'AUTHORIZED',
      providerReference: `live-${request.paymentIntentId}`,
      simulated: false,
    };
  }
  async capture(request: CaptureRequest): Promise<CaptureResult> {
    return { outcome: 'CAPTURED', providerReference: request.providerReference, simulated: false };
  }
  async refund({
    paymentIntentId,
    providerReference,
    idempotencyKey,
    amountMinor,
    currency,
  }: RefundRequest): Promise<RefundResult> {
    return {
      paymentIntentId,
      providerReference,
      idempotencyKey,
      amountMinor,
      currency,
      outcome: 'REFUNDED',
      simulated: false,
    };
  }
  async getStatus(): Promise<ProviderPaymentStatus> {
    return 'UNKNOWN';
  }
  async getRefundStatus(query: RefundStatusQuery): Promise<RefundStatusResult> {
    return {
      ...query,
      refund: 'UNKNOWN',
      authoritative: false,
      simulated: false,
    };
  }
}

/** The caller's own wallet, opened on first read. */
async function walletOf(http: Server, org: string) {
  const response = await request(http)
    .get('/v1/wallets/me')
    .set('authorization', `Bearer ${admin(org)}`)
    .expect(200);
  return response.body as { id: string; availableBalanceMinor: string; ledgerBalanceMinor: string };
}

/**
 * A platform administrator who is also a member of the tenant.
 *
 * What an operator resolving a stuck payment actually looks like, and the only
 * scope permitted to refund (the owning organization's own admin is refused).
 */
function platformAdminFor(organizationId: string): string {
  return bearer({
    sub: `sub-platform-${organizationId}`,
    rastaUserId: 'USR-PAYCONTRACT-PLATFORM',
    organizationId,
    organizationIds: [organizationId],
    roles: ['UNION_ADMIN'],
  });
}

async function topUp(
  http: Server,
  org: string,
  key: string,
  instrument?: string,
): Promise<request.Response> {
  const wallet = await walletOf(http, org);
  return request(http)
    .post(`/v1/wallets/${wallet.id}/top-up`)
    .set('authorization', `Bearer ${admin(org)}`)
    .set('idempotency-key', key)
    .send({ amountMinor: '500000', instrument });
}

describe('mock payment provider contract', () => {
  describe.each([
    {
      label: 'uncoded authorization decline',
      refuse: 'authorize',
      instrument: undefined,
      status: 'CREATED',
    },
    {
      label: 'uncoded capture decline',
      refuse: 'capture',
      instrument: undefined,
      status: 'AUTHORIZED',
    },
    // Refusing only refunds makes the provider report success for both top-up stages.
    {
      label: 'false authorization',
      refuse: 'refund',
      instrument: 'fail:INSUFFICIENT_FUNDS',
      status: 'CREATED',
    },
    {
      label: 'false capture',
      refuse: 'refund',
      instrument: 'fail-capture:ISSUER_TIMEOUT',
      status: 'AUTHORIZED',
    },
  ] as const)('$label', ({ refuse, instrument, status }) => {
    let harness: ApiHarness;
    let http: Server;
    const org = apiTenant('PAYUNCONFIRMED');

    beforeAll(async () => {
      harness = await startApi({ paymentProvider: new SilentlyRefusingProvider(refuse) });
      http = harness.app.getHttpServer() as Server;
    });

    afterAll(async () => {
      await cleanup(harness.prisma, [org]);
      await harness.close();
    });

    it('keeps the last confirmed state without credit or a receipt, including on retry', async () => {
      const key = 'PAYCONTRACT-UNCONFIRMED';
      const response = await topUp(http, org, key, instrument);
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.body).not.toHaveProperty('receiptProof');

      const retry = await topUp(http, org, key, instrument);
      expect(retry.status).toBe(422);
      expect(retry.body).toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [{ path: 'topUp', code: 'TOP_UP_UNRESOLVED' }],
      });
      expect(retry.body).not.toHaveProperty('receiptProof');

      const intent = await runUnscoped('read the pending top-up for this tenant', () =>
        harness.prisma.client.paymentIntent.findUniqueOrThrow({
          where: { organizationId_idempotencyKey: { organizationId: org, idempotencyKey: key } },
        }),
      );
      expect(intent).toMatchObject({ status, failureReason: null, transactionId: null });
      expect(await walletOf(http, org)).toMatchObject({
        ledgerBalanceMinor: '0',
        availableBalanceMinor: '0',
      });
      const journals = await runUnscoped('count journals for the unconfirmed top-up', () =>
        harness.prisma.client.journal.count({ where: { organizationId: org } }),
      );
      expect(journals).toBe(0);
    });
  });

  describe('confirmed declines', () => {
    let harness: ApiHarness;
    const org = apiTenant('PAYDECLINED');

    beforeAll(async () => {
      harness = await startApi();
    });

    afterAll(async () => {
      await cleanup(harness.prisma, [org]);
      await harness.close();
    });

    it.each([
      ['fail:', 'PROVIDER_DECLINED'],
      ['fail:INSUFFICIENT_FUNDS', 'INSUFFICIENT_FUNDS'],
      ['fail-capture:NOT_PERMITTED', 'NOT_PERMITTED'],
    ])('records %s once without crediting the wallet', async (instrument, failureReason) => {
      const http = harness.app.getHttpServer() as Server;
      const key = 'PAYCONTRACT-DECLINE-' + failureReason;
      const response = await topUp(http, org, key, instrument);
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        status: 'FAILED',
        failureReason,
        transactionId: null,
        journalId: null,
        balances: null,
      });
      const retry = await topUp(http, org, key, instrument);
      expect(retry.status).toBe(201);
      expect(retry.body.paymentIntentId).toBe(response.body.paymentIntentId);
      expect(retry.body.failureReason).toBe(failureReason);
      const intent = await runUnscoped('read the refused payment for this tenant', () =>
        harness.prisma.client.paymentIntent.findUniqueOrThrow({
          where: { organizationId_idempotencyKey: { organizationId: org, idempotencyKey: key } },
        }),
      );
      expect(intent).toMatchObject({
        id: response.body.paymentIntentId,
        status: 'FAILED',
        failureReason,
        transactionId: null,
      });
      expect(await walletOf(http, org)).toMatchObject({
        ledgerBalanceMinor: '0',
        availableBalanceMinor: '0',
      });
      const journals = await runUnscoped('count journals for confirmed declines', () =>
        harness.prisma.client.journal.count({ where: { organizationId: org } }),
      );
      expect(journals).toBe(0);
    });
  });

  describe('at refund, after a captured top-up', () => {
    let harness: ApiHarness;
    let http: Server;
    const org = apiTenant('PAYSILENT-REF');

    beforeAll(async () => {
      harness = await startApi({ paymentProvider: new SilentlyRefusingProvider('refund') });
      http = harness.app.getHttpServer() as Server;
    });

    afterAll(async () => {
      await cleanup(harness.prisma, [org]);
      await harness.close();
    });

    it('refuses the refund and leaves the captured funds exactly where they are', async () => {
      // The important half is the second one. A refund the provider rejected
      // must not reverse the ledger locally, or the books would say the money
      // went back while the provider still holds it.
      const captured = await topUp(http, org, 'PAYCONTRACT-REFUND-SETUP');
      expect(captured.status).toBe(201);
      expect(captured.body.status).toBe('CAPTURED');

      const before = await walletOf(http, org);
      expect(before.availableBalanceMinor).toBe('500000');

      const refund = await request(http)
        .post(`/v1/payment-intents/${captured.body.paymentIntentId}/refund`)
        .set('authorization', `Bearer ${platformAdminFor(org)}`)
        .set('idempotency-key', `PAYCONTRACT-REFUND-${Date.now()}`)
        .send({ reason: 'the buyer changed their mind' });

      expect(refund.status).toBe(422);
      expect(refund.body.code).toBe('BUSINESS_RULE_VIOLATION');

      const after = await walletOf(http, org);
      expect(after.availableBalanceMinor).toBe('500000');

      // And the intent is still CAPTURED: a refused refund is not a state
      // change, and recording one would let a second refund attempt be
      // rejected as "already refunded".
      const intent = await runUnscoped('the suite reads the intent after a refused refund', () =>
        harness.prisma.client.paymentIntent.findUniqueOrThrow({
          where: { id: captured.body.paymentIntentId as string, organizationId: org },
        }),
      );
      expect(intent.status).toBe('CAPTURED');
    });
  });
});

describe('a payment provider that moves real money', () => {
  let harness: ApiHarness;
  let http: Server;
  const org = apiTenant('PAYLIVE');

  beforeAll(async () => {
    harness = await startApi({ paymentProvider: new LiveProvider() });
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [org]);
    await harness.close();
  });

  it('says so, instead of repeating the simulated notice', async () => {
    // ADR-024 forbids claiming a bank connection that does not exist. The
    // inverse matters just as much and is the branch nothing had executed:
    // a service wired to a live provider must not keep telling everyone its
    // payments are simulated. Silence and a stale notice are both claims.
    const response = await request(http)
      .get('/v1/wallets/provider')
      .set('authorization', `Bearer ${admin(org)}`)
      .expect(200);

    expect(response.body.simulated).toBe(false);
    expect(response.body.provider).toBe('live-test-double');
    expect(response.body.notice).toBe('Live payment provider.');
    expect(response.body.notice).not.toMatch(/simulated/i);
  });
});
