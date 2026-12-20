import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePlatformUserId, toJsonSchema, zodPipe } from '@rasta/nest-common';
import { z } from 'zod';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  idempotentRequest,
  REPLAY_DEADLINE_HEADER,
  type IdempotencyHeaders,
} from '../shared/idempotency';
import {
  APPROVAL_OBSERVATIONS,
  captureApprovalObservation,
  type ApprovalObservationRepository,
} from './approval-observation';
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
    @Inject(APPROVAL_OBSERVATIONS)
    private readonly observations: ApprovalObservationRepository,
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

  @Post(':id/observation')
  @RequirePlatformUserId()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: REPLAY_DEADLINE_HEADER, required: false })
  @ApiOperation({
    operationId: 'observePurchaseOrderApproval',
    summary: 'Bind the reviewed terms and step to the key for a subsequent decision',
  })
  @ApiBody({ schema: toJsonSchema(approvalDetailSchema) })
  @ApiNoContentResponse({ description: 'Review recorded. No decision or issuance was made.' })
  @ApiNotFoundResponse({ description: 'No matching authorized review.' })
  observe(
    @Param('id', zodPipe(approvalDetailSchema.shape.approvalId)) id: string,
    @Query(zodPipe(z.strictObject({}))) _query: Record<string, never>,
    @Headers() headers: IdempotencyHeaders,
    @Body(zodPipe(approvalDetailSchema)) reviewed: ApprovalDetail,
  ): Promise<void> {
    return captureApprovalObservation(
      this.dependencies,
      this.observations,
      id,
      reviewed,
      idempotentRequest(headers),
    );
  }
}
