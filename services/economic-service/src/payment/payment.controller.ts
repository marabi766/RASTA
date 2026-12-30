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
import { ApiBody, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles, zodPipe } from '@rasta/nest-common';
import { verifiedPaymentView } from './payment-replay';
import {
  PaymentService,
  REFUND_REFUSALS,
  type RefundReplay,
  type RefundResultView,
  type TopUpResult,
} from './payment.service';
import { type BoundReceiptOptions, IdempotencyStore, targeted } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { assertNotAuditor } from '../access/access';
import { toPaymentIntentView } from '../shared/views';
import {
  listPaymentsQuerySchema,
  recheckPaymentIdSchema,
  recheckPaymentSchema,
  refundPaymentSchema,
  type ListPaymentsQuery,
  type PaymentIntentView,
  type RecheckPaymentDto,
  type PaymentJournalStatus,
  type RefundPaymentDto,
} from './dto';

type RefundView = ReturnType<typeof toRefundView>;
type RecheckView = Pick<TopUpResult, 'paymentIntentId' | 'simulated'>;

interface RefundRequest {
  endpoint: string;
  key: string;
  body: unknown;
  options: BoundReceiptOptions<RefundView, RefundReplay>;
}

/**
 * Payment intents — the record of every attempt to move money across the
 * platform boundary (ADR-024).
 *
 * **Every row this API returns has `simulated: true`.** There is no bank, no
 * PSP and no custody of funds in this MVP. The field is on every response
 * rather than documented once, because a client that renders a payment
 * confirmation without it is making a claim the platform is not allowed to
 * make.
 *
 * Creating an intent is not here: an intent is created by topping a wallet up
 * (`POST /v1/wallets/{id}/top-up`), because a payment with no wallet behind it
 * has nowhere to land.
 */
@ApiTags('payment-intents')
@Controller({ path: 'payment-intents', version: '1' })
export class PaymentController {
  constructor(
    private readonly payments: PaymentService,
    private readonly idempotency: IdempotencyStore,
  ) {}

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Payment intents for this organization, newest first',
    description:
      'Every intent carries the provider that handled it and whether that provider was ' +
      'simulated, so a historical payment still says what it was after the platform switches ' +
      'providers. Set unresolved=true to list only CREATED or AUTHORIZED intents and ' +
      'CAPTURED intents with an unfinished refund. Set pendingRefund=true for just those ' +
      'unfinished refunds. Only one filter may be true. If a cursor has since resolved, ' +
      'restart the filtered list without a cursor.',
  })
  async list(
    @Query(zodPipe(listPaymentsQuerySchema)) query: ListPaymentsQuery,
  ): Promise<{ items: PaymentIntentView[] }> {
    assertNotAuditor();
    const rows = await this.payments.list(query);
    return { items: rows.map(toPaymentIntentView) };
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'One payment intent — its current state',
    description:
      'The authoritative current state, unlike a replayed top-up response, which is the ' +
      'historical one (docs/06 § 6.8). A CAPTURED intent whose refund has not finished says ' +
      'so in `failureReason`: `REFUND_REQUESTED`, `REFUND_UNKNOWN`, `REFUNDED_NOT_REVERSED` ' +
      'or `REFUND_DECLINED_RELEASE_PENDING` (ADR-064). For REFUNDED intents, `refundJournal` ' +
      'is POSTED only for a verified matching reversal, otherwise UNVERIFIED. It is null for other states. ' +
      '`refundJournalPostedAt` is the UTC posting time of that verified reversal, otherwise null. ' +
      'For CAPTURED or REFUNDED intents, `creditJournal` is POSTED only for a verified ' +
      'settled top-up and matching ledger journal, otherwise UNVERIFIED. It is null for other states. ' +
      'Only the creator can receive canRecheck=true for a simulated authorization. ' +
      'This flag is not evidence of a capture or a posted credit.',
  })
  async get(@Param('id') id: string): Promise<
    PaymentIntentView & {
      canRecheck?: true;
      creditJournal: PaymentJournalStatus;
      refundJournal: PaymentJournalStatus;
      refundJournalPostedAt: string | null;
    }
  > {
    assertNotAuditor();
    const { intent, canRecheck, creditJournal, refundJournal, refundJournalPostedAt } =
      await this.payments.get(id);
    return {
      ...toPaymentIntentView(intent),
      ...(canRecheck && { canRecheck }),
      creditJournal,
      refundJournal,
      refundJournalPostedAt: refundJournalPostedAt?.toISOString() ?? null,
    };
  }

  @Post(':id/recheck')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Check an interrupted simulated top-up as its original creator',
    description:
      'Local fixture only. Checks status without submitting another payment. A confirmed ' +
      'capture can post its missing credit once. Read the current intent and posted journal ' +
      'independently after this acknowledgement. Use a separate key for this operation.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['walletId'],
      properties: { walletId: { type: 'string' } },
    },
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['paymentIntentId', 'simulated'],
      properties: {
        paymentIntentId: { type: 'string' },
        simulated: { type: 'boolean', enum: [true] },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid key, payment or wallet' })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Current creator access required' })
  @ApiResponse({ status: 404, description: 'Payment or wallet unavailable in this organization' })
  @ApiResponse({ status: 409, description: 'Conflicting or in-flight request' })
  @ApiResponse({ status: 422, description: 'Unconfirmed capture or unresolved posting' })
  @ApiResponse({ status: 500, description: 'Inconsistent receipt or payment evidence' })
  async recheck(
    @Param('id', zodPipe(recheckPaymentIdSchema)) id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(recheckPaymentSchema)) dto: RecheckPaymentDto,
  ): Promise<RecheckView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    const check = await this.payments.prepareTopUpRecheck(id, dto.walletId);
    const acknowledgement = ({ paymentIntentId, simulated }: TopUpResult): RecheckView => ({
      paymentIntentId,
      simulated,
    });
    return this.idempotency.run<RecheckView, TopUpResult>(
      'POST /v1/payment-intents/:id/recheck',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => check.execute(answer.map(acknowledgement)),
      {
        bindResponse: true,
        mayReplay: check.replay,
        stored: (stored, status, result, verified) =>
          verifiedPaymentView(stored, status, HttpStatus.OK, verified && acknowledgement(result)),
      },
    );
  }

  @Post(':id/refund')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Refund a captured top-up',
    description:
      'Posts a **reversal** of the top-up journal — the ledger only correction (AGENTS.md ' +
      'A-06). History is untouched: the top-up and its reversal both remain, which is what an ' +
      'auditor needs to see. Refused with 422 INSUFFICIENT_BALANCE when the money has since ' +
      'been spent, because refunding it would drive the wallet negative. Requires an ' +
      '`Idempotency-Key`. To check a lost response without retrying, use ' +
      'POST /v1/payment-intents/{id}/refund/receipt. A provider decline is final: the same key and ' +
      'body replay the recorded 422 instead of holding the amount again. A 422 ' +
      'BUSINESS_RULE_VIOLATION whose `details[].code` is `REFUND_REVERSAL_PENDING` is not a ' +
      'refusal before the provider was asked: the provider **has refunded**, and the ledger ' +
      'reversal waits — for a wallet that is not ACTIVE to be active again — with the amount ' +
      'held; `GET /v1/payment-intents/{id}` shows `REFUNDED_NOT_REVERSED` (docs/06 § 6.8). ' +
      'Every later attempt answers the same until the reversal is recorded; the provider is ' +
      'never asked twice. A replay without a verifiable receipt for the historical balance ' +
      'or provider decline returns 500 INTERNAL_ERROR.',
  })
  async refund(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(refundPaymentSchema)) dto: RefundPaymentDto,
  ): Promise<RefundView> {
    const { endpoint, key, body, options } = await this.refundRequest(id, idempotencyKey, dto);
    return this.idempotency.run<RefundView, RefundReplay>(
      endpoint,
      key,
      body,
      HttpStatus.OK,
      (answer) => this.payments.refund(id, dto.reason, answer.map(toRefundView)),
      options,
    );
  }

  @Post(':id/refund/receipt')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Recover a lost top-up refund response without starting or resuming a refund',
    description:
      'Use the original actor, intent, Idempotency-Key and reason. A missing receipt leaves ' +
      'the outcome unknown. Check GET /v1/payment-intents/{id} for pending reversal or ' +
      'reconciliation. Current intent status alone cannot prove which request completed.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true, schema: { type: 'string', minLength: 8 } })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['reason'],
      properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Verified simulated refund and posted reversal. No wallet balances.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'paymentIntentId',
        'reversalJournalId',
        'amountMinor',
        'currency',
        'provider',
        'simulated',
        'refundedAt',
      ],
      properties: {
        paymentIntentId: { type: 'string' },
        reversalJournalId: { type: 'string' },
        amountMinor: { type: 'string', pattern: '^[0-9]+$' },
        currency: { type: 'string' },
        provider: { type: 'string' },
        simulated: { type: 'boolean', enum: [true] },
        refundedAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid key or reason' })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Current refund access required' })
  @ApiResponse({ status: 404, description: 'No completed receipt available in this organization' })
  @ApiResponse({ status: 409, description: 'The key belongs to a different request or actor' })
  @ApiResponse({ status: 422, description: 'Recorded terminal provider decline' })
  @ApiResponse({ status: 500, description: 'Inconsistent receipt or payment evidence' })
  async refundReceipt(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(refundPaymentSchema)) dto: RefundPaymentDto,
  ): Promise<Omit<RefundView, 'balances'>> {
    const { endpoint, key, body, options } = await this.refundRequest(id, idempotencyKey, dto);
    const view = await this.idempotency.readBoundReceipt(endpoint, key, body, options);
    return {
      paymentIntentId: view.paymentIntentId,
      reversalJournalId: view.reversalJournalId,
      amountMinor: view.amountMinor,
      currency: view.currency,
      provider: view.provider,
      simulated: view.simulated,
      refundedAt: view.refundedAt,
    };
  }

  private async refundRequest(
    id: string,
    idempotencyKey: string | undefined,
    dto: RefundPaymentDto,
  ): Promise<RefundRequest> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    return {
      endpoint: 'POST /v1/payment-intents/:id/refund',
      key,
      body: targeted(id, dto),
      options: {
        terminalRefusals: REFUND_REFUSALS,
        bindResponse: true,
        mayReplay: await this.payments.refundReplayGuard(id, dto.reason),
        stored: (stored, status, project, verified) =>
          verifiedPaymentView(
            stored,
            status,
            HttpStatus.OK,
            project && toRefundView(project(stored, verified)),
          ),
      },
    };
  }
}

/** The refund response, built inside the transaction that records the refund. */
function toRefundView(result: RefundResultView) {
  return {
    paymentIntentId: result.paymentIntentId,
    reversalJournalId: result.reversalJournalId,
    amountMinor: result.amountMinor.toString(),
    currency: result.currency,
    provider: result.provider,
    simulated: result.simulated,
    refundedAt: result.refundedAt.toISOString(),
    balances: {
      ledgerBalanceMinor: result.balances.ledgerBalanceMinor.toString(),
      pendingBalanceMinor: result.balances.pendingBalanceMinor.toString(),
      availableBalanceMinor: result.balances.availableBalanceMinor.toString(),
    },
  };
}
