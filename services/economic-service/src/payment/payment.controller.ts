import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, zodPipe } from '@rasta/nest-common';
import { type PaymentReplay, verifiedPaymentView } from './payment-replay';
import { PaymentService, REFUND_REFUSALS, type RefundResultView } from './payment.service';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { assertNotAuditor } from '../access/access';
import { toPaymentIntentView } from '../shared/views';
import {
  listPaymentsQuerySchema,
  refundPaymentSchema,
  type ListPaymentsQuery,
  type PaymentIntentView,
  type RefundJournalStatus,
  type RefundPaymentDto,
} from './dto';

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
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'One payment intent — its current state',
    description:
      'The authoritative current state, unlike a replayed top-up response, which is the ' +
      'historical one (docs/06 § 6.8). A CAPTURED intent whose refund has not finished says ' +
      'so in `failureReason`: `REFUND_REQUESTED`, `REFUND_UNKNOWN`, `REFUNDED_NOT_REVERSED` ' +
      'or `REFUND_DECLINED_RELEASE_PENDING` (ADR-064). For REFUNDED intents, `refundJournal` ' +
      'is POSTED only for a verified matching reversal, otherwise UNVERIFIED. It is null for other states. ' +
      '`refundJournalPostedAt` is the UTC posting time of that verified reversal, otherwise null.',
  })
  async get(@Param('id') id: string): Promise<
    PaymentIntentView & {
      refundJournal: RefundJournalStatus;
      refundJournalPostedAt: string | null;
    }
  > {
    assertNotAuditor();
    const { intent, refundJournal, refundJournalPostedAt } = await this.payments.get(id);
    return {
      ...toPaymentIntentView(intent),
      refundJournal,
      refundJournalPostedAt: refundJournalPostedAt?.toISOString() ?? null,
    };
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
      '`Idempotency-Key`. A refund the payment provider declined is final: the same key and ' +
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
  ): Promise<ReturnType<typeof toRefundView>> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    // A key conflict can disclose prior use before the replay guard runs.
    await this.payments.ownIntent(id);

    return this.idempotency.run<
      ReturnType<typeof toRefundView>,
      PaymentReplay<RefundResultView> | undefined
    >(
      'POST /v1/payment-intents/:id/refund',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => this.payments.refund(id, dto.reason, answer.map(toRefundView)),
      {
        terminalRefusals: REFUND_REFUSALS,
        bindResponse: true,
        mayReplay: (stored) => this.payments.refundReplay(id, dto.reason, stored !== undefined),
        stored: (stored, status, project, verified) =>
          verifiedPaymentView(
            stored,
            status,
            HttpStatus.OK,
            project && toRefundView(project(stored, verified)),
          ),
      },
    );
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
