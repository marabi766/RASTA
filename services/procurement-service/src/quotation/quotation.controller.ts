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
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiNoContentResponse, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, zodPipe } from '@rasta/nest-common';
import { JSON_BODY_LIMIT_BYTES } from '../shared/body-parser';
import {
  IdempotencyStore,
  idempotentRequest,
  type IdempotencyHeaders,
} from '../shared/idempotency';
import {
  QUOTATION_BODY_MAX_BYTES,
  putQuotationSchema,
  withdrawQuotationSchema,
  type AuthenticatedQuotationReceipt,
  type PutQuotationDto,
  type QuotationReceiptView,
  type WithdrawQuotationDto,
} from './dto';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import { authenticateReceipt, receiptKey } from './receipt-tag';
import { QuotationService } from './quotation.service';

/** The route templates the idempotency store keys on: a closed set, never an id. */
export const PUT_QUOTATION_ENDPOINT = 'PUT /v1/rfqs/{id}/quotations/mine';
export const WITHDRAW_QUOTATION_ENDPOINT = 'POST /v1/rfqs/{id}/quotations/mine/withdraw';

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description: '8 to 255 characters. Scoped to the organization.',
} as const;

const SUPPLIER_NOTE =
  'An invited supplier’s person only: a role PROCUREMENT_SUPPLIER_ROLES names (default SUPPLIER) ' +
  'in the organization the RFQ invites. A missing supplier role, a service token, or any of ' +
  'AUDITOR, SYSTEM_ADMIN or UNION_ADMIN (even alongside SUPPLIER) returns 403 before a key is ' +
  'claimed or a receipt replayed. An RFQ that does not ' +
  'invite the caller’s organization, of any other organization, or that does not exist is the same ' +
  '404, and nothing is written (S-03). Before the deadline only: the RFQ is share-locked, then the ' +
  'database clock read — at or after quotationClosingAt, or an RFQ no longer PUBLISHED, is 422 ' +
  'QUOTATION_WINDOW_CLOSED, also when the database refuses the write on its own clock. Requires an ' +
  '`Idempotency-Key` (docs/06 § 6.8; 400 without one): the same key with the same request from the ' +
  'same user returns the original receipt if still authorized. Another request or user gets 409 ' +
  'IDEMPOTENCY_KEY_REUSED. The request is recognised by a keyed, salted digest bound to the ' +
  'organization and the user, never a plain hash of the price. The answer is the receipt and the ' +
  'state, never the content (ADR-066 § 4); no price, answer or note reaches an event or a log.';

/**
 * An invited supplier's sealed quotation on an RFQ (ADR-070 § 4, plan PR 8). HTTP ↔ DTO only
 * (A-10); who may act and when is `QuotationService`.
 */
@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class QuotationController {
  constructor(
    private readonly quotations: QuotationService,
    private readonly idempotency: IdempotencyStore,
  ) {}

  @RequirePlatformUserId()
  @Get(':id/quotations/mine')
  @Header('Cache-Control', 'private, no-store')
  @ApiNoContentResponse({ description: 'Invited supplier with no quotation.' })
  @ApiOperation({
    operationId: 'getOwnQuotationReceipt',
    summary: 'Read the invited supplier’s latest receipt, including after closing',
    description:
      'Returns only receipt metadata, including withdrawal status. After request guards, a caller ' +
      'without supplier access to another organization’s RFQ receives 404 NOT_FOUND whether ' +
      'invited or not. Reads and denials are audited only for the buyer or a currently invited ' +
      'organization. No quotation is submitted or replayed.',
  })
  async readOwnReceipt(
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<AuthenticatedQuotationReceipt | void> {
    const bindingKey = receiptKey(headers.authorization);
    const snapshot = await this.quotations.readOwnReceipt(id);
    if (snapshot) return authenticateReceipt(bindingKey, snapshot, snapshot.receipt);
    response.status(HttpStatus.NO_CONTENT);
  }

  @RequirePlatformUserId()
  @Put(':id/quotations/mine')
  @HttpCode(200)
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOperation({
    summary: 'Seal the caller organization’s quotation on an RFQ, or its next revision',
    description:
      'Without expectedRevision, the first quotation (one per organization and RFQ: 409 ' +
      'ALREADY_EXISTS when it has one, a withdrawn one included); with it, the next revision of ' +
      'the caller’s own (none: 404; moved: 409 OPTIMISTIC_LOCK_FAILED; withdrawn: 422 ' +
      'QUOTATION_NOT_SUBMITTED; past PROCUREMENT_QUOTATION_MAX_REVISIONS: 422 ' +
      `QUOTATION_REVISION_LIMIT). A body above ${QUOTATION_BODY_MAX_BYTES} bytes of compact JSON, ` +
      'counted after its text is made canonical, is 400 VALIDATION_FAILED; a request above ' +
      `${JSON_BODY_LIMIT_BYTES} bytes as sent is not read: 413 PAYLOAD_TOO_LARGE, whatever it ` +
      'holds. The content is judged against the RFQ before anything is sealed ' +
      'or written: one answer per criterion (422 UNKNOWN_CRITERION / CRITERION_UNANSWERED), and ' +
      'unitPriceMinor × the RFQ’s totalQuantity at most 2^63 − 1 (422 ' +
      'QUOTATION_AMOUNT_OUT_OF_RANGE). The supplier’s standing is then asked of supplier-service ' +
      '— an approved GOODS_SUPPLY qualification and no open suspension, or 422 ' +
      'SUPPLIER_NOT_ELIGIBLE; unreachable 503 UPSTREAM_UNAVAILABLE, slower than ' +
      'PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS 504 — and the instant of its answer kept with the ' +
      'receipt. The content is sealed under the RFQ’s key (ADR-066 § 2), the RFQ’s receipt chain ' +
      'extended (ADR-066 § 3), and QUOTATION_SUBMITTED / QUOTATION_REVISED published with the ' +
      `receipt, its predecessor and the digests. ${SUPPLIER_NOTE}`,
  })
  async put(
    @Param('id') id: string,
    @Body(zodPipe(putQuotationSchema)) dto: PutQuotationDto,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<AuthenticatedQuotationReceipt> {
    const bindingKey = receiptKey(headers.authorization);
    const key = idempotentRequest(headers);
    const hasher = await this.quotations.requestHasher(id);
    const { result } = await this.idempotency.execute<QuotationReceiptView>(
      PUT_QUOTATION_ENDPOINT,
      key,
      { id, ...dto },
      200,
      (fence) => this.quotations.put(id, dto, fence),
      {
        project: (stored) =>
          this.quotations.replayReceipt(
            id,
            { command: 'PUT', expectedRevision: dto.expectedRevision },
            stored,
          ),
      },
      hasher,
    );
    return authenticateReceipt(bindingKey, hasher, result, { id: key.key, body: dto });
  }

  @RequirePlatformUserId()
  @Post(':id/quotations/mine/withdraw')
  @HttpCode(200)
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiOperation({
    summary: 'Withdraw the caller organization’s quotation on an RFQ',
    description:
      'SUBMITTED → WITHDRAWN at the revision the caller read (moved: 409 OPTIMISTIC_LOCK_FAILED; ' +
      'already withdrawn: 422 QUOTATION_NOT_SUBMITTED; none: 404). Final: no second quotation on ' +
      'the RFQ. The standing is not asked again. QUOTATION_WITHDRAWN names the quotation and the ' +
      `revision; it extends no receipt chain. ${SUPPLIER_NOTE}`,
  })
  async withdraw(
    @Param('id') id: string,
    @Body(zodPipe(withdrawQuotationSchema)) dto: WithdrawQuotationDto,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<AuthenticatedQuotationReceipt> {
    const bindingKey = receiptKey(headers.authorization);
    const key = idempotentRequest(headers);
    const hasher = await this.quotations.requestHasher(id);
    const { result } = await this.idempotency.execute<QuotationReceiptView>(
      WITHDRAW_QUOTATION_ENDPOINT,
      key,
      { id, ...dto },
      200,
      (fence) => this.quotations.withdraw(id, dto, fence),
      {
        project: (stored) =>
          this.quotations.replayReceipt(
            id,
            { command: 'WITHDRAW', expectedRevision: dto.expectedRevision },
            stored,
          ),
      },
      hasher,
    );
    return authenticateReceipt(bindingKey, hasher, result, { id: key.key, body: dto });
  }
}
