import { Controller, Get, Header, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId } from '@rasta/nest-common';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  listApproverInbox,
  type ApproverInbox,
  type ApproverInboxDependencies,
} from './approver-inbox';

// ADR-070 §6. Keep out of the production module until storage and refusal audit are wired.
export const APPROVER_INBOX_DEPENDENCIES = Symbol('APPROVER_INBOX_DEPENDENCIES');

@ApiTags('purchase-order-approvals')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'purchase-order-approvals', version: '1' })
export class ApproverInboxController {
  constructor(
    @Inject(APPROVER_INBOX_DEPENDENCIES)
    private readonly dependencies: ApproverInboxDependencies,
  ) {}

  @Get()
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    operationId: 'listPurchaseOrderApprovals',
    summary: 'List pending steps for the authenticated approval authority',
    description: 'Omit both parameters on the first page. Send both fields of nextCursor together.',
  })
  @ApiQuery({ name: 'approvalId', type: String, required: false })
  @ApiQuery({
    name: 'organizationId',
    type: String,
    required: false,
    description: 'Buyer cursor position only. The authority comes from the authenticated context.',
  })
  @ApiOkResponse({ description: 'Authorized approval terms and a nullable nextCursor.' })
  list(@Query() query: Record<string, unknown>): Promise<ApproverInbox> {
    // Preserve duplicates and unknown fields for strict validation and refusal audit.
    return listApproverInbox(this.dependencies, Object.keys(query).length ? query : undefined);
  }
}
