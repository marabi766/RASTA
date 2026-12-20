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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  currentActor,
  getContext,
  RastaError,
  RequirePlatformUserId,
  toJsonSchema,
  zodPipe,
} from '@rasta/nest-common';
import { z } from 'zod';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import {
  idempotentRequest,
  REPLAY_DEADLINE_HEADER,
  type IdempotencyHeaders,
  type IdempotentRequest,
} from '../shared/idempotency';
import {
  APPROVAL_DEPENDENCIES,
  ApprovalCommand,
  type ApprovalDependencies,
} from './approval-command';
import { recoverApprovalDecision } from './approval-decision-recovery';
import { approvalDetailSchema } from './approver-inbox';

// OpenAPI counts code points. ApprovalCommand validates the canonical reason in approval-round.
const MAX_REASON_LENGTH = 500;
const { approvalId, currentStepOrder, terms } = approvalDetailSchema.shape;
const targetSchema = z.strictObject({
  id: approvalId,
  organizationId: terms.shape.organizationId,
  rfqId: terms.shape.rfqId,
  currentStepOrder,
});
type Target = Parameters<ApprovalCommand['execute']>[0];

// ADR-070 §6. Keep unregistered until the durable lookup, decision and audit are wired.
export const APPROVAL_DECISION_TARGET = Symbol('APPROVAL_DECISION_TARGET');

/** Read only the original server observation for this actor, authority and key.
 * Scope by signed roles and approval ID. Return null for missing or ambiguous
 * matches. Never substitute a later pending step, even on a retry. */
export type ResolveApprovalDecisionTarget = (
  scope: Readonly<{
    id: string;
    authorityOrganizationId: string;
    roles: readonly string[];
    actor: ReturnType<typeof currentActor>;
    key: string;
  }>,
) => Promise<Target | null>;

async function resolveTarget(
  resolve: ResolveApprovalDecisionTarget,
  deps: Pick<ApprovalDependencies, 'auditRefusal'>,
  id: string,
  request: IdempotentRequest,
): Promise<Target> {
  const { organizationId, roles, authType } = getContext();
  let observation: Target | null = null;
  try {
    if (authType === 'USER' && organizationId) {
      observation = await resolve({
        id,
        authorityOrganizationId: organizationId,
        roles: [...roles],
        actor: currentActor({ requirePlatformUserId: true }),
        key: request.key,
      });
    }
  } catch {
    // Even a platform error from the lookup may contain confidential details.
    const failure = RastaError.internal('Approval lookup failed');
    await deps.auditRefusal(id, failure.code);
    throw failure;
  }
  const target = targetSchema.safeParse(observation);
  if (!target.success || target.data.id !== id) {
    const failure = RastaError.notFound('PurchaseOrderApproval');
    await deps.auditRefusal(id, failure.code);
    throw failure;
  }
  return target.data;
}

const decisionSchema = toJsonSchema(
  z.strictObject({
    decision: z.enum(['GRANT', 'REJECT']),
    reason: z.string().max(MAX_REASON_LENGTH).optional(),
  }),
);
const receiptSchema = toJsonSchema(
  z.strictObject({
    approvalId,
    stepOrder: currentStepOrder,
    decision: z.enum(['APPROVED', 'REJECTED']),
  }),
);

@ApiTags('purchase-order-approvals')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'purchase-order-approvals', version: '1' })
export class ApprovalDecisionController {
  constructor(
    private readonly command: ApprovalCommand,
    @Inject(APPROVAL_DECISION_TARGET) private readonly resolve: ResolveApprovalDecisionTarget,
    @Inject(APPROVAL_DEPENDENCIES)
    private readonly deps: ApprovalDependencies,
  ) {}

  @Post(':id/decision')
  @RequirePlatformUserId()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({
    name: REPLAY_DEADLINE_HEADER,
    required: false,
    description: 'Last permitted attempt in milliseconds since the Unix epoch.',
  })
  @ApiOperation({
    operationId: 'decidePurchaseOrderApproval',
    summary: 'Decide one purchase order approval step. The receipt does not indicate issuance.',
  })
  @ApiBody({ schema: decisionSchema })
  @ApiOkResponse({ schema: receiptSchema })
  async decide(
    @Param('id', zodPipe(approvalId)) id: string,
    @Headers() headers: IdempotencyHeaders,
    @Query(zodPipe(z.strictObject({}))) _query: Record<string, never>,
    @Body() input: unknown,
  ): ReturnType<ApprovalCommand['execute']> {
    const request = idempotentRequest(headers);
    const target = await resolveTarget(this.resolve, this.deps, id, request);
    return this.command.execute(target, input, request);
  }

  @Post(':id/decision/receipt')
  @RequirePlatformUserId()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: REPLAY_DEADLINE_HEADER, required: false })
  @ApiOperation({
    operationId: 'recoverPurchaseOrderApprovalDecisionReceipt',
    summary: 'Recover the original approver’s decision receipt',
    description:
      'Repeat the original key and decision body. A missing receipt leaves the outcome unconfirmed. A receipt does not indicate issuance.',
  })
  @ApiBody({ schema: decisionSchema })
  @ApiOkResponse({ schema: receiptSchema })
  async recoverReceipt(
    @Param('id', zodPipe(approvalId)) id: string,
    @Headers() headers: IdempotencyHeaders,
    @Query(zodPipe(z.strictObject({}))) _query: Record<string, never>,
    @Body() input: unknown,
  ): ReturnType<ApprovalCommand['execute']> {
    const request = idempotentRequest(headers);
    const target = await resolveTarget(this.resolve, this.deps, id, request);
    return recoverApprovalDecision(this.deps, target, input, request);
  }
}
