import { Controller, Get, Header, Inject, Param, Query, UseGuards } from '@nestjs/common';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePlatformUserId, toJsonSchema } from '@rasta/nest-common';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  approvalDetailSchema,
  getApproverInboxDetail,
  listApproverInbox,
  type ApprovalDetail,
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

  @Get(':id')
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    operationId: 'getPurchaseOrderApproval',
    summary: 'Read frozen purchase order terms for the current approval authority',
  })
  @ApiOkResponse({ schema: toJsonSchema(approvalDetailSchema) })
  @ApiNotFoundResponse({ description: 'No visible pending approval for this ID.' })
  detail(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<ApprovalDetail> {
    return getApproverInboxDetail(this.dependencies, id, query);
  }
}
