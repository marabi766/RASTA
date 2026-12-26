import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePlatformUserId, toJsonSchema, zodPipe } from '@rasta/nest-common';
import type { z } from 'zod';
import { openingId } from '../rfq/opening.dto';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  idempotentRequest,
  type IdempotencyHeaders,
  type IdempotencyStore,
} from '../shared/idempotency';
import {
  approvalRequestSchema,
  recoverApprovalReceipt,
  type ApprovalReceipt,
} from './approval-request';
import { requestBuyerApproval } from './selection-command';

// ADR-070 §6. Purchase order commands stay outside the production module.
export const BUYER_APPROVAL_DEPENDENCIES = Symbol('BUYER_APPROVAL_DEPENDENCIES');

const receiptSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['approvalId'],
  properties: { approvalId: { type: 'string' } },
};

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class PurchaseOrderController {
  constructor(
    @Inject(BUYER_APPROVAL_DEPENDENCIES)
    private readonly dependencies: Parameters<typeof requestBuyerApproval>[0] & {
      readonly store: Pick<IdempotencyStore, 'hash'>;
    },
  ) {}

  @RequirePlatformUserId()
  @Post(':id/purchase-order')
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    operationId: 'issuePurchaseOrder',
    summary: 'Request approval of a selected quotation',
    description: 'Returns only a pending approval receipt. No purchase order is issued.',
  })
  @ApiBody({ schema: toJsonSchema(approvalRequestSchema) })
  @ApiAcceptedResponse({ schema: receiptSchema })
  requestApproval(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(approvalRequestSchema)) selection: z.infer<typeof approvalRequestSchema>,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<ApprovalReceipt> {
    return requestBuyerApproval(this.dependencies, id, selection, idempotentRequest(headers));
  }

  // POST keeps the original selection and justification out of the URL.
  @RequirePlatformUserId()
  @Post(':id/purchase-order/receipt')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    operationId: 'recoverPurchaseOrderApprovalReceipt',
    summary: 'Recover the original requester’s submission receipt',
    description:
      'Repeat the original key and selection including the reviewed quotation revision. A receipt proves submission only. A missing receipt does not rule out a submission.',
  })
  @ApiBody({ schema: toJsonSchema(approvalRequestSchema) })
  @ApiOkResponse({ schema: receiptSchema })
  recoverReceipt(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(approvalRequestSchema)) selection: z.infer<typeof approvalRequestSchema>,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<ApprovalReceipt> {
    return recoverApprovalReceipt(this.dependencies, id, selection, idempotentRequest(headers));
  }
}
