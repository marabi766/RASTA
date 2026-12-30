import { Inject, Injectable, Logger } from '@nestjs/common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { ERROR_CODES, ID_PREFIXES, MAX_AMOUNT_MINOR, prefixedIdSchema } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import {
  HOLD_NOT_FUNDED,
  matchesPaymentRefundHold,
  REFUND_HOLD_REFERENCE_TYPE,
  WalletService,
} from '../wallet/wallet.service';
import {
  WALLET_BALANCE_LIMIT,
  WalletRepository,
  isWalletBalanceLimit,
  walletBalanceLimit,
  type LockedWallet,
} from '../wallet/wallet.repository';
import { assertSufficient, type Balances } from '../wallet/balances';
import {
  bindCaptureNotification,
  canCheckAuthorization,
  captureRequest,
  confirmsInterruptedCapture,
  markInterruptedCapture,
  verifyInterruptedCapture,
  type CaptureTarget,
} from '../wallet/top-up-capture';
import { ECONOMIC_EVENTS } from '../events/events';
import { formatMinor, parseMinor } from '../shared/money';
import { after, resolveCursor } from '../shared/cursor';
import {
  financialTransactionDuration,
  paymentIntentsTotal,
  transactionsCreatedTotal,
} from '../observability/metrics';
import { ENV, PAYMENT_PROVIDER } from '../tokens';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import {
  MOCK_DIRECTIVE_CODES,
  MOCK_PROVIDER_NAME,
  isMockReference,
  mockAuthorizationTerms,
  mockCaptureFailureCode,
  UNSUPPORTED,
} from './mock.provider';
import type { CaptureResult, PaymentProvider, RefundRequest } from './provider';
import { matchesRefundAttempt, refundTermsSchema, simulatedRefund } from './refund-evidence';
import {
  assertPostedRefund,
  assertTopUpCreator,
  assertTopUpOutcome,
  captureEvidence,
  failedTopUpView,
  isTopUpCreator,
  matchesPaymentWallet,
  matchesSimulatedProvider,
  samePaymentTarget,
  sameRefundTarget,
  topUpRequestHash,
  refundReason,
  replayTopUp,
  replayRefund,
  type PaymentReplay,
  type RefundSource,
} from './payment-replay';
import { REFUND_MARKERS } from './payment-reconciliation.decision';
import type { ListPaymentsQuery, PaymentJournalStatus, TopUpDto } from './dto';
import {
  TerminalRefusalError,
  type IdempotentAnswer,
  type ReplayGuard,
  type TerminalRefusals,
} from '../shared/idempotency';
import {
  PAYMENT_RECONCILER,
  PaymentReconciliationRepository,
} from './payment-reconciliation.repository';
import { ECONOMIC_RECORDED_SOURCE_TYPES } from '../transaction/recorded-sources';
import type { PaymentIntent, Prisma } from '../generated/prisma';

// Unknown replies leave the reservation at its last confirmed stage. A retry
// must never turn uncertainty into a new provider call, decline or credit.
const topUpEvidence = {
  simulated: z.literal(true),
  providerReference: z.string().regex(/^\S+$/),
};
const simulatedDecline = z.strictObject({
  ...topUpEvidence,
  outcome: z.literal('FAILED'),
  failureCode: z.enum([...MOCK_DIRECTIVE_CODES, UNSUPPORTED]),
});
const simulatedAuthorization = z.discriminatedUnion('outcome', [
  z.strictObject({ ...topUpEvidence, outcome: z.literal('AUTHORIZED') }),
  simulatedDecline,
]);
const simulatedCapture = z.discriminatedUnion('outcome', [
  z.strictObject({ ...topUpEvidence, outcome: z.literal('CAPTURED') }),
  simulatedDecline,
]);

// A mock decline always names its exact directive code. Only a stage
// without a failure directive can succeed.
function matchesMockOutcome(
  reply: z.infer<typeof simulatedAuthorization> | z.infer<typeof simulatedCapture>,
  expectedFailure: string | undefined,
): boolean {
  return reply.outcome === 'FAILED'
    ? reply.failureCode === expectedFailure
    : expectedFailure === undefined;
}

type ConfirmedRefund = z.infer<typeof simulatedRefund>;

/**
 * Payments — the boundary between this platform and money it does not hold
 * (ADR-024, docs/10 § 10.6).
 *
 * **Nothing here moves real money.** The provider is `MockPaymentProvider`;
 * there is no bank, no PSP and no custody of funds. Every intent this service
 * writes carries `simulated = true`, every event it publishes says so on the
 * wire, and every API response repeats it. That is a requirement, not a
 * courtesy: ADR-024 forbids any claim of a bank connection "در کد، UI، مستند،
 * Demo یا ارائه", and a response that looks like a real payment is such a
 * claim.
 *
 * ## The lifecycle, and why the ledger only moves at the end
 *
 * ```
 *   CREATED ──authorize──► AUTHORIZED ──capture──► CAPTURED
 *      │                        │                     │
 *      └──────────► FAILED ◄────┘                     └──refund──► REFUNDED
 * ```
 *
 * The wallet is credited **only on capture**, in the same database transaction
 * that records the capture. An authorisation is a promise from a provider, not
 * money; crediting on authorise would put value in a wallet that a failed
 * capture then has to claw back — the compensating movement this platform
 * deliberately does not do (docs/08 § 8.6).
 */
@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletService,
    private readonly walletRepository: WalletRepository,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly reconciliation: PaymentReconciliationRepository,
    @Inject(ENV) private readonly env: EconomicEnv,
  ) {}

  /**
   * What the running service will tell anyone who asks.
   *
   * Exposed through the API rather than kept internal, because "is this real
   * money?" must be answerable by a UI, an operator and a demo audience
   * without reading configuration (ADR-024).
   */
  describeProvider() {
    return {
      provider: this.provider.name,
      simulated: this.provider.simulated,
      notice: this.provider.simulated
        ? 'Simulated payment provider. No bank connection, no real funds, no custody of money.'
        : 'Live payment provider.',
    };
  }

  /**
   * Tops a wallet up through the provider.
   *
   * The idempotency key is required and is passed to the provider as well as
   * stored, so a retry is deduplicated on both sides of the boundary
   * (docs/06 § 6.8).
   *
   * The provider calls happen **outside** the database transaction, and
   * deliberately: an external call inside a transaction holds row locks for
   * the duration of somebody else's network, and a provider that hangs would
   * take the wallet with it. The write that follows is short and atomic.
   *
   * `answer`, for an idempotent request, is stored in the transaction that
   * records the outcome — the capture, or the failure — so a failure after
   * that commit replays the outcome rather than freeing the key.
   */
  async topUp(
    walletId: string,
    dto: TopUpDto,
    answer?: IdempotentAnswer<TopUpResult>,
  ): Promise<TopUpResult> {
    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;
    const amountMinor = parseMinor(dto.amountMinor, 'amountMinor');

    const wallet = await this.ownWallet(walletId);
    if (wallet.status !== 'ACTIVE') {
      throw RastaError.businessRule('This wallet cannot be topped up', { walletId });
    }

    this.assertTopUpProvider();

    // The request this intent is for, kept on the row (Codex round 3 on #121,
    // H2): by the time a retry reaches `resume`, the API's idempotency record
    // of the first attempt is gone, so this is what proves it is the same one.
    const requestHash = topUpRequestHash(walletId, amountMinor, wallet.currency, dto.instrument);

    // A retry with the same key resumes the intent the first attempt left
    // (Codex round 2 on #121, F2). Inserting another collided with the unique
    // key, so a capture left uncredited could never be finished by a retry.
    const existing = await this.prisma.client.paymentIntent.findUnique({
      where: {
        organizationId_idempotencyKey: { organizationId, idempotencyKey: dto.idempotencyKey },
      },
    });
    // The intent identifies the previous attempt. Its terms must still agree
    // with the independent request and the caller's own wallet.
    const intentId = existing?.id ?? `${ID_PREFIXES.payment}_${ulid()}`;
    const terms = mockAuthorizationTerms(intentId, dto.instrument);
    const target: CaptureTarget = {
      intentId,
      ...terms,
      organizationId,
      walletId,
      ledgerAccountId: wallet.ledgerAccountId,
      amountMinor,
      currency: wallet.currency,
      idempotencyKey: dto.idempotencyKey,
      requestHash,
      source: existing ? 'retry' : 'initial',
    };
    if (existing) return this.resume(existing, target, actor, answer);

    // The balance this top-up would leave is checked before the provider is
    // asked for anything, and reserved (Codex review of PR #121, finding 1).
    // Each amount fits a BIGINT; their sum need not, and a capture the ledger
    // then cannot record left the provider CAPTURED over an intent that was
    // not. Under the wallet's row lock, so two concurrent top-ups each count
    // the other: intents still CREATED or AUTHORIZED are money on its way in.
    await this.prisma.transaction(async (tx) => {
      const locked = await this.lockCaptureWallet(tx, target);

      const inFlight = await tx.paymentIntent.aggregate({
        where: { organizationId, walletId, status: { in: ['CREATED', 'AUTHORIZED'] } },
        _sum: { amountMinor: true },
      });
      const projected = locked.ledgerBalanceMinor + (inFlight._sum.amountMinor ?? 0n) + amountMinor;
      if (projected > MAX_AMOUNT_MINOR) throw walletBalanceLimit(walletId);

      this.assertTopUpProvider();
      await tx.paymentIntent.create({
        data: {
          id: intentId,
          organizationId,
          walletId,
          provider: this.provider.name,
          simulated: this.provider.simulated,
          amountMinor,
          currency: wallet.currency,
          status: 'CREATED',
          idempotencyKey: dto.idempotencyKey,
          requestHash,
          correlationId: getContext().correlationId,
          createdBy: actor,
          ...this.creatorIdentity(),
        },
      });
    });

    this.assertTopUpProvider();
    // Bind both outcomes to the reservation before a reply can release it
    // or supply the reference for capture and any later compensation.
    const authorizationReply = await this.provider.authorize({
      paymentIntentId: intentId,
      organizationId,
      amountMinor,
      currency: wallet.currency,
      idempotencyKey: dto.idempotencyKey,
      instrument: dto.instrument,
    });

    this.assertTopUpProvider();
    const authorized = simulatedAuthorization.safeParse(authorizationReply);
    if (
      !authorized.success ||
      authorized.data.providerReference !== target.providerReference ||
      !matchesMockOutcome(authorized.data, terms.failureCode)
    ) {
      throw RastaError.internal('Inconsistent authorization response');
    }
    const authorization = authorized.data;
    if (authorization.outcome === 'FAILED') {
      return this.fail(target, 'CREATED', authorization.failureCode, answer);
    }

    // The state change and its event commit together or not at all (ADR-021).
    // They were two transactions: a failure between them left an intent
    // AUTHORIZED that no consumer ever heard of (economic batch 2, item c).
    const authorizedAt = new Date();
    await this.prisma.transaction(async (tx) => {
      await tx.paymentIntent.update({
        where: {
          id: intentId,
          organizationId,
          status: 'CREATED',
          provider: MOCK_PROVIDER_NAME,
          simulated: true,
        },
        data: {
          status: 'AUTHORIZED',
          authorizedAt,
          providerReference: authorization.providerReference,
        },
      });

      await this.ledger.enqueue(tx, {
        eventName: ECONOMIC_EVENTS.PAYMENT_AUTHORIZED,
        aggregateId: intentId,
        organizationId,
        payload: {
          paymentIntentId: intentId,
          organizationId,
          walletId,
          amountMinor: formatMinor(amountMinor),
          currency: wallet.currency,
          provider: this.provider.name,
          simulated: this.provider.simulated,
          authorizedAt: authorizedAt.toISOString(),
        },
      });
    });

    paymentIntentsTotal.inc({
      service: SERVICE_NAME,
      provider: this.provider.name,
      simulated: String(this.provider.simulated),
      outcome: 'AUTHORIZED',
    });

    this.assertTopUpProvider();
    let captureReply: CaptureResult;
    try {
      captureReply = await this.provider.capture(captureRequest(target));
    } catch (error) {
      if (markInterruptedCapture(this.provider, this.env, target, this.creatorIdentity())) {
        throw topUpUnresolved(intentId, 'AUTHORIZED');
      }
      throw error;
    }

    this.assertTopUpProvider();
    const captured = simulatedCapture.safeParse(captureReply);
    if (
      !captured.success ||
      captured.data.providerReference !== target.providerReference ||
      !matchesMockOutcome(captured.data, mockCaptureFailureCode(target.providerReference))
    ) {
      throw RastaError.internal('Inconsistent capture response');
    }
    const capture = captured.data;
    if (capture.outcome === 'FAILED') {
      return this.fail(target, 'AUTHORIZED', capture.failureCode, answer);
    }

    const recorded = await this.recordCaptureOrFindIt(target, actor, answer);
    if (recorded.captured) return recorded.captured;
    return this.returnUncreditedCapture(target, recorded.cause, answer);
  }

  /** Local fixture reconciliation only. The caller supplies no financial terms or owner identity. */
  async reconcileFixtureTopUp(input: unknown): Promise<TopUpResult> {
    const route = bindCaptureNotification(input, this.provider, this.env);
    const intent = await this.ownIntent(route.paymentIntentId);
    if (
      intent.organizationId !== route.organizationId ||
      intent.providerReference !== route.providerReference
    ) {
      throw RastaError.forbidden();
    }
    const target = await this.persistedCaptureTarget(intent, 'reconciliation');
    return this.recoverInterruptedCapture(intent, target, PAYMENT_RECONCILER);
  }

  /**
   * Recover by intent after the original form and key are gone. Verify the
   * creator before claiming a separate recheck key, then again under lock.
   * Neither the original submission nor a provider command is reconstructed.
   */
  async prepareTopUpRecheck(
    intentId: string,
    walletId: string,
  ): Promise<{
    execute: (answer: IdempotentAnswer<TopUpResult>) => Promise<TopUpResult>;
    replay: () => Promise<TopUpResult>;
  }> {
    const intent = await this.ownIntent(intentId);
    if (intent.walletId !== walletId || !isTopUpCreator(intent)) throw RastaError.forbidden();
    const actor = getContext().userId;
    if (!actor) throw RastaError.unauthenticated();
    const target = await this.persistedCaptureTarget(intent, 'owner-recheck');
    if (!confirmsInterruptedCapture(this.provider, this.env, target, intent)) {
      throw topUpUnresolved(intent.id, intent.status);
    }
    return {
      execute: (answer) => this.recoverInterruptedCapture(intent, target, actor, answer),
      // Replaying the acknowledgement can only read an already posted credit.
      replay: () =>
        this.prisma.transaction(async (tx) => {
          const row = await this.lockCaptureIntent(tx, target, 'CAPTURED');
          if (
            row.transactionId !== intent.transactionId ||
            !confirmsInterruptedCapture(this.provider, this.env, target, row)
          ) {
            throw topUpUnresolved(row.id, row.status);
          }
          return this.capturedView(tx, row, target);
        }),
    };
  }

  private async persistedCaptureTarget(
    intent: PaymentIntent,
    source: 'owner-recheck' | 'reconciliation',
  ): Promise<CaptureTarget> {
    const wallet = await this.ownWallet(intent.walletId);
    if (
      !matchesPaymentWallet(intent, wallet) ||
      !refundTermsSchema.safeParse(intent).success ||
      !intent.requestHash ||
      !isMockReference(intent.id, intent.providerReference)
    ) {
      throw RastaError.forbidden();
    }
    const target: CaptureTarget = {
      source,
      intentId: intent.id,
      organizationId: intent.organizationId,
      providerReference: intent.providerReference,
      walletId: wallet.id,
      ledgerAccountId: wallet.ledgerAccountId,
      requestHash: intent.requestHash,
      idempotencyKey: intent.idempotencyKey,
      amountMinor: intent.amountMinor,
      currency: wallet.currency,
    };
    this.assertCaptureTarget(intent, target);
    return target;
  }

  private async recoverInterruptedCapture(
    intent: PaymentIntent,
    target: CaptureTarget,
    actor: string,
    answer?: IdempotentAnswer<TopUpResult>,
  ): Promise<TopUpResult> {
    if (!(await verifyInterruptedCapture(this.provider, this.env, target, intent))) {
      throw topUpUnresolved(intent.id, intent.status);
    }
    const recorded = await this.recordCaptureOrFindIt(target, actor, answer);
    if (recorded.captured) return recorded.captured;
    if (recorded.cause instanceof RastaError) throw recorded.cause;
    throw topUpUnresolved(intent.id, intent.status);
  }

  /**
   * Writes the capture, and when the write reports a failure, finds out
   * whether it committed before anyone compensates (Codex round 2 on #121, F1).
   *
   * An exception from a transaction is not proof it rolled back: PostgreSQL
   * can commit and the connection drop before the acknowledgement arrives.
   * Refunding the provider then left a credited wallet over a returned
   * charge. So the intent is read again in a fresh query: CAPTURED means the
   * write happened and its result is rebuilt; still AUTHORIZED, with no
   * top-up transaction for it, is the only state that may be compensated.
   * When even the re-read fails, the outcome is unknown and nothing is
   * compensated. The caller retains the key until the outcome is known.
   *
   * The metrics count a capture after this decision, outside it, so a failing
   * counter can never be mistaken for a failed write.
   *
   * A capture write that committed stored `answer` with it, so a committed
   * result found here is already its key's answer; one that rolled back took
   * its answer with it, and the path that follows stores another.
   */
  private async recordCaptureOrFindIt(
    intent: CaptureTarget,
    actor: string,
    answer: IdempotentAnswer<TopUpResult> | undefined,
  ): Promise<{ captured: TopUpResult; cause?: undefined } | { captured: null; cause: unknown }> {
    let captured: TopUpResult | null;
    let cause: unknown;
    try {
      const completed = await this.completeCapture(intent, actor, answer);
      if (!completed.posted) return { captured: completed.result };
      captured = completed.result;
    } catch (error) {
      // Reconciliation can win while an owner is saving their own answer.
      // Its commit alone cannot prove that the owner's answer committed.
      // Leave this retryable, without initiating compensation.
      if (isInterrupted(intent)) return { captured: null, cause: error };
      cause = error;
      captured = await this.committedCapture(intent).catch((readError: unknown) => {
        this.logger.error(
          `Payment intent ${intent.intentId}: the capture write failed and its outcome could ` +
            'not be read back; not compensating',
        );
        // Preserve integrity and access checks on the locked read. A lost
        // read is no evidence that the original ledger refusal was final.
        if (readError instanceof RastaError) throw readError;
        throw topUpUnresolved(intent.intentId);
      });
      if (captured) {
        this.logger.warn(
          `Payment intent ${intent.intentId}: the capture write reported a failure but had ` +
            'committed; returning the committed result',
        );
      }
    }
    if (!captured) return { captured: null, cause };

    transactionsCreatedTotal.inc({ service: SERVICE_NAME, type: 'WALLET_TOP_UP', source: 'api' });
    paymentIntentsTotal.inc({
      service: SERVICE_NAME,
      provider: this.provider.name,
      simulated: String(this.provider.simulated),
      outcome: 'CAPTURED',
    });
    return { captured };
  }

  /**
   * The committed result of a capture, or `null` when provably none was
   * written: the intent is not CAPTURED and no top-up transaction names it.
   * The two commit together, so disagreement between them is refused rather
   * than guessed at.
   *
   * Decided in its own transaction, behind the intent's row lock (Codex round
   * 3 on #121, H1). The capture write takes that lock first, so while its
   * COMMIT is still in flight this waits for it; plain reads could run inside
   * that window, see the old row, and let the caller refund a capture that
   * then became visible. Once the lock is granted the writer has resolved, and
   * the reads after it see what it left.
   */
  private async committedCapture(target: CaptureTarget): Promise<TopUpResult | null> {
    const { intentId } = target;
    return this.prisma.transaction(async (tx) => {
      const row = await this.lockCaptureIntent(tx, target);
      if (row.status === 'CAPTURED') return this.capturedView(tx, row, target);
      if (row.status !== 'AUTHORIZED') throw RastaError.internal('Inconsistent payment recovery');
      if (!row.transactionId && !(await this.hasTopUpTransaction(tx, target))) return null;
      throw RastaError.internal(`Payment intent ${intentId} disagrees with its top-up transaction`);
    });
  }

  /** Check both sides of the link while holding the intent lock. */
  private async hasTopUpTransaction(
    tx: ExtendedPrismaClient,
    target: CaptureTarget,
  ): Promise<boolean> {
    const transaction = await tx.transaction.findFirst({
      where: {
        organizationId: target.organizationId,
        sourceType: ECONOMIC_RECORDED_SOURCE_TYPES.PAYMENT_INTENT,
        sourceReference: target.intentId,
      },
      select: { id: true },
    });
    return transaction !== null;
  }

  private assertTopUpProvider(): void {
    if (this.provider.name !== MOCK_PROVIDER_NAME || this.provider.simulated !== true) {
      throw RastaError.internal('Inconsistent top-up provider');
    }
  }

  private assertCaptureTarget(intent: PaymentIntent, target: CaptureTarget): void {
    if (target.source === 'retry' || target.source === 'owner-recheck') assertTopUpCreator(intent);
    if (intent.requestHash !== target.requestHash) throw RastaError.idempotencyKeyReused();
    if (
      intent.id !== target.intentId ||
      intent.organizationId !== target.organizationId ||
      intent.walletId !== target.walletId ||
      intent.idempotencyKey !== target.idempotencyKey ||
      intent.amountMinor !== target.amountMinor ||
      intent.currency !== target.currency ||
      !matchesSimulatedProvider(intent, this.provider)
    ) {
      throw RastaError.internal('Inconsistent payment replay');
    }
    assertTopUpOutcome(intent, target);
  }

  private async lockCaptureIntent(
    tx: ExtendedPrismaClient,
    target: CaptureTarget,
    expectedStatus?: PaymentIntent['status'],
  ): Promise<PaymentIntent> {
    const { intentId, organizationId } = target;
    const status = await this.lockIntent(tx, intentId, organizationId);
    if (!status || (expectedStatus && status !== expectedStatus)) {
      throw RastaError.invalidStateTransition('PaymentIntent', String(status), 'CAPTURED');
    }
    const row = await tx.paymentIntent.findUniqueOrThrow({
      where: { id: intentId, organizationId },
    });
    this.assertCaptureTarget(row, target);
    if (row.status !== status) throw RastaError.internal('Inconsistent payment replay');
    return row;
  }

  private async lockCaptureWallet(
    tx: ExtendedPrismaClient,
    target: CaptureTarget,
  ): Promise<LockedWallet> {
    const wallet = await this.lockTopUpWallet(tx, target);
    if (wallet.status !== 'ACTIVE') throw RastaError.internal('Inconsistent payment wallet');
    return wallet;
  }

  private async lockTopUpWallet(
    tx: ExtendedPrismaClient,
    target: CaptureTarget,
  ): Promise<LockedWallet> {
    const [wallet] = await this.walletRepository.lock(tx, [target.walletId], target.organizationId);
    if (
      !wallet ||
      wallet.id !== target.walletId ||
      wallet.organizationId !== target.organizationId ||
      wallet.ledgerAccountId !== target.ledgerAccountId ||
      wallet.currency !== target.currency
    ) {
      throw RastaError.internal('Inconsistent payment wallet');
    }
    return wallet;
  }

  /**
   * The creator's stable identity — the token's issuer and IdP subject —
   * recorded beside `created_by` (ADR-064 § 6; Codex round 2 on #175). The
   * operator path proves separation of duties against it, because one person
   * can carry two platform user ids. The guard verifies exactly one issuer
   * (`OIDC_ISSUER_URL`). A caller with no subject (a service) records none,
   * and such an intent fails closed on the operator path.
   */
  private creatorIdentity(): { createdByIssuer?: string; createdBySubject?: string } {
    const subject = getContext().subject;
    return subject ? { createdByIssuer: this.env.OIDC_ISSUER_URL, createdBySubject: subject } : {};
  }

  /**
   * `SELECT … FOR UPDATE` on one intent, and its status. Raw, so the tenant
   * guard cannot scope it; it names the organization itself. The reconciler
   * takes the same lock first, so the order (intent, then wallet, then task)
   * is one order everywhere.
   */
  async lockIntent(
    tx: ExtendedPrismaClient,
    intentId: string,
    organizationId: string,
  ): Promise<string | undefined> {
    const [row] = await runUnscoped(
      'a raw row lock is filtered by the organization explicitly',
      () =>
        tx.$queryRaw<{ status: string }[]>`
          SELECT status::text AS status FROM payment_intent
          WHERE id = ${intentId} AND organization_id = ${organizationId}
          FOR UPDATE
        `,
    );
    return row?.status;
  }

  async topUpReplay(walletId: string, dto: TopUpDto): Promise<PaymentReplay<TopUpResult>> {
    const wallet = await this.ownWallet(walletId);
    return replayTopUp(
      this.prisma.client,
      wallet,
      dto,
      this.provider,
      this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
    );
  }

  /** Authorize before a key conflict could disclose prior use. Recheck the
   * current intent and wallet when inspecting either kind of recorded answer. */
  async refundReplayGuard(
    intentId: string,
    reason: string,
  ): Promise<ReplayGuard<unknown, RefundReplay>> {
    await this.ownIntent(intentId);
    return async (stored) => {
      const intent = await this.ownIntent(intentId);
      const wallet = await this.ownWallet(intent.walletId);
      return replayRefund(
        this.prisma.client,
        wallet,
        intent,
        reason,
        this.provider,
        stored !== undefined,
        this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
      );
    };
  }

  /**
   * A captured intent as the response that captured it. The balances are the
   * wallet's now, which a retry reads as current; the ids are the originals.
   */
  private async capturedView(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    target: CaptureTarget,
  ): Promise<TopUpResult> {
    if (intent.failureReason && REFUND_MARKERS.has(intent.failureReason)) {
      throw topUpUnresolved(intent.id, intent.status, intent.failureReason);
    }
    const wallet = await this.lockCaptureWallet(tx, target);
    const { transactionId, journalId } = await captureEvidence(
      tx,
      wallet,
      intent,
      this.provider,
      this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
      'CAPTURED',
    );
    return {
      paymentIntentId: intent.id,
      transactionId,
      journalId,
      status: 'CAPTURED',
      amountMinor: intent.amountMinor,
      currency: intent.currency,
      balances: {
        ledgerBalanceMinor: wallet.ledgerBalanceMinor,
        pendingBalanceMinor: wallet.pendingBalanceMinor,
        availableBalanceMinor: wallet.availableBalanceMinor,
      },
      provider: intent.provider,
      simulated: intent.simulated,
    };
  }

  /**
   * A same-key retry of a top-up (Codex round 2 on #121, F2).
   *
   * The API's idempotency store replays a completed response itself, so this
   * is reached when the first attempt ended in an error and released its
   * claim. A finished intent answers as it finished. One the provider captured
   * and the ledger did not credit (`CAPTURED_NOT_CREDITED`) is credited now,
   * when the wallet has the headroom — the provider declined the refund, so
   * it certainly still holds the money and is not asked again. A failed
   * credit remains unresolved. A lost fixture capture reply can also be
   * verified independently, before any refund could have been attempted.
   * Other in-flight outcomes require reconciliation
   * (ADR-064). That includes `CAPTURED_REFUND_UNKNOWN`: a refund that failed without
   * an answer may have returned the money, and crediting it here gave it
   * twice (U6).
   */
  private async resume(
    intent: PaymentIntent,
    target: CaptureTarget,
    actor: string,
    answer: IdempotentAnswer<TopUpResult> | undefined,
  ): Promise<TopUpResult> {
    // Check before even a status-specific refusal can disclose the intent.
    this.assertCaptureTarget(intent, target);
    if (intent.status === 'CAPTURED' || intent.status === 'FAILED') {
      return this.prisma.transaction(async (tx) => {
        const row = await this.lockCaptureIntent(tx, target, intent.status);
        if (row.transactionId !== intent.transactionId) {
          throw RastaError.internal('Inconsistent payment replay');
        }
        const result: TopUpResult =
          row.status === 'CAPTURED'
            ? await this.capturedView(tx, row, target)
            : await failedTopUpView(
                tx,
                await this.lockCaptureWallet(tx, target),
                row,
                this.provider,
              );
        await answer?.respond(tx, result);
        return result;
      });
    }
    // Refunded since: answering CAPTURED would describe money that went back
    // (round 3, M3). Terminal, and not replayable under this key.
    if (intent.status === 'REFUNDED') {
      throw RastaError.invalidStateTransition('PaymentIntent', 'REFUNDED', 'CAPTURED');
    }
    if (intent.status === 'AUTHORIZED' && intent.failureReason === null) {
      return this.recoverInterruptedCapture(
        intent,
        { ...target, source: 'owner-recheck' },
        actor,
        answer,
      );
    }
    // Once compensation started only a confirmed decline permits credit.
    if (intent.status !== 'AUTHORIZED' || intent.failureReason !== CAPTURED_NOT_CREDITED) {
      throw topUpUnresolved(intent.id, intent.status);
    }

    if (intent.transactionId !== null) throw RastaError.internal('Inconsistent payment recovery');
    const recorded = await this.recordCaptureOrFindIt(target, actor, answer);
    if (recorded.captured) return recorded.captured;
    // Preserve locked integrity and access checks. Credit failures are
    // classified at the wallet boundary, before the commit read-back.
    if (recorded.cause instanceof RastaError) throw recorded.cause;
    throw topUpUnresolved(intent.id, intent.status, CAPTURED_NOT_CREDITED);
  }

  private async requestRefund(request: RefundRequest): Promise<ConfirmedRefund> {
    this.assertTopUpProvider();
    if (
      !refundTermsSchema.safeParse(request).success ||
      !isMockReference(request.paymentIntentId, request.providerReference)
    ) {
      throw RastaError.internal('Inconsistent refund request');
    }
    // Keep the original terms private from mutations by the adapter.
    const reply = simulatedRefund.safeParse(await this.provider.refund({ ...request }));
    this.assertTopUpProvider();
    if (!reply.success || !matchesRefundAttempt(reply.data, { ...request, simulated: true })) {
      throw RastaError.internal('Inconsistent refund response');
    }
    return reply.data;
  }

  /**
   * The provider captured the money and the ledger could not record it.
   *
   * The reservation above makes the balance limit unreachable for concurrent
   * top-ups, but another credit (a settlement to this wallet, a reward) can
   * still land between the reservation and the capture, and a database fault
   * can fail the write. Leaving the provider CAPTURED over an intent still
   * AUTHORIZED is the one outcome that must not happen (Codex review of
   * PR #121, finding 1): the payer is charged and nothing is credited.
   *
   * So the capture is refunded at the provider and the intent recorded
   * FAILED, which is the response a retry with the same key then replays. It
   * is not the compensating movement docs/08 § 8.6 forbids: no ledger entry
   * was written, so there is nothing of ours to move — only the provider's
   * charge to return.
   *
   * When the refund does not succeed, the intent stays AUTHORIZED (the
   * lifecycle constraint forbids calling it FAILED while money may be held),
   * holds its reserved headroom, `PAYMENT_CAPTURE_UNRECONCILED` announces it in
   * the same transaction, and the caller keeps the original key. Which marker it keeps
   * depends on whether the provider *answered* (ADR-064, U6):
   *
   *   - it declined the refund: the capture is certainly still held, so
   *     `CAPTURED_NOT_CREDITED`, and a same-key retry credits it once the
   *     wallet has room ({@link resume});
   *   - the call timed out, or the reply was lost or malformed: the
   *     provider may have refunded, so `CAPTURED_REFUND_UNKNOWN`, and nothing
   *     credits it. Crediting a capture the payer already has back would give
   *     the money twice. An `UNCREDITED_REFUND` reconciliation task is opened
   *     with the marker; the reconciler (ADR-064 step B2) asks the provider
   *     and fails the intent or makes it creditable.
   */
  private async returnUncreditedCapture(
    target: CaptureTarget,
    cause: unknown,
    answer: IdempotentAnswer<TopUpResult> | undefined,
  ): Promise<TopUpResult> {
    const {
      intentId,
      walletId,
      organizationId,
      amountMinor,
      currency,
      providerReference,
      idempotencyKey,
    } = target;
    const reason = isWalletBalanceLimit(cause) ? WALLET_BALANCE_LIMIT : CAPTURE_NOT_CREDITED;
    this.logger.error(
      `Payment intent ${intentId} was captured but could not be credited (${reason}); ` +
        'refunding it at the provider',
    );

    // Three outcomes, not two (ADR-064, U6): a call that failed without an
    // answer is not a refusal. It was treated as one, and a same-key retry
    // then credited a capture the provider may already have returned.
    const result = await this.requestRefund({
      paymentIntentId: intentId,
      providerReference,
      amountMinor,
      currency,
      idempotencyKey: `${idempotencyKey}:uncredited`,
      reason: 'the capture could not be credited to the wallet',
    }).catch(() => null);
    const refund = result?.outcome ?? 'UNKNOWN';

    if (refund !== 'REFUNDED') {
      const marker = refund === 'DECLINED' ? CAPTURED_NOT_CREDITED : CAPTURED_REFUND_UNKNOWN;
      // The mark and its alert commit together (Codex round 2 on #121, F2):
      // a stranded capture is never recorded without being announced.
      await this.prisma.transaction(async (tx) => {
        const row = await this.lockCaptureIntent(tx, target, 'AUTHORIZED');
        if (row.failureReason !== null || row.transactionId !== null) {
          throw RastaError.internal('Inconsistent uncredited capture');
        }
        // The decline that makes it creditable, kept with it (#1017 r3): the
        // database moves no intent to CAPTURED_NOT_CREDITED without it.
        if (result?.outcome === 'DECLINED') {
          await this.reconciliation.recordOutcome(tx, {
            organizationId,
            paymentIntentId: intentId,
            kind: 'UNCREDITED_REFUND',
            attemptKey: `${idempotencyKey}:uncredited`,
            outcome: 'DECLINED',
            providerReference: result.providerReference,
          });
        }
        await tx.paymentIntent.update({
          where: { id: intentId, organizationId },
          data: { failureReason: marker },
        });
        // Only the unanswered refund needs the provider asked again (ADR-064
        // step B): a declined one is credited by a same-key retry.
        if (marker === CAPTURED_REFUND_UNKNOWN) {
          await this.reconciliation.open(tx, {
            organizationId,
            paymentIntentId: intentId,
            kind: 'UNCREDITED_REFUND',
            outcome: 'PROVIDER_OUTCOME_UNKNOWN',
            due: 'GRACE',
          });
        }
        await this.ledger.enqueue(tx, {
          eventName: ECONOMIC_EVENTS.PAYMENT_CAPTURE_UNRECONCILED,
          aggregateId: intentId,
          organizationId,
          payload: {
            paymentIntentId: intentId,
            organizationId,
            walletId,
            amountMinor: formatMinor(amountMinor),
            currency,
            provider: this.provider.name,
            simulated: this.provider.simulated,
            reason,
            providerRefund: refund,
            detectedAt: new Date().toISOString(),
          },
        });
      });
      paymentIntentsTotal.inc({
        service: SERVICE_NAME,
        provider: this.provider.name,
        simulated: String(this.provider.simulated),
        outcome: marker,
      });
      this.logger.error(
        refund === 'DECLINED'
          ? `Payment intent ${intentId} is captured at the provider and not credited (${reason}); ` +
              'the provider declined the refund. A same-key retry credits it once the wallet ' +
              'has room; otherwise it needs a person'
          : `Payment intent ${intentId} is captured and not credited (${reason}), and the ` +
              'provider refund failed without an answer: the provider may have refunded. ' +
              'Nothing credits it until the provider state is established; it needs a person',
      );
      throw topUpUnresolved(intentId, 'AUTHORIZED', marker);
    }

    return this.fail(target, 'AUTHORIZED', reason, answer);
  }

  /**
   * Records a successful capture: the transaction, the journal, the balance
   * and the event, in one transaction.
   *
   * The `WALLET_TOP_UP` transaction row is written directly in `SETTLED`
   * rather than walked through the lifecycle. The money genuinely arrived and
   * there is no counterparty and nothing pending, so a state walk would be
   * theatre — and every intermediate state would be a state the row was never
   * really in.
   */
  private async completeCapture(
    target: CaptureTarget,
    actor: string,
    answer: IdempotentAnswer<TopUpResult> | undefined,
  ): Promise<{ result: TopUpResult; posted: boolean }> {
    const { intentId, walletId, organizationId, amountMinor, currency } = target;
    const stop = financialTransactionDuration.startTimer({
      service: SERVICE_NAME,
      operation: 'top-up',
    });

    try {
      return await this.prisma.transaction(async (tx) => {
        // The intent's row lock first, held to COMMIT: a read-back after an
        // ambiguous failure waits on it (round 3, H1). And only an AUTHORIZED
        // intent is captured, so two resumes of one intent cannot both credit.
        const interrupted = isInterrupted(target);
        const row = await this.lockCaptureIntent(
          tx,
          target,
          interrupted ? undefined : 'AUTHORIZED',
        );
        // The row lock cannot freeze the local fixture. Recheck its synchronous proof
        // after waiting for the wallet and before committing a credit or a receipt.
        const assertRecoveryEvidence = (intent: PaymentIntent): void => {
          if (interrupted && !confirmsInterruptedCapture(this.provider, this.env, target, intent)) {
            throw topUpUnresolved(intentId, row.status);
          }
        };
        if (interrupted) {
          assertRecoveryEvidence(row);
          if (row.status === 'CAPTURED') {
            const result = await this.capturedView(tx, row, target);
            await answer?.respond(tx, result);
            assertRecoveryEvidence(row);
            return { result, posted: false };
          }
          if (await this.hasTopUpTransaction(tx, target)) {
            throw topUpUnresolved(intentId, row.status);
          }
        }
        if (
          row.status !== 'AUTHORIZED' ||
          row.transactionId !== null ||
          (target.source === 'retry' && row.failureReason !== CAPTURED_NOT_CREDITED)
        ) {
          throw RastaError.internal('Inconsistent payment recovery');
        }
        const locked = await this.lockCaptureWallet(tx, target);
        assertRecoveryEvidence(row);

        const capturedAt = new Date();
        const transactionId = `${ID_PREFIXES.transaction}_${ulid()}`;

        await runUnscoped('a top-up transaction has no counterparty organization', () =>
          tx.transaction.create({
            data: {
              id: transactionId,
              organizationId,
              counterpartyOrganizationId: null,
              transactionType: 'WALLET_TOP_UP',
              status: 'SETTLED',
              grossAmountMinor: amountMinor,
              commissionAmountMinor: 0n,
              netAmountMinor: amountMinor,
              currency,
              occurredAt: capturedAt,
              settledAt: capturedAt,
              sourceType: ECONOMIC_RECORDED_SOURCE_TYPES.PAYMENT_INTENT,
              sourceReference: intentId,
              correlationId: getContext().correlationId,
              createdBy: actor,
            },
          }),
        );

        const credited = await this.wallets
          .credit(tx, {
            wallet: locked,
            amountMinor,
            counterpartPurpose: 'PAYMENT_CLEARING',
            journalType: 'WALLET_TOP_UP',
            description: `Top-up ${intentId}`,
            transactionId,
            postedBy: actor,
          })
          .catch((cause: unknown) => {
            // Only the first delivery can initiate compensation.
            if (target.source !== 'initial')
              throw topUpUnresolved(intentId, 'AUTHORIZED', row.failureReason ?? undefined);
            throw cause;
          });

        const updated = await tx.paymentIntent.update({
          where: { id: intentId, organizationId },
          // Resolved: a stranded marker does not outlive its recovery (M1).
          data: { status: 'CAPTURED', capturedAt, transactionId, failureReason: null },
        });

        this.assertCaptureTarget(updated, target);
        const evidence = await captureEvidence(
          tx,
          locked,
          updated,
          this.provider,
          this.ledger.ownerOf('PAYMENT_CLEARING', locked.organizationId),
          'CAPTURED',
        );
        if (
          updated.status !== 'CAPTURED' ||
          evidence.transactionId !== transactionId ||
          evidence.journalId !== credited.journalId
        ) {
          throw RastaError.internal('Inconsistent payment recovery');
        }

        await this.ledger.enqueue(tx, {
          eventName: ECONOMIC_EVENTS.PAYMENT_COMPLETED,
          aggregateId: intentId,
          organizationId,
          payload: {
            paymentIntentId: intentId,
            organizationId,
            walletId,
            transactionId,
            journalId: credited.journalId,
            amountMinor: formatMinor(amountMinor),
            currency,
            provider: this.provider.name,
            simulated: this.provider.simulated,
            completedAt: capturedAt.toISOString(),
          },
        });

        const captured: TopUpResult = {
          paymentIntentId: intentId,
          transactionId,
          journalId: credited.journalId,
          status: 'CAPTURED',
          amountMinor,
          currency,
          balances: credited.balances,
          provider: this.provider.name,
          simulated: this.provider.simulated,
        };
        await answer?.respond(tx, captured);
        assertRecoveryEvidence(updated);
        return { result: captured, posted: true };
      });
    } finally {
      stop();
    }
  }

  /**
   * Records a provider failure.
   *
   * No ledger movement at all: nothing arrived, so there is nothing to
   * balance. `PAYMENT_FAILED` carries a failure *code* rather than the
   * provider's message, because the message may contain an instrument
   * reference and this payload is retained in a log every service can read
   * (AGENTS.md S-09).
   */
  private async fail(
    target: CaptureTarget,
    stage: 'CREATED' | 'AUTHORIZED',
    reason: string,
    answer: IdempotentAnswer<TopUpResult> | undefined,
  ): Promise<TopUpResult> {
    const failed = await this.prisma.transaction(async (tx) => {
      const intent = await this.lockCaptureIntent(tx, target);
      // A freeze during compensation must still allow recording the return.
      // No wallet money moves, as in FAIL_UNCREDITED reconciliation.
      const wallet = await this.lockTopUpWallet(tx, target);
      const result = await this.recordFailure(tx, intent, wallet, stage, reason);
      await answer?.respond(tx, result);
      return result;
    });

    paymentIntentsTotal.inc({
      service: SERVICE_NAME,
      provider: this.provider.name,
      simulated: String(this.provider.simulated),
      outcome: 'FAILED',
    });

    this.logger.warn(`Payment intent ${target.intentId} failed: ${reason}`);

    return failed;
  }

  /**
   * The write {@link fail} makes, in the caller's transaction: FAILED, the
   * code, and `PAYMENT_FAILED`. Also the reconciler's, for an uncreditable
   * capture the provider did refund (ADR-064 step B2) — the same write, not a
   * copy of it. No ledger movement: nothing was credited.
   */
  async recordFailure(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    wallet: LockedWallet,
    stage: 'CREATED' | 'AUTHORIZED' | typeof CAPTURED_REFUND_UNKNOWN,
    reason: string,
  ): Promise<TopUpResult> {
    this.assertTopUpProvider();
    const status = stage === CAPTURED_REFUND_UNKNOWN ? 'AUTHORIZED' : stage;
    const marker = stage === CAPTURED_REFUND_UNKNOWN ? stage : null;
    if (
      intent.status !== status ||
      intent.failureReason !== marker ||
      intent.transactionId !== null ||
      intent.capturedAt !== null ||
      intent.refundedAt !== null ||
      intent.failedAt !== null
    ) {
      throw RastaError.internal('Inconsistent payment failure');
    }

    const failedAt = new Date();
    const updated = await tx.paymentIntent.update({
      where: {
        id: intent.id,
        organizationId: intent.organizationId,
        status,
        failureReason: marker,
        AND: { transactionId: null, capturedAt: null, failedAt: null, refundedAt: null },
        walletId: intent.walletId,
        amountMinor: intent.amountMinor,
        currency: intent.currency,
        provider: intent.provider,
        simulated: intent.simulated,
        providerReference: intent.providerReference,
      },
      data: { status: 'FAILED', failedAt, failureReason: reason },
    });
    if (
      !samePaymentTarget(updated, intent) ||
      updated.requestHash !== intent.requestHash ||
      updated.failureReason !== reason ||
      updated.failedAt?.getTime() !== failedAt.getTime() ||
      updated.capturedAt !== null ||
      updated.refundedAt !== null
    ) {
      throw RastaError.internal('Inconsistent payment failure');
    }

    // A credit may name the intent even if its transactionId is missing.
    // Apply the same evidence check as a retry before either durable output.
    const failed = await failedTopUpView(tx, wallet, updated, this.provider);
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.PAYMENT_FAILED,
      aggregateId: updated.id,
      organizationId: updated.organizationId,
      payload: {
        paymentIntentId: updated.id,
        organizationId: updated.organizationId,
        amountMinor: formatMinor(updated.amountMinor),
        currency: updated.currency,
        provider: updated.provider,
        simulated: updated.simulated,
        // Only reconciliation pairs CAPTURE_NOT_CREDITED with UNCREDITED_REFUNDED.
        // Preserve the original failure evidence for storage and same-key replay.
        reason:
          stage === 'AUTHORIZED' && reason === CAPTURE_NOT_CREDITED ? CAPTURE_COMPENSATED : reason,
        failedAt: updated.failedAt.toISOString(),
      },
    });
    return failed;
  }

  /**
   * Refunds a captured top-up.
   *
   * Posts a **reversal** of the top-up journal, which is the one correction
   * mechanism this ledger has (AGENTS.md A-06): the entries are mirrored, the
   * history is untouched, and the wallet returns to exactly the balance it had
   * before. The `WALLET_TOP_UP` transaction stays `SETTLED` — it really did
   * happen — and the ledger shows both the top-up and its reversal, which is
   * what an auditor needs to see.
   *
   * ## Three steps, and why the money is held between them (ADR-064, R2)
   *
   * The balance used to be checked after `provider.refund`: a spent top-up
   * was returned to the payer, the ledger then refused the reversal, and the
   * wallet kept the value. Checking first is not enough on its own, because
   * the provider call holds no lock and a spend can commit while it runs. So:
   *
   *   1. **Request** — under the intent's row lock and then the wallet's, the
   *      amount is **held** in escrow through the ordinary hold path
   *      (ADR-034; `placeHold` refuses `INSUFFICIENT_BALANCE`) and the intent
   *      is marked `REFUND_REQUESTED`. A concurrent spend now fails on the
   *      hold, not the reversal.
   *   2. **Ask** the provider, outside any transaction.
   *   3. **Record** — refunded: the hold is returned to the wallet and the
   *      top-up reversed, in one transaction under the same locks, with the
   *      balance checked again as a defence. Declined: the hold is returned
   *      and the marker cleared.
   *
   * Anything that leaves the outcome unrecorded leaves the hold in place and
   * the intent marked, so it is never lost and never repeated blindly:
   *
   *   - the provider call fails without an answer → `REFUND_UNKNOWN`, with
   *     `PAYMENT_REFUND_UNRECONCILED` in the same transaction; a second refund
   *     is refused until the provider's state is established (the reconciler
   *     or a person, ADR-064);
   *   - the provider refunded and step 3 failed → `REFUNDED_NOT_REVERSED`,
   *     announced the same way; a retry performs step 3 alone, without asking
   *     the provider again;
   *   - the provider declined and returning the hold failed →
   *     `REFUND_DECLINED_RELEASE_PENDING`, announced the same way; a retry
   *     only returns the hold, and the provider is never asked again;
   *   - a crash anywhere after step 1 → `REFUND_REQUESTED` with the hold,
   *     which a second refund also refuses.
   *
   * `answer`, for an idempotent request, is stored in the transaction that
   * ends it: step 3's reversal, or the return of a declined refund's hold with
   * its terminal refusal. A failure after either commit replays that outcome;
   * it never frees the key for a second request to the provider.
   */
  async refund(
    intentId: string,
    reason: string,
    answer?: IdempotentAnswer<RefundResultView>,
  ): Promise<RefundResultView> {
    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;

    const intent = await this.ownIntent(intentId);
    if (intent.status !== 'CAPTURED') {
      throw RastaError.invalidStateTransition('PaymentIntent', intent.status, 'REFUNDED');
    }

    const providerReference = intent.providerReference;
    if (
      !matchesSimulatedProvider(intent, this.provider) ||
      !refundTermsSchema.safeParse(intent).success ||
      !isMockReference(intent.id, providerReference)
    ) {
      throw RastaError.internal('Inconsistent refund target');
    }

    // 1. Request: hold the money and mark the intent, together.
    const requested = await this.prisma.transaction(async (tx) => {
      const { intent: row, wallet } = await this.lockForRefund(tx, intent);
      // Declined by the provider, and the held amount not yet returned: this
      // call returns it and does nothing else — the decline is known, so the
      // provider is never asked again (round 2 on #143, finding 1).
      if (row.failureReason === REFUND_DECLINED_RELEASE_PENDING) {
        await this.returnDeclinedHold(tx, row, wallet, actor);
        await this.closeDeclined(tx, row, actor);
        const refusal = new TerminalRefusalError(
          'REFUND_DECLINED_EARLIER',
          REFUND_REFUSALS.REFUND_DECLINED_EARLIER,
          { paymentIntentId: intentId, outcome: 'REFUND_DECLINED' },
        );
        await answer?.refuse(tx, refusal);
        return { row, next: 'RELEASED' as const, refusal };
      }
      // Refunded at the provider by an earlier attempt that could not record
      // it: the hold is still there, and only step 3 is retried — once the
      // wallet is ACTIVE (PM ruling, round 2 on #143). Until then the caller
      // is told the provider has refunded, not that nothing was sent (Codex
      // PR-480 r2, N1).
      if (row.failureReason === REFUNDED_NOT_REVERSED) {
        if (wallet.status !== 'ACTIVE') throw refundReversalPending(intentId, wallet);
        return { row, next: 'RECORD' as const };
      }
      // Outcome unknown: an aged REFUND_REQUESTED or a REFUND_UNKNOWN keeps
      // its hold (money safe, never lost or credited twice) and every later
      // refund is refused here, whatever the wallet's status — the provider
      // may have refunded, so this is not the refusal of a refund never
      // sent. Each has an open reconciliation task (ADR-064 step B1); the
      // reconciler (step B2) asks the provider and resolves it under the
      // intent and wallet locks, or escalates it to a person
      // (docs/runbooks/payment-refund-stuck.md).
      if (row.failureReason === REFUND_REQUESTED || row.failureReason === REFUND_UNKNOWN) {
        throw refundUnresolved(intentId, row.failureReason);
      }
      // No money leaves a frozen wallet (PM ruling, round 2 on #143). Refused
      // before any hold or provider call; the intent stays refundable once the
      // wallet is active again. Returning a declined refund's hold, above,
      // moves money back *into* the wallet and is still allowed.
      if (wallet.status !== 'ACTIVE') throw refundWalletNotActive(intentId, wallet);
      const source = await captureEvidence(
        tx,
        wallet,
        row,
        this.provider,
        this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
        'CAPTURED',
      );
      const { holdId } = await this.wallets.placeHold(tx, {
        wallet,
        amountMinor: row.amountMinor,
        reference: intentId,
        referenceType: REFUND_HOLD_REFERENCE_TYPE,
        transactionId: source.transactionId,
        placedBy: actor,
      });
      // Before the provider is asked for this currency: step 3 could not record a
      // refund this hold does not secure, and by then the provider has acted.
      const hold = await this.walletRepository.findHoldById(tx, holdId, row.organizationId);
      if (
        !hold ||
        !matchesPaymentRefundHold(hold, row, wallet, holdId) ||
        !(await this.walletRepository.isHoldFunded(tx, holdId))
      ) {
        throw RastaError.businessRule(HOLD_NOT_FUNDED, { holdId });
      }
      await tx.paymentIntent.update({
        where: { id: intentId, organizationId },
        data: { failureReason: REFUND_REQUESTED },
      });
      // Its task, with the hold: whatever happens after this COMMIT, something
      // comes back to look. Due only after the grace, so the reconciler stays
      // away from the provider call this request is about to make.
      await this.reconciliation.open(tx, {
        organizationId,
        paymentIntentId: intentId,
        kind: 'REFUND',
        outcome: REFUND_REQUESTED,
        due: 'GRACE',
      });
      return { row, next: 'ASK' as const, source, holdId };
    });

    if (requested.next === 'RELEASED') throw requested.refusal;

    // 2. Ask the provider.
    if (requested.next === 'ASK') {
      let providerResult: ConfirmedRefund;
      try {
        providerResult = await this.requestRefund({
          paymentIntentId: intentId,
          providerReference,
          amountMinor: requested.row.amountMinor,
          currency: requested.row.currency,
          idempotencyKey: refundAttemptKey(requested.row),
          reason,
        });
      } catch (error) {
        await this.markRefundUnresolved(requested.row, REFUND_UNKNOWN, 'PROVIDER_OUTCOME_UNKNOWN');
        throw error;
      }
      // The answer, kept before anything acts on it (#1017 r3): the effect, or
      // the marker when the effect fails, rests on it, and it outlives either
      // rolling back. Should this write fail, the intent keeps REFUND_REQUESTED
      // and its hold, and the reconciler asks again.
      await this.reconciliation.recordOutcome(this.prisma.client, {
        organizationId,
        paymentIntentId: intentId,
        kind: 'REFUND',
        attemptKey: refundAttemptKey(requested.row),
        outcome: providerResult.outcome,
        providerReference: providerResult.providerReference,
      });

      if (providerResult.outcome === 'DECLINED') {
        const context = {
          intentId,
          code: failureCodeFrom(providerResult.failureCode, 'REFUND_DECLINED'),
        };
        const refusal = new TerminalRefusalError(
          'REFUND_DECLINED',
          REFUND_REFUSALS.REFUND_DECLINED,
          context,
        );
        // The decline is known. Should returning the hold fail, that fact is
        // recorded rather than lost: without it the intent would sit in
        // REFUND_REQUESTED, every later refund refused, and nothing announced.
        let released = true;
        await this.releaseDeclinedRefund(
          requested.row,
          requested.holdId,
          actor,
          answer && ((tx) => answer.refuse(tx, refusal)),
        ).catch(async () => {
          released = false;
          this.logger.error(
            `Payment intent ${intentId}: the provider declined the refund and returning the ` +
              'held amount failed',
          );
          await this.markRefundUnresolved(
            requested.row,
            REFUND_DECLINED_RELEASE_PENDING,
            'PROVIDER_DECLINED_RELEASE_PENDING',
          );
        });
        // Terminal only once the held amount is back: while the release is
        // pending, a same-key retry is what returns it, so that refusal is
        // released with its key like any other.
        if (!released) {
          throw RastaError.businessRule(REFUND_REFUSALS.REFUND_DECLINED.message, context);
        }
        throw refusal;
      }
    }

    // 3. Record: return the hold and reverse the top-up, together.
    try {
      const result = await this.prisma.transaction(async (tx) => {
        const { intent: row, wallet } = await this.lockForRefund(tx, requested.row);
        if (row.failureReason !== REFUND_REQUESTED && row.failureReason !== REFUNDED_NOT_REVERSED) {
          throw RastaError.internal(`Payment intent ${intentId} lost its refund marker`);
        }
        const view = await this.recordRefund(
          tx,
          row,
          wallet,
          actor,
          reason,
          requested.next === 'ASK' ? requested.source : undefined,
          requested.holdId,
        );
        await this.reconciliation.close(tx, {
          organizationId,
          paymentIntentId: intentId,
          resolution: 'REFUNDED',
          resolvedBy: actor,
        });
        await answer?.respond(tx, view);
        return view;
      });
      paymentIntentsTotal.inc({
        service: SERVICE_NAME,
        provider: this.provider.name,
        simulated: String(this.provider.simulated),
        outcome: 'REFUNDED',
      });
      return result;
    } catch (error) {
      const failure = reversalFailure(error);
      await this.markRefundUnresolved(requested.row, REFUNDED_NOT_REVERSED, failure);
      // The provider has refunded and the recording transaction refused and
      // rolled back: the reversal is pending, not refused before the provider
      // was asked — which the plain wallet or balance refusal would say
      // (Codex PR-480 r2, N1). Any other failure may not have rolled back
      // (a COMMIT whose answer was lost) and is passed on as it is.
      if (failure !== 'REVERSAL_FAILED') {
        throw refundReversalPending(intentId, undefined, failure, error);
      }
      throw error;
    }
  }

  /**
   * Step 3 of a refund, in the caller's transaction: the hold goes back to the
   * wallet, the top-up is reversed, the balance is recomputed from the ledger,
   * and the intent is REFUNDED. The caller holds the intent's and the wallet's
   * locks and has checked the marker; it closes the task.
   *
   * The reconciler runs this same method for a refund the provider made
   * (ADR-064 step B2): one reversal path, not two.
   *
   * The reversal takes money out of the wallet, so the wallet must be ACTIVE
   * here, on the row this transaction locked. Step 1's check does not carry
   * over: its COMMIT released the lock, and a freeze committed during the
   * provider call, or between a retry's two transactions, would otherwise be
   * reversed past (Codex PR-480 r1, R1). Refused, nothing in this transaction
   * is written: the hold stays and the intent keeps its marker, which the
   * request path turns into `REFUNDED_NOT_REVERSED` — the state the reconciler
   * already waits on (`WALLET_NOT_ACTIVE`) until the wallet is active again,
   * while its task is PENDING; past the age limit it is escalated to a person
   * (docs/runbooks/payment-refund-stuck.md § 2).
   */
  async recordRefund(
    tx: ExtendedPrismaClient,
    row: PaymentIntent,
    wallet: LockedWallet,
    actor: string,
    reason: string,
    expected?: RefundSource,
    expectedHoldId?: string,
  ): Promise<RefundResultView> {
    if (wallet.status !== 'ACTIVE') throw refundWalletNotActive(row.id, wallet);
    // The provider call ran outside the locks. Re-prove the source even on
    // reconciliation, which has no in-memory snapshot from the request.
    const source = await captureEvidence(
      tx,
      wallet,
      row,
      this.provider,
      this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
      'CAPTURED',
    );
    if (
      expected &&
      (expected.journalId !== source.journalId ||
        expected.transactionId !== source.transactionId ||
        expected.walletAccountId !== source.walletAccountId ||
        expected.clearingAccountId !== source.clearingAccountId ||
        expected.amountMinor !== source.amountMinor ||
        expected.currency !== source.currency)
    )
      throw RastaError.internal('Refund source changed');
    const released = await this.returnRefundHold(
      tx,
      row,
      wallet,
      actor,
      `Returned for the refund of payment ${row.id}`,
      expectedHoldId,
    );
    // A defence, not the guard: the hold already reserved this amount.
    assertSufficient(wallet.id, released, row.amountMinor);

    const reversal = await this.ledger.reverse(
      tx,
      source.journalId,
      refundReason(row.id, reason),
      actor,
    );
    await assertPostedRefund(
      tx,
      row,
      source,
      this.ledger.ownerOf('PAYMENT_CLEARING', wallet.organizationId),
      reversal.id,
      reason,
    );

    const balances = await this.walletRepository.recomputeFromLedger(tx, wallet);

    const refundedAt = new Date();
    await tx.paymentIntent.update({
      where: { id: row.id, organizationId: row.organizationId },
      // Resolved: the marker does not outlive the refund it described.
      data: { status: 'REFUNDED', refundedAt, failureReason: null },
    });
    // Announced in the transaction that records it (ADR-064 § 9): every path
    // to a refund — the operator's request, the reconciler, an approved
    // operator resolution — ends here, so it is announced once, and never for
    // a refund the ledger does not hold.
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.PAYMENT_REFUNDED,
      aggregateId: row.id,
      organizationId: row.organizationId,
      payload: {
        paymentIntentId: row.id,
        organizationId: row.organizationId,
        walletId: row.walletId,
        amountMinor: formatMinor(row.amountMinor),
        currency: row.currency,
        reversalJournalId: reversal.id,
        refundedBy: actor,
        provider: this.provider.name,
        simulated: this.provider.simulated,
        refundedAt: refundedAt.toISOString(),
      },
    });

    return {
      paymentIntentId: row.id,
      reversalJournalId: reversal.id,
      amountMinor: row.amountMinor,
      currency: row.currency,
      balances,
      provider: this.provider.name,
      simulated: this.provider.simulated,
      refundedAt,
    };
  }

  /**
   * The intent, still CAPTURED, and its wallet — under the intent's row lock
   * and then the wallet's, the order `completeCapture` takes, held to COMMIT.
   */
  private async lockForRefund(
    tx: ExtendedPrismaClient,
    expected: PaymentIntent,
  ): Promise<{ intent: PaymentIntent; wallet: LockedWallet }> {
    const { id: intentId, organizationId } = expected;
    const status = await this.lockIntent(tx, intentId, organizationId);
    if (status === undefined) throw RastaError.notFound('PaymentIntent', intentId);
    if (status !== 'CAPTURED') {
      throw RastaError.invalidStateTransition('PaymentIntent', status, 'REFUNDED');
    }
    const intent = await tx.paymentIntent.findUniqueOrThrow({
      where: { id: intentId, organizationId },
    });
    if (
      intent.status !== status ||
      !matchesSimulatedProvider(intent, this.provider) ||
      !sameRefundTarget(intent, expected)
    ) {
      throw RastaError.internal('Inconsistent refund target');
    }
    const [wallet] = await this.walletRepository.lock(tx, [intent.walletId], organizationId);
    if (!wallet || !matchesPaymentWallet(intent, wallet)) {
      throw RastaError.internal('Inconsistent refund wallet');
    }
    return { intent, wallet };
  }

  /** The active hold a refund of this intent placed. */
  private async returnRefundHold(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    wallet: LockedWallet,
    actor: string,
    note: string,
    expectedHoldId?: string,
  ): Promise<Balances> {
    const hold = await this.walletRepository.findActiveHold(tx, {
      walletId: wallet.id,
      organizationId: wallet.organizationId,
      reference: intent.id,
      referenceType: REFUND_HOLD_REFERENCE_TYPE,
    });
    if (!hold || !matchesPaymentRefundHold(hold, intent, wallet, expectedHoldId)) {
      throw RastaError.internal('Missing or inconsistent payment refund hold');
    }
    const returned = await this.wallets.refundHold(tx, {
      wallet,
      intent,
      holdId: hold.id,
      referenceType: REFUND_HOLD_REFERENCE_TYPE,
      transactionId: topUpTransactionOf(intent),
      note,
      resolvedBy: actor,
    });
    if (!returned || returned.amountMinor !== intent.amountMinor) {
      throw RastaError.internal('Payment refund hold was not returned in full');
    }
    return returned.balances;
  }

  /**
   * The provider declined: the held money goes back to the wallet and the
   * intent is an ordinary CAPTURED top-up again.
   *
   * Should this write fail, the intent keeps `REFUND_REQUESTED` and its hold
   * — money kept safe, and a second refund refused — rather than anything
   * being guessed. `refuse` stores the terminal refusal this decline is
   * answered with, in the same transaction as the hold's return.
   */
  private async releaseDeclinedRefund(
    intent: PaymentIntent,
    holdId: string,
    actor: string,
    refuse?: (tx: ExtendedPrismaClient) => Promise<void>,
  ): Promise<void> {
    await this.prisma.transaction(async (tx) => {
      const { intent: row, wallet } = await this.lockForRefund(tx, intent);
      if (row.failureReason === REFUND_REQUESTED) {
        await this.returnDeclinedHold(tx, row, wallet, actor, 'DECLINED', holdId);
        await this.closeDeclined(tx, row, actor);
      }
      await refuse?.(tx);
    });
  }

  /** The request path's close of a declined refund's task, in its release transaction. */
  private closeDeclined(tx: ExtendedPrismaClient, intent: PaymentIntent, actor: string) {
    return this.reconciliation.close(tx, {
      organizationId: intent.organizationId,
      paymentIntentId: intent.id,
      resolution: 'REFUND_DECLINED',
      resolvedBy: actor,
    });
  }

  /**
   * Returns the held amount of a declined refund to the wallet and clears the
   * marker. The caller holds the intent's and the wallet's locks, and closes
   * the task (the request path by intent, the reconciler fenced on its lease).
   *
   * While the marker remains, absence of an active hold cannot prove a
   * previous return. A committed return clears the marker atomically.
   */
  async returnDeclinedHold(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    wallet: LockedWallet,
    actor: string,
    because: 'DECLINED' | 'NOT_REACHED' = 'DECLINED',
    expectedHoldId?: string,
  ): Promise<void> {
    const note =
      because === 'DECLINED'
        ? `Returned: the provider declined the refund of payment ${intent.id}`
        : `Returned: the refund of payment ${intent.id} never reached the provider`;
    await this.returnRefundHold(tx, intent, wallet, actor, note, expectedHoldId);
    await tx.paymentIntent.update({
      where: { id: intent.id, organizationId: intent.organizationId },
      data: { failureReason: null },
    });
    // A decline is announced in the transaction that returns its hold (ADR-064
    // § 9). A retry sees the cleared marker. A refund that never reached the
    // provider is not a decline. And once per provider attempt (Codex on
    // #210): the same request replayed after its key was released places a new
    // hold, which this returns — but the provider answered the same refund key
    // with the decline already announced, so the claim below finds its row.
    if (because === 'DECLINED' && (await this.claimDeclineAnnouncement(tx, intent, actor))) {
      await this.ledger.enqueue(tx, {
        eventName: ECONOMIC_EVENTS.PAYMENT_REFUND_FAILED,
        aggregateId: intent.id,
        organizationId: intent.organizationId,
        payload: {
          paymentIntentId: intent.id,
          organizationId: intent.organizationId,
          walletId: intent.walletId,
          amountMinor: formatMinor(intent.amountMinor),
          currency: intent.currency,
          reason: 'PROVIDER_DECLINED',
          provider: this.provider.name,
          simulated: this.provider.simulated,
          failedAt: new Date().toISOString(),
        },
      });
    }
  }

  /**
   * Claims the announcement of this intent's refund decline, in the caller's
   * transaction: true when the row is new, false when the decline of this
   * provider refund key was announced already. The primary key of
   * `payment_refund_decline` decides it — `ON CONFLICT DO NOTHING`, so a
   * concurrent transaction waits for this one and then inserts nothing — and
   * the row rolls back with the event if the transaction does.
   */
  private async claimDeclineAnnouncement(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    actor: string,
  ): Promise<boolean> {
    const { count } = await tx.paymentRefundDecline.createMany({
      data: [
        {
          organizationId: intent.organizationId,
          paymentIntentId: intent.id,
          providerRefundKey: refundAttemptKey(intent),
          announcedBy: actor,
          announcedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    return count === 1;
  }

  /**
   * A refund whose outcome the ledger could not record: marked, rescheduled
   * and announced together (ADR-064, R2). The hold stays, so the money stays
   * safe.
   *
   * Decided behind the intent's row lock, and only from `REFUND_REQUESTED`:
   * a reversal whose COMMIT was in flight is seen as REFUNDED and left alone,
   * and a retry that fails the same way does not announce it twice. When even
   * this write fails, the intent keeps `REFUND_REQUESTED` and its hold, the
   * original error still propagates, and the log says why; its task, opened in
   * step 1, is still due after the grace.
   */
  private async markRefundUnresolved(
    intent: PaymentIntent,
    marker:
      typeof REFUND_UNKNOWN | typeof REFUNDED_NOT_REVERSED | typeof REFUND_DECLINED_RELEASE_PENDING,
    reason: 'PROVIDER_OUTCOME_UNKNOWN' | 'PROVIDER_DECLINED_RELEASE_PENDING' | ReversalFailure,
  ): Promise<void> {
    try {
      const marked = await this.prisma.transaction(async (tx) => {
        const status = await this.lockIntent(tx, intent.id, intent.organizationId);
        if (status !== 'CAPTURED') return false;
        const row = await tx.paymentIntent.findUniqueOrThrow({
          where: { id: intent.id, organizationId: intent.organizationId },
        });
        if (row.failureReason !== REFUND_REQUESTED || !sameRefundTarget(row, intent)) return false;

        await tx.paymentIntent.update({
          where: { id: intent.id, organizationId: intent.organizationId },
          data: { failureReason: marker },
        });
        // The task step 1 opened, rescheduled: a known outcome only needs
        // recording and is due now; an unanswered call waits the grace, as the
        // provider may still be working on it.
        await this.reconciliation.open(tx, {
          organizationId: intent.organizationId,
          paymentIntentId: intent.id,
          kind: 'REFUND',
          outcome: reason,
          due: marker === REFUND_UNKNOWN ? 'GRACE' : 'NOW',
        });
        await this.ledger.enqueue(tx, {
          eventName: ECONOMIC_EVENTS.PAYMENT_REFUND_UNRECONCILED,
          aggregateId: intent.id,
          organizationId: intent.organizationId,
          payload: {
            paymentIntentId: intent.id,
            organizationId: intent.organizationId,
            walletId: intent.walletId,
            amountMinor: formatMinor(intent.amountMinor),
            currency: intent.currency,
            provider: this.provider.name,
            simulated: this.provider.simulated,
            reason,
            detectedAt: new Date().toISOString(),
          },
        });
        return true;
      });
      if (!marked) return;
      paymentIntentsTotal.inc({
        service: SERVICE_NAME,
        provider: this.provider.name,
        simulated: String(this.provider.simulated),
        outcome: marker,
      });
      this.logger.error(UNRESOLVED_REFUND_LOG[marker](intent.id, reason));
    } catch {
      this.logger.error(
        `Payment intent ${intent.id}: a refund outcome (${reason}) could not be recorded; it ` +
          'keeps REFUND_REQUESTED and its hold',
      );
    }
  }

  async get(intentId: string): Promise<{
    intent: PaymentIntent;
    canRecheck?: true;
    creditJournal: PaymentJournalStatus;
    refundJournal: PaymentJournalStatus;
    refundJournalPostedAt: Date | null;
  }> {
    const intent = await this.ownIntent(intentId);
    if (intent.status !== 'REFUNDED' && intent.status !== 'CAPTURED') {
      const canRecheck =
        canCheckAuthorization(this.provider, this.env, intent) &&
        isTopUpCreator(intent) &&
        matchesSimulatedProvider(intent, this.provider) &&
        isMockReference(intent.id, intent.providerReference) &&
        !!intent.requestHash;
      return {
        intent,
        ...(canRecheck && { canRecheck: true as const }),
        creditJournal: null,
        refundJournal: null,
        refundJournalPostedAt: null,
      };
    }
    const posting = await this.verifiedPosting(intent);
    const refundJournalPostedAt = posting?.reversalPostedAt ?? null;
    return {
      intent,
      creditJournal: posting ? 'POSTED' : 'UNVERIFIED',
      refundJournal:
        intent.status === 'CAPTURED' ? null : refundJournalPostedAt ? 'POSTED' : 'UNVERIFIED',
      refundJournalPostedAt,
    };
  }

  // ADR-064. Only the matching reversal can supply the posting time. The
  // payment's refundedAt is recorded separately, after the ledger operation.
  private async verifiedPosting(
    intent: PaymentIntent,
  ): Promise<{ reversalPostedAt: Date | null } | null> {
    if (
      !intent.capturedAt ||
      intent.failedAt !== null ||
      intent.createdAt > intent.capturedAt ||
      (intent.status !== 'CAPTURED' && intent.status !== 'REFUNDED') ||
      (intent.status === 'CAPTURED' &&
        (!intent.authorizedAt ||
          intent.authorizedAt < intent.createdAt ||
          intent.authorizedAt > intent.capturedAt ||
          intent.refundedAt !== null)) ||
      (intent.status === 'REFUNDED' &&
        (!intent.refundedAt || intent.capturedAt > intent.refundedAt)) ||
      !isMockReference(intent.id, intent.providerReference)
    )
      return null;

    const wallet = await this.prisma.client.wallet.findUnique({
      where: { id: intent.walletId, organizationId: intent.organizationId },
      select: { id: true, organizationId: true, currency: true, ledgerAccountId: true },
    });
    if (!wallet) return null;
    const platformId = this.ledger.ownerOf('PAYMENT_CLEARING', intent.organizationId);
    try {
      assertTopUpOutcome(intent, { providerReference: intent.providerReference });
      const { reversalJournalId, reversalPostedAt } = await captureEvidence(
        this.prisma.client,
        wallet,
        intent,
        this.provider,
        platformId,
        intent.status,
      );
      return {
        reversalPostedAt:
          reversalJournalId &&
          reversalPostedAt &&
          intent.refundedAt &&
          reversalPostedAt >= intent.capturedAt &&
          reversalPostedAt <= intent.refundedAt
            ? reversalPostedAt
            : null,
      };
    } catch (error) {
      // Inconsistent evidence blocks replay, but the owner may still read the intent.
      if (error instanceof RastaError && error.code === ERROR_CODES.INTERNAL_ERROR) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Recover the identity of a web top-up even if its POST never returned.
   * The reservation precedes authorization and survives the replay window.
   * Never resume the payment here or infer its outcome from the reservation.
   */
  async topUpReference(
    walletId: string,
    idempotencyKey: string,
  ): Promise<{ paymentIntentId: string; amountMinor: string; currency: string }> {
    const { authType, issuer, subject, userId } = getContext();
    if (authType !== 'USER' || !userId?.trim() || !issuer?.trim() || !subject?.trim()) {
      throw RastaError.unauthenticated();
    }
    const organizationId = getOrganizationId();
    const wallet = await this.ownWallet(walletId);
    const intent = await this.prisma.client.paymentIntent.findFirst({
      where: {
        organizationId,
        walletId,
        idempotencyKey,
        createdByIssuer: issuer,
        createdBySubject: subject,
      },
    });
    if (
      !intent ||
      !matchesPaymentWallet(intent, wallet) ||
      intent.idempotencyKey !== idempotencyKey ||
      intent.createdByIssuer !== issuer ||
      intent.createdBySubject !== subject ||
      !matchesSimulatedProvider(intent, this.provider) ||
      !prefixedIdSchema(ID_PREFIXES.payment).safeParse(intent.id).success ||
      intent.amountMinor <= 0n ||
      intent.amountMinor > MAX_AMOUNT_MINOR ||
      intent.requestHash !== topUpRequestHash(walletId, intent.amountMinor, wallet.currency)
    ) {
      throw RastaError.notFound('PaymentIntent', walletId);
    }
    return {
      paymentIntentId: intent.id,
      amountMinor: formatMinor(intent.amountMinor),
      currency: intent.currency,
    };
  }

  /**
   * The acting organization's own intent, or `NOT_FOUND` — the check a refund
   * makes first, and the replay guard of a stored refund answer (review of
   * #287, finding 1).
   */
  async ownIntent(intentId: string): Promise<PaymentIntent> {
    const organizationId = getOrganizationId();
    const intent = await this.prisma.client.paymentIntent.findUnique({
      where: { id: intentId, organizationId },
    });
    if (!intent || intent.id !== intentId || intent.organizationId !== organizationId) {
      throw RastaError.notFound('PaymentIntent', intentId);
    }
    return intent;
  }

  /**
   * The acting organization's own wallet, or `NOT_FOUND` — the check a top-up
   * makes first, and the replay guard of a stored top-up answer (review of
   * #287, finding 1).
   */
  async ownWallet(walletId: string) {
    const wallet = await this.wallets.getById(walletId);
    if (wallet.id !== walletId || wallet.organizationId !== getOrganizationId()) {
      throw RastaError.notFound('Wallet', walletId);
    }
    return wallet;
  }

  /** This organization's intents, newest first. The cursor is resolved in the
   *  same scope as the page, so it cannot probe another tenant's intents
   *  (shared/cursor.ts). */
  async list({
    limit,
    cursor,
    unresolved,
    pendingRefund,
  }: ListPaymentsQuery): Promise<PaymentIntent[]> {
    const scope: Prisma.PaymentIntentWhereInput = { organizationId: getOrganizationId() };
    if (unresolved || pendingRefund) {
      const refund: Prisma.PaymentIntentWhereInput = {
        status: 'CAPTURED',
        failureReason: { in: [...REFUND_MARKERS] },
        refundedAt: null,
      };
      // Keep this disjunction separate from the keyset's own OR on later pages.
      scope.AND = pendingRefund
        ? refund
        : { OR: [{ status: { in: ['CREATED', 'AUTHORIZED'] } }, refund] };
    }
    const boundary = await resolveCursor(cursor, (id) =>
      this.prisma.client.paymentIntent
        .findFirst({ where: { ...scope, id }, select: { id: true, createdAt: true } })
        .then((row) => (row ? { at: row.createdAt, id: row.id } : null)),
    );
    return this.prisma.client.paymentIntent.findMany({
      where: boundary ? { ...scope, ...after('createdAt', boundary) } : scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  }
}

/**
 * A provider failure code as this service will store, publish and log it.
 *
 * Codes land in `failure_reason`, on `PAYMENT_FAILED` and in the log, so only
 * a code-shaped value is kept: upper-case letters and underscores. Anything
 * else — a digit string that could be a card number, free text — is replaced
 * by the fallback rather than copied (AGENTS.md S-09; Codex review of PR #121,
 * finding 4).
 */
export function failureCodeFrom(code: string | undefined, fallback: string): string {
  return code !== undefined && FAILURE_CODE.test(code) ? code : fallback;
}

const FAILURE_CODE = /^[A-Z][A-Z_]{0,63}$/;
const CAPTURE_NOT_CREDITED = 'CAPTURE_NOT_CREDITED';
const CAPTURE_COMPENSATED = 'CAPTURE_COMPENSATED';

/**
 * The idempotency key a refund of this intent is asked of the provider with —
 * one fixed attempt per intent (`<key>:refund`, provider.ts) — and the key a
 * decline is announced once for (`payment_refund_decline`).
 */
export function refundAttemptKey(intent: Pick<PaymentIntent, 'idempotencyKey'>): string {
  return `${intent.idempotencyKey}:refund`;
}

/**
 * The failure reason an AUTHORIZED intent keeps while the provider holds a
 * capture the ledger has not credited (Codex round 2 on #121, F2).
 */
export const CAPTURED_NOT_CREDITED = 'CAPTURED_NOT_CREDITED';

/**
 * The failure reason an AUTHORIZED intent keeps when the capture could not be
 * credited and the provider refund failed **without an answer** (ADR-064,
 * U6). The provider may have refunded, so no retry credits it: only the
 * provider's own state, or a person, can decide.
 */
export const CAPTURED_REFUND_UNKNOWN = 'CAPTURED_REFUND_UNKNOWN';

/**
 * The failure reason a CAPTURED intent keeps when the provider refunded it
 * and the ledger could not reverse the top-up (ADR-064, R2). The payer has the
 * money back and the wallet still holds the credit, until a retry of the
 * refund reverses it or a person does.
 */
export const REFUNDED_NOT_REVERSED = 'REFUNDED_NOT_REVERSED';

/**
 * The failure reason a CAPTURED intent keeps while an operator refund is in
 * flight: the amount is held and the provider has been, or is about to be,
 * asked (ADR-064, R2). Still present after a crash, which is the point — a
 * second refund is refused rather than asking the provider again.
 */
export const REFUND_REQUESTED = 'REFUND_REQUESTED';

/**
 * The failure reason a CAPTURED intent keeps when the provider refund call
 * failed without an answer (ADR-064, R2). The payer may have the money back;
 * the amount stays held and nothing repeats the refund until the provider's
 * state is established.
 */
export const REFUND_UNKNOWN = 'REFUND_UNKNOWN';

/**
 * The failure reason a CAPTURED intent keeps when the provider **declined**
 * the refund and returning the held amount failed (round 2 on #143, finding
 * 1). The decline is known: a later refund call, or the reconciler, only
 * returns the hold — the provider is never asked again for this attempt.
 */
export const REFUND_DECLINED_RELEASE_PENDING = 'REFUND_DECLINED_RELEASE_PENDING';

const TOP_UP_UNRESOLVED_MESSAGE =
  'The top-up outcome is unresolved. Retry only with the same idempotency key and request.';

function topUpUnresolved(
  paymentIntentId: string,
  status?: PaymentIntent['status'],
  outcome?: string,
): RastaError {
  return new RastaError(ERROR_CODES.BUSINESS_RULE_VIOLATION, TOP_UP_UNRESOLVED_MESSAGE, {
    details: [{ path: 'topUp', code: 'TOP_UP_UNRESOLVED', message: TOP_UP_UNRESOLVED_MESSAGE }],
    internalContext: { paymentIntentId, status, outcome },
  });
}

/** What the log says when each unresolved refund marker is recorded. */
const UNRESOLVED_REFUND_LOG: Record<string, (intentId: string, reason: string) => string> = {
  [REFUND_UNKNOWN]: (id) =>
    `Payment intent ${id}: the provider refund failed without an answer; the amount stays ` +
    'held and a second refund is refused until the outcome is established',
  [REFUNDED_NOT_REVERSED]: (id, reason) =>
    `Payment intent ${id} was refunded at the provider and the ledger could not reverse it ` +
    `(${reason}); the amount stays held and a retry of the refund reverses it`,
  [REFUND_DECLINED_RELEASE_PENDING]: (id) =>
    `Payment intent ${id}: the provider declined the refund and the held amount could not be ` +
    'returned; a retry of the refund returns it without asking the provider',
};

/**
 * The refusals of `POST /v1/payment-intents/:id/refund` the idempotency store
 * records and replays (docs/06 § 6.8): the provider declined, and the held
 * amount is back in the wallet. Both are final for that payment — the provider
 * answers the one fixed refund attempt key with its decline — so the same key
 * and body are answered with the recorded refusal instead of holding the amount
 * again. Every other refusal of this endpoint (an unfinished refund, a frozen
 * wallet, insufficient balance, a provider outcome unknown, a decline whose
 * release is still pending) can change, and releases its key.
 */
export const REFUND_REFUSALS = {
  REFUND_DECLINED: {
    code: 'BUSINESS_RULE_VIOLATION',
    message: 'The payment provider refused the refund',
  },
  REFUND_DECLINED_EARLIER: {
    code: 'BUSINESS_RULE_VIOLATION',
    message:
      'The payment provider declined the earlier refund of this payment; its held amount ' +
      'has now been returned to the wallet',
  },
} as const satisfies TerminalRefusals;

/** `wallet_hold.reference_type` of the hold an operator refund places. */
export { REFUND_HOLD_REFERENCE_TYPE };

/** A refund that has not finished, refused rather than repeated. */
function refundUnresolved(intentId: string, marker: string): RastaError {
  return RastaError.businessRule(
    'A refund of this payment has not finished and its outcome is not known yet; it is ' +
      'reconciled before another refund can be made',
    { paymentIntentId: intentId, outcome: marker },
  );
}

/** `last_outcome` of a reversal that waits for its wallet; the reconciler's own code. */
const WALLET_NOT_ACTIVE = 'WALLET_NOT_ACTIVE';

/**
 * A refund refused because its wallet is not ACTIVE: no money leaves a frozen
 * or closed wallet (PM ruling, round 2 on #143). Raised by step 1 before any
 * hold, and by `recordRefund` under the recording transaction's wallet lock —
 * where the provider has already refunded, so the request path answers that
 * one as {@link refundReversalPending} instead.
 */
function refundWalletNotActive(intentId: string, wallet: LockedWallet): RastaError {
  return RastaError.businessRule(
    'This wallet is not active; a refund cannot take money out of it until it is',
    {
      paymentIntentId: intentId,
      walletId: wallet.id,
      walletStatus: wallet.status,
      outcome: WALLET_NOT_ACTIVE,
    },
  );
}

/**
 * `details[].code` of a refund the provider has made and whose ledger
 * reversal is still pending (docs/06 § 6.7, § 6.8; Codex PR-480 r2, N1).
 */
export const REFUND_REVERSAL_PENDING = 'REFUND_REVERSAL_PENDING';

const REFUND_REVERSAL_PENDING_MESSAGE =
  'The payment provider has refunded this payment; recording its reversal in the ledger is ' +
  'pending — see the payment intent for its current state';

/**
 * The provider has refunded, and the ledger reversal waits — for the wallet
 * to be ACTIVE again, or (the balance defence) for a person. Distinct from a
 * refusal before the provider was asked: same 422 and top-level code as every
 * refund refusal, its own closed reason in `details`, a fixed message. The
 * amount stays held and the intent says `REFUNDED_NOT_REVERSED`. Raised by
 * step 3's refusal and by every later attempt while the wallet is inactive.
 */
function refundReversalPending(
  intentId: string,
  wallet?: LockedWallet,
  outcome: Exclude<ReversalFailure, 'REVERSAL_FAILED'> = WALLET_NOT_ACTIVE,
  cause?: unknown,
): RastaError {
  return new RastaError(ERROR_CODES.BUSINESS_RULE_VIOLATION, REFUND_REVERSAL_PENDING_MESSAGE, {
    details: [
      { path: 'refund', code: REFUND_REVERSAL_PENDING, message: REFUND_REVERSAL_PENDING_MESSAGE },
    ],
    internalContext: {
      paymentIntentId: intentId,
      ...(wallet ? { walletId: wallet.id, walletStatus: wallet.status } : {}),
      ...(cause instanceof RastaError ? cause.internalContext : {}),
      outcome,
    },
    cause,
  });
}

/** The reason step 3 failed, as `PAYMENT_REFUND_UNRECONCILED` names it. */
type ReversalFailure = 'INSUFFICIENT_BALANCE' | typeof WALLET_NOT_ACTIVE | 'REVERSAL_FAILED';

function reversalFailure(error: unknown): ReversalFailure {
  if (error instanceof RastaError && error.internalContext?.outcome === WALLET_NOT_ACTIVE) {
    return WALLET_NOT_ACTIVE;
  }
  return (error as { code?: string } | null)?.code === 'INSUFFICIENT_BALANCE'
    ? 'INSUFFICIENT_BALANCE'
    : 'REVERSAL_FAILED';
}

/** The top-up transaction a CAPTURED intent funded. */
function topUpTransactionOf(intent: PaymentIntent): string {
  if (!intent.transactionId) {
    throw RastaError.internal(`Captured payment intent ${intent.id} has no transaction`);
  }
  return intent.transactionId;
}

function isInterrupted(target: CaptureTarget): boolean {
  return target.source === 'owner-recheck' || target.source === 'reconciliation';
}

export interface TopUpResult {
  paymentIntentId: string;
  transactionId: string | null;
  journalId: string | null;
  status: 'CAPTURED' | 'FAILED';
  amountMinor: bigint;
  currency: string;
  balances: {
    ledgerBalanceMinor: bigint;
    pendingBalanceMinor: bigint;
    availableBalanceMinor: bigint;
  } | null;
  provider: string;
  simulated: boolean;
  failureReason?: string;
}

export type RefundReplay = PaymentReplay<RefundResultView> | undefined;

export interface RefundResultView {
  paymentIntentId: string;
  reversalJournalId: string;
  amountMinor: bigint;
  currency: string;
  balances: {
    ledgerBalanceMinor: bigint;
    pendingBalanceMinor: bigint;
    availableBalanceMinor: bigint;
  };
  provider: string;
  simulated: boolean;
  refundedAt: Date;
}
