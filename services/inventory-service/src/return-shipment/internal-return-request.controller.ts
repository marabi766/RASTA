import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AllowService, zodPipe } from '@rasta/nest-common';
import type { InventoryEnv } from '../config/env';
import { assertReturnShipmentsEnabled } from '../config/return-shipments';
import { ENV } from '../tokens';
import {
  type MirrorFactsView,
  DISPATCH_FENCE_CALLER,
  ReturnDispatchFenceService,
} from './dispatch-fence';
import type { ReceiptEvidenceView } from './receipt-evidence';
import {
  receiptEvidenceQuerySchema,
  type ReceiptEvidenceQuery,
  withdrawDispatchSchema,
  type DispatchWithdrawalView,
  type ReturnRequestShipmentView,
  type WithdrawDispatchDto,
} from './dto';

const CALLER_RULE =
  'Reserved for `marketplace-service`’s service token, sent in `X-Internal-Token` with no ' +
  '`Authorization` header and signed for the return request’s **supplier** — the organization in ' +
  'whose books its shipment would be; every other service and every user token is 403, and so is ' +
  'a token signed for no organization.';

/**
 * The internal routes the owner of return requests asks (ADR-061 § 4, Q-133 (9)). See
 * `dispatch-fence.ts`. HTTP ↔ DTO only (AGENTS.md A-10).
 */
@ApiTags('return-requests-internal')
@Controller({ path: 'internal/return-requests', version: '1' })
export class InternalReturnRequestController {
  constructor(
    private readonly fence: ReturnDispatchFenceService,
    @Inject(ENV) private readonly env: Pick<InventoryEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  @Get(':id/receipt-evidence')
  @AllowService(DISPATCH_FENCE_CALLER)
  @ApiQuery({ name: 'includeDispatch', enum: ['true'], required: false })
  @ApiOperation({
    summary: 'Verify the original receipt of a return shipment (internal)',
    description:
      CALLER_RULE +
      ' Returns receipt.dispatchedAt and the verified RETURN_SHIPMENT_RECEIVED event, or receipt null ' +
      'when no receipt or retained delivery exists. With includeDispatch=true, receipt.dispatch ' +
      'also carries the reservationId and original RETURN_SHIPMENT_DISPATCHED event. Both ' +
      'deliveries must be retained or receipt is null. No goods, stock or financial writes.',
  })
  async receiptEvidence(
    @Param('id') id: string,
    @Query(zodPipe(receiptEvidenceQuerySchema)) query: ReceiptEvidenceQuery = {},
  ): Promise<ReceiptEvidenceView> {
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return query.includeDispatch
      ? this.fence.receiptEvidence(id, true)
      : this.fence.receiptEvidence(id);
  }

  @Get(':id/return-mirror')
  @AllowService(DISPATCH_FENCE_CALLER)
  @ApiOperation({
    summary: 'Verify historical return lines (internal)',
    description:
      CALLER_RULE +
      ' Returns receipt and resolution in their inventory event payload formats, each null until recorded. Read only.',
  })
  async mirrorFacts(@Param('id') id: string): Promise<MirrorFactsView> {
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.fence.mirrorFacts(id);
  }

  @Get(':id/return-shipment')
  @AllowService(DISPATCH_FENCE_CALLER)
  @ApiOperation({
    summary: 'State whether a return request has a return shipment here (internal)',
    description:
      `${CALLER_RULE} Answers the return shipment recorded for the request, whatever its status, ` +
      'or `returnShipment: null` when there is none — never 404, so a missing route or a proxy ' +
      'can never be read as "none". Asked by marketplace before an AUTHORIZED return is ' +
      'cancelled (Q-133 (9)). Nothing is written.',
  })
  async shipmentOf(@Param('id') id: string): Promise<ReturnRequestShipmentView> {
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.fence.shipmentOf(id);
  }

  @Post(':id/dispatch-withdrawal')
  @HttpCode(200)
  @AllowService(DISPATCH_FENCE_CALLER)
  @ApiOperation({
    summary:
      'Withdraw a dispatch reservation of a return request, unless it has a shipment (internal)',
    description:
      `${CALLER_RULE} Under the lock a return shipment of the request is recorded under: if the ` +
      'request has a return shipment here, `outcome: DISPATCHED` names it and nothing is ' +
      'written; otherwise the reservation is recorded as withdrawn (`outcome: WITHDRAWN`) and no ' +
      'return shipment carrying it is ever recorded — a later dispatch under it is 409 ' +
      '`RETURN_DISPATCH_WITHDRAWN`. Idempotent: a reservation already withdrawn answers as it ' +
      'was. Marketplace releases its reservation only on WITHDRAWN (Q-133 (9)(a)). No ' +
      'Idempotency-Key: the withdrawal is its own idempotency.',
  })
  async withdraw(
    @Param('id') id: string,
    @Body(zodPipe(withdrawDispatchSchema)) dto: WithdrawDispatchDto,
  ): Promise<DispatchWithdrawalView> {
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.fence.withdraw(id, dto);
  }
}
