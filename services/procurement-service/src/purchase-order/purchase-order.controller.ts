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
import { ApiAcceptedResponse, ApiBody, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, toJsonSchema, zodPipe } from '@rasta/nest-common';
import type { z } from 'zod';
import { openingId } from '../rfq/opening.dto';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import type { ApprovalReceipt } from './approval-request';
import { selectionSchema } from './selection';
import { requestBuyerApproval } from './selection-command';

// ADR-070 §6. Keep out of the production module until storage and audit are wired.
export const BUYER_APPROVAL_DEPENDENCIES = Symbol('BUYER_APPROVAL_DEPENDENCIES');

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class PurchaseOrderController {
  constructor(
    @Inject(BUYER_APPROVAL_DEPENDENCIES)
    private readonly dependencies: Parameters<typeof requestBuyerApproval>[0],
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
  @ApiBody({ schema: toJsonSchema(selectionSchema) })
  @ApiAcceptedResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['approvalId'],
      properties: { approvalId: { type: 'string' } },
    },
  })
  requestApproval(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(selectionSchema)) selection: z.infer<typeof selectionSchema>,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<ApprovalReceipt> {
    return requestBuyerApproval(this.dependencies, id, selection, idempotentRequest(headers));
  }
}
