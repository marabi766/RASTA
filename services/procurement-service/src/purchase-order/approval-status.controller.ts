import { Controller, Get, Header, Inject, Param, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, toJsonSchema, zodPipe } from '@rasta/nest-common';
import { openingId } from '../rfq/opening.dto';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  approvalStatusesSchema,
  listBuyerApprovals,
  type ApprovalStatusDependencies,
  type ApprovalStatuses,
} from './approval-status';

export const BUYER_APPROVAL_STATUS_DEPENDENCIES = Symbol('BUYER_APPROVAL_STATUS_DEPENDENCIES');

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class BuyerApprovalStatusController {
  constructor(
    @Inject(BUYER_APPROVAL_STATUS_DEPENDENCIES)
    private readonly dependencies: ApprovalStatusDependencies,
  ) {}

  @RequirePlatformUserId()
  @Get(':id/purchase-order-approvals')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    operationId: 'listBuyerPurchaseOrderApprovals',
    summary: 'List buyer approval rounds, newest first',
    description:
      'Each round includes its required steps and the original requested terms. Terms are null without quotation opening access or before evaluation. Approval does not issue a purchase order.',
  })
  @ApiOkResponse({ schema: toJsonSchema(approvalStatusesSchema) })
  listApprovals(@Param('id', zodPipe(openingId)) id: string): Promise<ApprovalStatuses> {
    return listBuyerApprovals(this.dependencies, id);
  }
}
