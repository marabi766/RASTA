import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { hasRefundReference, refundTermsSchema } from './provider';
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
} from './provider';

export const MOCK_PROVIDER_NAME = 'mock';

function refundAttempt({
  paymentIntentId,
  providerReference,
  idempotencyKey,
  amountMinor,
  currency,
}: RefundStatusQuery): RefundStatusQuery {
  return { paymentIntentId, providerReference, idempotencyKey, amountMinor, currency };
}

type CaptureTerms = Pick<CaptureRequest, 'paymentIntentId' | 'amountMinor' | 'currency'>;
type CapturedPayment = Readonly<CaptureTerms> & {
  status: 'CAPTURED' | 'REFUNDED';
  readonly refunds: Map<string, RefundResult>;
};
type MockPayment = { status: 'AUTHORIZED' | 'FAILED' } | CapturedPayment;

type MockAttempt = {
  readonly organizationHash: string;
  readonly captureHash: string;
  interruptedCapture?: string;
  readonly authorization: {
    readonly requestHash: string;
    readonly result: Readonly<AuthorizeResult>;
  };
};

class MockPaymentState {
  readonly states = new Map<string, MockPayment>();
  // References can change with directives. Bind the intent independently of
  // the reference, and reserve each authorization key within its organization.
  readonly attempts = new Map<string, MockAttempt>();
  readonly authorizationKeys = new Set<string>();
  refundCount = 0;

  recordRefund(payment: CapturedPayment, result: RefundResult): void {
    if (result.outcome === 'REFUNDED') {
      payment.status = 'REFUNDED';
      this.refundCount++;
    }
    payment.refunds.set(result.idempotencyKey, { ...result });
  }
}

const fixtureState = Symbol('mock payment fixture state');

/** Reuse only within one fixture to model adapter replacement in the same process. */
export class MockPaymentProviderFixtureStore {
  readonly [fixtureState] = new MockPaymentState();

  /** Count successful executions, including any accidental overwrite of the same key. */
  get refundCount(): number {
    return this[fixtureState].refundCount;
  }
}

// Keep opaque instruments and authorization keys out of attempt records and errors.
function fingerprint(...fields: (string | undefined)[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function captureHash({
  paymentIntentId,
  providerReference,
  amountMinor,
  currency,
  idempotencyKey,
}: CaptureRequest): string {
  return fingerprint(
    paymentIntentId,
    providerReference,
    amountMinor.toString(),
    currency,
    idempotencyKey,
  );
}

function matchesCapture(
  payment: MockPayment | undefined,
  terms: CaptureTerms,
): payment is CapturedPayment {
  return (
    !!payment &&
    'refunds' in payment &&
    payment.paymentIntentId === terms.paymentIntentId &&
    payment.amountMinor === terms.amountMinor &&
    payment.currency === terms.currency
  );
}

/**
 * The only payment provider this platform has (ADR-024).
 *
 * **It moves no money.** There is no bank, no PSP, no acquirer and no custody
 * of funds. Every result it returns carries `simulated: true`, every row it
 * produces carries `simulated = true`, and every event it causes says so on
 * the wire. Nothing in this file should ever be described as a payment
 * integration.
 *
 * What it *is* is a deterministic stand-in with three properties the
 * documentation asks for (docs/10 § 10.6): deterministic success, failure that
 * a test can provoke on demand, and simulated latency.
 *
 * ## Failure is provoked, never random
 *
 * A provider that failed one call in twenty would make a test suite flaky and
 * would prove nothing: the failure would arrive on a different test each run.
 * Instead the *request* asks for the failure, through the `instrument` field:
 *
 *   `fail:INSUFFICIENT_FUNDS`   authorize returns FAILED with that code
 *   `fail-capture:<code>`       authorize succeeds, capture fails
 *   `fail-refund:<code>`        authorize and capture succeed, refund fails
 *   `lose-refund:`              the refund happens and its answer is lost (a
 *                               thrown error): an unknown outcome, for the
 *                               reconciler (ADR-064 step B2)
 *   `hang-refund:`              the refund never answers and never happens:
 *                               for the provider call timeout
 *
 * `<code>` is one of {@link MOCK_DIRECTIVE_CODES}, or empty for
 * `PROVIDER_DECLINED`. Any other code fails the authorisation as
 * `UNSUPPORTED_DIRECTIVE` and is neither stored nor echoed.
 *
 * so a test can reach the compensation path deliberately, and the same request
 * behaves the same way every time it is replayed.
 *
 * The directive is *not* a back door into production behaviour: this class is
 * only ever bound when `ECONOMIC_PAYMENT_PROVIDER` is `mock`, and a real
 * provider would ignore the field entirely.
 *
 * ## Latency is fixed, never random
 *
 * `ECONOMIC_MOCK_PAYMENT_LATENCY_MS` is a constant delay, zero by default. A
 * random delay would make a demo look realistic and a test suite unreliable —
 * a trade nobody should take.
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly name = MOCK_PROVIDER_NAME;
  readonly simulated = true;

  /**
   * Provider references issued so far, and the state each reached.
   *
   * Each adapter starts empty unless a test explicitly passes the same store.
   * A process restart still loses all evidence. The durable payment record
   * remains `payment_intent` in this service's own database.
   */
  private readonly records: MockPaymentState;
  private readonly fixtureBacked: boolean;

  /**
   * It cannot vouch for an absence (Codex on #164, HIGH 2). Its memory is one
   * process's: lost on restart and not shared between replicas, so replica B
   * would say "never seen" of a refund replica A made. An attempt it has no
   * record of is therefore `UNKNOWN`, and the reconciler escalates rather
   * than returning a hold on the strength of an empty map.
   */
  readonly authoritativeAbsence: boolean = false;

  constructor(
    private readonly latencyMs = 0,
    fixture?: MockPaymentProviderFixtureStore,
  ) {
    this.fixtureBacked = fixture instanceof MockPaymentProviderFixtureStore;
    this.records = fixture?.[fixtureState] ?? new MockPaymentState();
  }

  matchesFixtureAuthorization(
    organizationId: string,
    paymentIntentId: string,
    providerReference: string,
  ): boolean {
    const attempt = this.records.attempts.get(paymentIntentId);
    return (
      this.fixtureBacked &&
      attempt?.organizationHash === fingerprint(organizationId) &&
      attempt.authorization.result.outcome === 'AUTHORIZED' &&
      attempt.authorization.result.providerReference === providerReference
    );
  }

  /**
   * Only a lost capture reply, before the caller can start compensation,
   * may be recovered this way. A bare CAPTURED status is also possible
   * during an unresolved refund. Keep the distinction in the fixture.
   */
  markInterruptedCapture(organizationId: string, input: CaptureRequest, binding: string): boolean {
    const attempt = this.fixtureCapture(organizationId, input);
    if (!attempt || !binding) return false;
    attempt.interruptedCapture ??= binding;
    return attempt.interruptedCapture === binding;
  }

  confirmsInterruptedCapture(
    organizationId: string,
    input: CaptureRequest,
    binding: string,
  ): boolean {
    return !!binding && this.fixtureCapture(organizationId, input)?.interruptedCapture === binding;
  }

  private fixtureCapture(organizationId: string, input: CaptureRequest): MockAttempt | undefined {
    const { paymentIntentId, providerReference } = input;
    if (!this.matchesFixtureAuthorization(organizationId, paymentIntentId, providerReference)) {
      return undefined;
    }
    const attempt = this.records.attempts.get(paymentIntentId);
    const payment = this.records.states.get(providerReference);
    return attempt?.captureHash === captureHash(input) &&
      matchesCapture(payment, input) &&
      payment.status === 'CAPTURED' &&
      payment.refunds.size === 0
      ? attempt
      : undefined;
  }

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    const { paymentIntentId, organizationId, instrument, idempotencyKey, amountMinor, currency } =
      request;
    if (
      !refundTermsSchema.safeParse(request).success ||
      !hasRefundReference(paymentIntentId) ||
      !hasRefundReference(organizationId) ||
      !hasRefundReference(idempotencyKey) ||
      (instrument !== undefined && typeof instrument !== 'string')
    )
      throw RastaError.internal('Authorization attempt mismatch');
    await this.delay();

    const { providerReference, failureCode } = mockAuthorizationTerms(paymentIntentId, instrument);
    const terms = captureHash({
      paymentIntentId,
      providerReference,
      amountMinor,
      currency,
      idempotencyKey,
    });
    const requestHash = fingerprint(organizationId, terms, instrument);
    const original = this.records.attempts.get(paymentIntentId)?.authorization;
    if (original?.requestHash === requestHash) {
      // Replaying the original reply must preserve later capture and refund evidence.
      return { ...original.result };
    }
    const key = fingerprint(organizationId, idempotencyKey);
    if (
      this.records.attempts.has(paymentIntentId) ||
      this.records.authorizationKeys.has(key) ||
      this.records.states.has(providerReference)
    ) {
      throw RastaError.internal('Authorization attempt mismatch');
    }

    const result: AuthorizeResult = failureCode
      ? { outcome: 'FAILED', providerReference, failureCode, simulated: true }
      : { outcome: 'AUTHORIZED', providerReference, simulated: true };
    this.records.authorizationKeys.add(key);
    this.records.attempts.set(paymentIntentId, {
      organizationHash: fingerprint(organizationId),
      captureHash: terms,
      authorization: { requestHash, result },
    });
    this.records.states.set(providerReference, { status: result.outcome });
    return { ...result };
  }

  async capture(input: CaptureRequest): Promise<CaptureResult> {
    if (!refundTermsSchema.safeParse(input).success || !hasRefundReference(input.idempotencyKey)) {
      throw RastaError.internal('Capture terms mismatch');
    }
    const terms = captureHash(input);
    await this.delay();
    const request = { ...input };
    if (!isMockReference(request.paymentIntentId, request.providerReference)) {
      throw RastaError.internal('Capture terms mismatch');
    }
    if (!refundTermsSchema.safeParse(request).success || captureHash(request) !== terms) {
      throw RastaError.internal('Capture terms mismatch');
    }

    const attempt = this.records.attempts.get(request.paymentIntentId);
    const current = this.records.states.get(request.providerReference);
    // A plausible reference alone cannot establish authorization after a restart.
    if (
      !current ||
      attempt?.authorization.result.outcome !== 'AUTHORIZED' ||
      attempt.captureHash !== terms
    ) {
      throw RastaError.internal('Capture terms mismatch');
    }

    // The directive travelled on the authorize call, so it is recovered from
    // the reference the mock issued. Keeping the two calls' behaviour
    // consistent is what lets a test drive a capture failure without having to
    // thread a flag through the domain.
    const failure = mockCaptureFailureCode(request.providerReference);
    if (failure) {
      if (current.status === 'AUTHORIZED') {
        this.records.states.set(request.providerReference, { status: 'FAILED' });
      }
      return {
        outcome: 'FAILED',
        providerReference: request.providerReference,
        failureCode: failure,
        simulated: true,
      };
    }

    if (current.status === 'AUTHORIZED') {
      const { paymentIntentId, amountMinor, currency } = request;
      this.records.states.set(request.providerReference, {
        status: 'CAPTURED',
        paymentIntentId,
        amountMinor,
        currency,
        refunds: new Map(),
      });
    } else if (!matchesCapture(current, request)) {
      throw RastaError.internal('Capture terms mismatch');
    }

    return { outcome: 'CAPTURED', providerReference: request.providerReference, simulated: true };
  }

  /**
   * Refunds, deduplicated by idempotency key as a real provider would.
   *
   * A repeated call with the same key and full capture terms answers what the first
   * one answered and changes nothing, so a retry is safe and a second call is
   * still observable to a test. A refund under a *different* key of a
   * reference already refunded is refused as `ALREADY_REFUNDED`: money goes
   * back once (ADR-064).
   */
  async refund(input: RefundRequest): Promise<RefundResult> {
    const attempt = refundAttempt(input);
    await this.delay();
    if (!isMockReference(attempt.paymentIntentId, attempt.providerReference)) {
      throw RastaError.internal('Refund attempt mismatch');
    }

    // Missing or conflicting evidence must leave the hold unresolved. A
    // definitive decline would release it, even after a lost refund reply.
    const payment = this.records.states.get(attempt.providerReference);
    // A second key may only record a duplicate refusal after a proven refund.
    // ALREADY_REFUNDED is never evidence for releasing the hold.
    if (
      !matchesCapture(payment, attempt) ||
      !hasRefundReference(attempt.idempotencyKey) ||
      (payment.status !== 'REFUNDED' && !this.matchesRefundKey(attempt))
    ) {
      throw RastaError.internal('Refund attempt mismatch');
    }
    const replayed = payment.refunds.get(attempt.idempotencyKey);
    if (replayed) return { ...replayed };

    const terms = mockRefundTerms(attempt.providerReference);
    if (terms.hangs) {
      // Never answers, never refunds: what the provider call timeout is for.
      return new Promise<RefundResult>(() => undefined);
    }

    const failureCode =
      terms.failureCode ?? (payment.status === 'REFUNDED' ? ALREADY_REFUNDED : undefined);
    const result: RefundResult = failureCode
      ? { ...attempt, outcome: 'FAILED', failureCode, simulated: true }
      : { ...attempt, outcome: 'REFUNDED', simulated: true };
    this.records.recordRefund(payment, result);
    if (terms.losesReply) {
      throw new Error('simulated lost provider response');
    }
    return result;
  }

  /**
   * What happened to one refund attempt, from the provider's in-memory records.
   *
   * It vouches for `REFUNDED` and `DECLINED`, which it remembers. An attempt
   * it has no record of is `UNKNOWN`, never `NOT_FOUND`: see
   * {@link authoritativeAbsence}.
   */
  async getRefundStatus(input: RefundStatusQuery): Promise<RefundStatusResult> {
    const query = refundAttempt(input);
    await this.delay();
    const payment = this.records.states.get(query.providerReference);
    const result = matchesCapture(payment, query)
      ? payment.refunds.get(query.idempotencyKey)
      : undefined;
    if (!result) {
      const unknown = { refund: 'UNKNOWN', authoritative: false, simulated: true } as const;
      // Only identify a query we can bind to our own capture and original key.
      return matchesCapture(payment, query) && this.matchesRefundKey(query)
        ? { ...query, ...unknown }
        : unknown;
    }
    const attempt = refundAttempt(result);
    if (result.outcome === 'REFUNDED') {
      return { ...attempt, refund: 'REFUNDED', authoritative: true, simulated: true };
    }
    return {
      ...attempt,
      refund: 'DECLINED',
      authoritative: true,
      ...(result.failureCode ? { failureCode: result.failureCode } : {}),
      simulated: true,
    };
  }

  private matchesRefundKey(query: RefundStatusQuery): boolean {
    const { idempotencyKey } = query;
    if (!hasRefundReference(idempotencyKey)) return false;
    const suffix = [':refund', ':uncredited'].find((ending) => idempotencyKey.endsWith(ending));
    if (!suffix) return false;
    const original = this.records.attempts.get(query.paymentIntentId);
    return (
      original?.captureHash ===
      captureHash({
        ...query,
        idempotencyKey: idempotencyKey.slice(0, -suffix.length),
      })
    );
  }

  async getStatus(providerReference: string): Promise<ProviderPaymentStatus> {
    await this.delay();
    return this.records.states.get(providerReference)?.status ?? 'UNKNOWN';
  }

  private async delay(): Promise<void> {
    if (this.latencyMs <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
  }
}

/**
 * The directives that act after authorisation, and so must travel inside the
 * reference. Comma-separated there, because `directive` ends a code at a comma
 * and a code may itself contain underscores.
 */
const CARRIED_DIRECTIVES = ['fail-capture', 'fail-refund', 'lose-refund', 'hang-refund'] as const;

/** Capture is determined by the canonical reference issued at authorization. */
export function mockCaptureFailureCode(providerReference: string): string | undefined {
  return directive(providerReference, 'fail-capture');
}

/** A hang precedes execution. A lost reply follows storage of the outcome. */
export function mockRefundTerms(providerReference: string): {
  hangs: boolean;
  failureCode: string | undefined;
  losesReply: boolean;
} {
  return {
    hangs: directive(providerReference, 'hang-refund') !== undefined,
    failureCode: directive(providerReference, 'fail-refund'),
    losesReply: directive(providerReference, 'lose-refund') !== undefined,
  };
}

/**
 * Canonical mock reference for both issuance and independent reply checks.
 * Only closed-set capture/refund directives travel to later calls. If even
 * one directive is unsupported, decline with a plain reference so no caller
 * text can enter the stored reference, failure reason, event or log (S-09).
 */
export function mockAuthorizationTerms(
  paymentIntentId: string,
  instrument?: string,
): { providerReference: string; failureCode?: string } {
  const plain = `mock_${paymentIntentId}`;
  const failureCode = directive(instrument, 'fail');
  const carried: string[] = [];
  if (failureCode === UNSUPPORTED) return { providerReference: plain, failureCode };
  for (const prefix of CARRIED_DIRECTIVES) {
    const code = directive(instrument, prefix);
    if (code === UNSUPPORTED) return { providerReference: plain, failureCode: code };
    if (code !== undefined) carried.push(`${prefix}:${code}`);
  }
  const providerReference =
    carried.length === 0 ? plain : mockReferenceWithDirective(paymentIntentId, carried.join(','));
  return { providerReference, failureCode };
}

// Refunds have no original instrument. Round-trip only the suffix through
// the issuer so arbitrary text, repeated directives and partial IDs fail closed.
export function isMockReference(
  paymentIntentId: string,
  reference: string | null,
): reference is string {
  if (!paymentIntentId || typeof reference !== 'string') return false;
  const plain = mockAuthorizationTerms(paymentIntentId).providerReference;
  if (reference === plain) return true;
  const prefix = plain + '_';
  return (
    reference.startsWith(prefix) &&
    mockAuthorizationTerms(paymentIntentId, reference.slice(prefix.length)).providerReference ===
      reference
  );
}

/**
 * Reads `<prefix>:<CODE>` out of a directive string.
 *
 * Returns undefined for anything else, so an ordinary instrument reference —
 * or none at all — takes the success path. A code outside
 * {@link MOCK_DIRECTIVE_CODES} comes back as `UNSUPPORTED_DIRECTIVE`, never as
 * itself.
 */
function directive(value: string | undefined, prefix: string): string | undefined {
  if (!value) return undefined;
  const marker = `${prefix}:`;
  const index = value.indexOf(marker);
  if (index === -1) return undefined;
  const code = value.slice(index + marker.length).split(/[\s,]/)[0];
  const named = code && code.length > 0 ? code : 'PROVIDER_DECLINED';
  return (MOCK_DIRECTIVE_CODES as readonly string[]).includes(named) ? named : UNSUPPORTED;
}

/**
 * The only failure codes a directive may name. A closed set, because the
 * code is copied into the provider reference and from there into what this
 * service stores, publishes and logs (Codex review of PR #121, finding 4).
 */
export const MOCK_DIRECTIVE_CODES = [
  'PROVIDER_DECLINED',
  'INSUFFICIENT_FUNDS',
  'ISSUER_TIMEOUT',
  'NOT_PERMITTED',
  'PROVIDER_UNAVAILABLE',
] as const;

/** The code a second refund of one reference, under another key, fails with. */
export const ALREADY_REFUNDED = 'ALREADY_REFUNDED';

/** The code a directive outside the closed set fails with, in place of its own. */
export const UNSUPPORTED = 'UNSUPPORTED_DIRECTIVE';

/**
 * Builds the reference a mock authorize would issue for an intent, with a
 * capture- or refund-failure directive attached.
 *
 * Exported for the integration tests, which need to reach the compensation
 * paths without reimplementing this encoding — and which would otherwise be
 * asserting against a string literal that could drift.
 */
export function mockReferenceWithDirective(paymentIntentId: string, directiveText: string): string {
  return `mock_${paymentIntentId}_${directiveText}`;
}
