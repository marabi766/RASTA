import { createHmac } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ID_PREFIXES,
  seedIdSchema,
  topUpReceiptMessage,
  topUpReceiptProof,
} from '@rasta/contracts';
import {
  AllowService,
  RastaError,
  Roles,
  getContext,
  getOrganizationId,
  zodPipe,
} from '@rasta/nest-common';
import { WalletService } from './wallet.service';
import { type PaymentReplay, verifiedPaymentView } from '../payment/payment-replay';
import { PaymentService, type TopUpResult } from '../payment/payment.service';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { assertNotAuditor, assertWalletVisible } from '../access/access';
import { toHoldView, toWalletView, type WalletRow } from '../shared/views';
import {
  listHoldsQuerySchema,
  walletQuerySchema,
  type ListHoldsQuery,
  type WalletQuery,
} from './dto';
import { topUpSchema, type TopUpDto } from '../payment/dto';

const SUBMISSION_HEADER = 'x-top-up-submission';
const REFERENCE_PURPOSE = 'rasta:wallet-top-up-reference:v1';
const submissionKey = topUpSchema.shape.idempotencyKey.regex(/^[A-Za-z0-9_-]+$/);

/**
 * The wallet API (docs/06 § 6.10).
 *
 * ## Two rules visible in every decorator on this class
 *
 * **`AUDITOR` appears in no `@Roles` list, anywhere.** The product document
 * gives the province oversight role aggregate access only, "بدون دسترسی به
 * جزئیات تراکنش‌های فردی" (docs/09 § 9.3, docs/10 § 10.13). It is enforced at
 * the gateway, here, and again in `access.ts` — three times, because a rule
 * this consequential should not depend on one file staying correct.
 *
 * **Every unsafe endpoint requires an `Idempotency-Key`.** A retried top-up
 * that charges twice is the failure this exists to prevent (docs/06 § 6.8).
 * The gateway rejects a missing key at the edge; this class rejects it again,
 * because a service must not depend on its caller having been filtered.
 */
@ApiTags('wallets')
@Controller({ path: 'wallets', version: '1' })
export class WalletController {
  constructor(
    private readonly wallets: WalletService,
    private readonly payments: PaymentService,
    private readonly idempotency: IdempotencyStore,
  ) {}

  // ---- Provider disclosure -------------------------------------------------

  /**
   * What payment provider is configured, and whether it moves real money.
   *
   * Declared *before* `:id`, because Nest matches routes in declaration order
   * and `provider` would otherwise be read as a wallet id.
   *
   * This endpoint exists because ADR-024 requires the simulated nature of MVP
   * payments to be visible "در کد، UI، مستند، Demo یا ارائه". A UI cannot show
   * "حالت نمایشی" honestly unless it can ask.
   */
  @Get('provider')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Which payment provider is in use, and whether it is simulated',
    description:
      'In this MVP the provider is always simulated: there is no bank connection, no custody ' +
      'of funds and no real money movement (ADR-024). A client showing a payment flow must ' +
      'surface this.',
  })
  provider() {
    assertNotAuditor();
    return this.payments.describeProvider();
  }

  /**
   * Whether payments are simulated, and nothing else (Q-14): the one fact a
   * screen needs to draw «حالت نمایشی».
   *
   * Every money screen asks it, and most of their readers are not wallet
   * administrators: a contractor reading its contract, a workshop its repair's
   * costs, a buyer its order. So no `@Roles` — any authenticated member of the
   * organization the request resolves to, which `AuthGuard` has already
   * checked — and not the provider's name or notice, which stay behind the
   * administrators' `provider` read above. The oversight role is still refused,
   * as everywhere in this service. Declared before `:id` for the same reason
   * as `provider`.
   */
  @Get('provider/disclosure')
  @ApiOperation({
    summary: 'Whether payments are simulated, for any member of the organization',
    description:
      'Only `simulated`, for a client to label every screen that shows or moves money (Q-14). ' +
      'Readable by every role but the oversight role; the provider itself is `GET ' +
      '/v1/wallets/provider`, for administrators.',
  })
  providerDisclosure() {
    assertNotAuditor();
    // Tenant-scoped like every user request here: a caller with no organization is refused.
    getOrganizationId();
    return { simulated: this.payments.describeProvider().simulated };
  }

  // ---- Reads ---------------------------------------------------------------

  @Get('me')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service', 'procurement-service')
  @ApiOperation({
    summary: 'The active organization wallet, opening it on first use',
    description:
      'Returns available, pending and total balances. `available` is what can be spent now; ' +
      '`pending` is what is committed to obligations and sits in escrow. Both are derived from ' +
      'the ledger, and `available = total − pending` is enforced by a database constraint ' +
      '(ADR-034).',
  })
  async me(@Query(zodPipe(walletQuerySchema)) query: WalletQuery) {
    assertNotAuditor();
    const wallet = await this.wallets.getOrOpen(query.currency);
    return toWalletView(wallet as WalletRow);
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'One wallet',
    description: 'Returns 404 for a wallet in another organization — never 403.',
  })
  async get(@Param('id') id: string) {
    const wallet = await this.wallets.getById(id);
    assertWalletVisible(wallet);
    return toWalletView(wallet as WalletRow);
  }

  @Get(':id/holds')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Escrow holds on this wallet',
    description:
      'Returns up to 100 recent visible holds, optionally filtered by `status`. ' +
      'When Parts is disabled, marketplace order holds are omitted. The pending balance ' +
      'still includes all ACTIVE holds, including those omitted from this list.',
  })
  async holds(
    @Param('id') id: string,
    @Query(zodPipe(listHoldsQuerySchema)) query: ListHoldsQuery,
  ) {
    const wallet = await this.wallets.getById(id);
    assertWalletVisible(wallet);
    const rows = await this.wallets.listHolds(id, query.status);
    return { items: rows.map(toHoldView) };
  }

  @Get(':id/top-up/reference')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Recover the original payment ID for a simulated wallet top-up',
    description:
      'Read-only. Requires the original creator in the acting organization and wallet. ' +
      'Absent or mismatched reservations return 404. The bearer-bound proof identifies ' +
      'the submission only. Read GET /v1/payment-intents/{id} for its current status.',
  })
  @ApiHeader({
    name: SUBMISSION_HEADER,
    required: true,
    description: 'Original web submission key',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['paymentIntentId', 'referenceProof'],
      properties: {
        paymentIntentId: { type: 'string' },
        referenceProof: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
    },
  })
  async topUpReference(
    @Param('id', zodPipe(seedIdSchema(ID_PREFIXES.wallet))) id: string,
    @Headers(SUBMISSION_HEADER) submission: string | undefined,
    @Headers('authorization') authorization: string | undefined,
  ): Promise<{ paymentIntentId: string; referenceProof: string }> {
    assertNotAuditor();
    const token = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    if (!token) throw RastaError.unauthenticated();
    const key = submissionKey.safeParse(submission);
    if (!key.success || key.data !== submission) {
      throw RastaError.validation([
        { path: 'headers.' + SUBMISSION_HEADER, message: 'Invalid submission key' },
      ]);
    }
    const { paymentIntentId, amountMinor, currency } = await this.payments.topUpReference(
      id,
      key.data,
    );
    const { issuer, subject } = getContext();
    // Domain-separated from a receipt. Do not expose the key, amount, or credential.
    const referenceProof = createHmac(topUpReceiptProof.algorithm, token)
      .update(
        JSON.stringify([
          REFERENCE_PURPOSE,
          getOrganizationId(),
          issuer,
          subject,
          id,
          key.data,
          paymentIntentId,
          amountMinor,
          currency,
        ]),
      )
      .digest(topUpReceiptProof.encoding);
    return { paymentIntentId, referenceProof };
  }

  // ---- Writes --------------------------------------------------------------

  @Post(':id/top-up')
  @HttpCode(HttpStatus.CREATED)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Add funds through the payment provider — simulated in this MVP',
    description:
      '**No real money moves.** The provider is a deterministic simulation (ADR-024); the ' +
      'response says so on every call. Requires an `Idempotency-Key`: a retry returns the ' +
      'first result with a fresh `receiptProof` (v2 HMAC-SHA256, 64 lowercase hex digits) ' +
      'bound to the current bearer, issuer, subject, organization, wallet and key. ' +
      'It does not charge again. The wallet is credited only on capture, ' +
      'never on authorisation, so a failed capture leaves no balance to claw back. ' +
      'HTTP 422 BUSINESS_RULE_VIOLATION with `details[].code = TOP_UP_UNRESOLVED` means ' +
      'the outcome is still pending, including after the replay window expires. Keep the ' +
      'same key and request for retries. Never start another charge to resolve it. ' +
      'A replayed response is the **historical** one: a top-up captured and since refunded, ' +
      'or whose refund is unfinished, still replays `CAPTURED`. A historical balance without ' +
      'a verifiable receipt returns 500 INTERNAL_ERROR. The current state is ' +
      '`GET /v1/payment-intents/{id}` — its `status` and `failureReason` (docs/06 § 6.8).',
  })
  async topUp(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(
      canonicalBodyPipe(topUpSchema.omit({ idempotencyKey: true }).partial({ instrument: true })),
    )
    body: Omit<TopUpDto, 'idempotencyKey'>,
    @Headers('authorization') authorization: string | undefined,
  ): Promise<ReturnType<typeof toTopUpView> & { receiptProof: string }> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    // The guard has authenticated this bearer and resolved the acting tenant.
    const token = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    const { authType, issuer, subject, userId } = getContext();
    if (!token || authType !== 'USER' || !userId?.trim() || !issuer?.trim() || !subject?.trim()) {
      throw RastaError.unauthenticated();
    }
    const organizationId = getOrganizationId();
    // A key conflict can disclose prior use before the replay guard runs.
    await this.payments.ownWallet(id);
    const command = { ...body, idempotencyKey: key };

    const receipt = await this.idempotency.run<
      ReturnType<typeof toTopUpView>,
      PaymentReplay<TopUpResult>
    >(
      'POST /v1/wallets/:id/top-up',
      key,
      targeted(id, body),
      HttpStatus.CREATED,
      (answer) => this.payments.topUp(id, command, answer.map(toTopUpView)),
      {
        bindResponse: true,
        mayReplay: () => this.payments.topUpReplay(id, command),
        stored: (stored, status, project, verified) =>
          verifiedPaymentView(
            stored,
            status,
            HttpStatus.CREATED,
            toTopUpView(project(stored, verified)),
          ),
      },
    );
    // Re-bind only the verified public result. A retry may use a refreshed
    // credential and must never persist that credential or its proof.
    const scope = { organizationId, issuer, subject, walletId: id, idempotencyKey: key };
    const receiptProof = createHmac(topUpReceiptProof.algorithm, token)
      .update(topUpReceiptMessage(scope, receipt))
      .digest(topUpReceiptProof.encoding);
    return { ...receipt, receiptProof };
  }
}

/**
 * Refuses an unsafe financial request that carries no idempotency key.
 *
 * `400 VALIDATION_FAILED`, exactly as docs/06 § 6.8's table specifies. The
 * gateway already rejects it at the edge; this is the same check inside the
 * service, because Zero Trust means a service does not assume it was only
 * reached through the gateway (ADR-020).
 */
export function requireIdempotencyKey(value: string | undefined): string {
  const key = value?.trim();
  if (!key || key.length < 8) {
    throw RastaError.validation(
      [
        {
          path: 'headers.idempotency-key',
          message: 'An Idempotency-Key of at least 8 characters is required on financial writes',
        },
      ],
      'Missing Idempotency-Key',
    );
  }
  return key;
}

/** The top-up response, built inside the transaction that records its outcome. */
function toTopUpView(result: TopUpResult) {
  return {
    paymentIntentId: result.paymentIntentId,
    transactionId: result.transactionId,
    journalId: result.journalId,
    status: result.status,
    amountMinor: result.amountMinor.toString(),
    currency: result.currency,
    provider: result.provider,
    simulated: result.simulated,
    ...(result.failureReason ? { failureReason: result.failureReason } : {}),
    balances: result.balances
      ? {
          ledgerBalanceMinor: result.balances.ledgerBalanceMinor.toString(),
          pendingBalanceMinor: result.balances.pendingBalanceMinor.toString(),
          availableBalanceMinor: result.balances.availableBalanceMinor.toString(),
        }
      : null,
  };
}
