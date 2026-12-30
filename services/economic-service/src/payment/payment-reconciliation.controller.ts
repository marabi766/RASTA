import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles, zodPipe } from '@rasta/nest-common';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { assertNotAuditor } from '../access/access';
import {
  PaymentReconciliationOperator,
  reconciliationReceipt,
  resolutionReceipt,
  resolutionReceiptStatus,
  type ResolutionReceipt,
  type EscalatedReconciliationPage,
  type OperatorActor,
  type RequeueReceipt,
  type ReconciliationTaskView,
  type ResolutionView,
} from './payment-reconciliation.operator';
import {
  listEscalatedReconciliationsQuerySchema,
  refundKinds,
  type ListEscalatedReconciliationsQuery,
  operatorDecisionSchema,
  requeueSchema,
  type RequeueDto,
  proposeResolutionSchema,
  type OperatorDecisionDto,
  type ProposeResolutionDto,
} from './dto';

interface ReconciliationRequest<T> {
  endpoint: string;
  key: string;
  body: unknown;
  options: ReturnType<typeof reconciliationReceipt<T>>;
}

interface RequeueCommandReceipt {
  operation: 'requeue';
  submissionId: string;
  paymentIntentId: string;
  requeueId: string;
  taskId: string;
  kind: ReconciliationTaskView['kind'];
  taskCreatedAt: string;
  escalatedAt: string | null;
}

const decisionEndpoints = {
  approve: 'POST /v1/payment-intents/:id/reconciliation/resolutions/:resolutionId/approve',
  reject: 'POST /v1/payment-intents/:id/reconciliation/resolutions/:resolutionId/reject',
} as const;

/**
 * The operator path for an unfinished refund the reconciler escalated
 * (ADR-064 § 6, step B3). It replaces the runbook's manual UPDATE.
 *
 * The role ceiling here is the widest configuration may grant
 * (`SYSTEM_ADMIN`, `UNION_ADMIN`); the operator narrows it to
 * `ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES` — `SYSTEM_ADMIN` by
 * default (Q-82). Every write requires an `Idempotency-Key`.
 */
@ApiTags('payment-intents')
@Controller({ path: 'payment-intents', version: '1' })
export class PaymentReconciliationController {
  constructor(
    private readonly operator: PaymentReconciliationOperator,
    private readonly idempotency: IdempotencyStore,
  ) {}

  @Get('reconciliation/escalated')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'List escalated REFUND and UNCREDITED_REFUND tasks for this organization',
    description:
      'Resolvers only. Returns items ordered by escalation time then task id, both descending, ' +
      'with hasMore and nextCursor. Each item contains id, paymentIntentId, kind, status, ' +
      'attempts, lastOutcome and escalatedAt. Use paymentIntentId for details. Restart from the first ' +
      'page if the cursor leaves the filtered queue (400).',
  })
  @ApiResponse({ status: 200, description: 'Page of current escalations' })
  @ApiResponse({ status: 400, description: 'Invalid query or cursor outside this queue' })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Resolver access required' })
  @ApiResponse({ status: 500, description: 'Internal error' })
  @ApiQuery({
    name: 'kind',
    required: false,
    enum: [...refundKinds],
    description: 'Restrict the queue and cursor to one refund kind, optionally awaiting review.',
  })
  @ApiQuery({
    name: 'awaitingReview',
    required: false,
    schema: { type: 'boolean', default: false },
    description: 'When true, only include tasks with a resolution pending approval.',
  })
  @ApiQuery({
    name: 'cursor',
    type: String,
    required: false,
    description: 'Last task id on the previous page',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
  })
  listEscalated(
    @Query(zodPipe(listEscalatedReconciliationsQuerySchema))
    query: ListEscalatedReconciliationsQuery,
  ): Promise<EscalatedReconciliationPage> {
    return this.operator.listEscalated(query);
  }

  @Get(':id/reconciliation')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'The reconciliation of one payment intent: its task and every resolution',
    description:
      'What the reconciler last observed (`lastOutcome`, `attempts`), whether a person has ' +
      'it (`ESCALATED`), and every operator resolution proposed for it, newest first.',
  })
  view(@Param('id') id: string) {
    assertNotAuditor();
    return this.operator.view(id);
  }

  // A conflict can reveal prior key use before the replay guard runs.
  // Check visibility now and again on replay. Execution still checks under lock.
  private async preauthorize(
    idempotencyKey: string | undefined,
    id: string,
    resolutionId?: string,
  ): Promise<{ actor: OperatorActor; key: string; mayReplay: () => Promise<void> }> {
    const actor = this.operator.authorize();
    const key = requireIdempotencyKey(idempotencyKey);
    const mayReplay = (): Promise<void> => this.operator.assertMayReplay(id, resolutionId);
    await mayReplay();
    return { actor, key, mayReplay };
  }

  @Post(':id/reconciliation/requeue')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Put the reviewed escalation back for the reconciler, due now',
    description:
      'Attempts reset; the reconciler asks the provider again. Moves no money, so one ' +
      'resolver is enough. Refused (409) while the reconciler holds the task, while a ' +
      'resolution awaits approval, or if the reviewed task or escalation has changed.',
  })
  async requeue(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(requeueSchema)) dto: RequeueDto,
  ): Promise<ReconciliationTaskView> {
    const { endpoint, key, body, options } = await this.requeueRequest(id, idempotencyKey, dto);
    const receipt = await this.idempotency.run<RequeueReceipt, RequeueReceipt>(
      endpoint,
      key,
      body,
      200,
      (answer) => this.operator.requeue(id, dto, answer),
      options,
    );
    return receipt.task;
  }

  @Post(':id/reconciliation/requeue/receipt')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Read the original requeue receipt without executing the command',
    description:
      'Requires the original Idempotency-Key, resolver and identical requeue body. ' +
      'Confirms only that submission, regardless of later task activity or refund outcome.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Verified operation, submissionId, paymentIntentId, requeueId, taskId, kind, taskCreatedAt and escalatedAt only',
  })
  @ApiResponse({ status: 403, description: 'Current resolver access required' })
  @ApiResponse({
    status: 404,
    description: 'No completed, verifiable receipt in this organization',
  })
  @ApiResponse({ status: 409, description: 'The key belongs to a different request or actor' })
  async requeueReceipt(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(requeueSchema)) dto: RequeueDto,
  ): Promise<RequeueCommandReceipt> {
    const { endpoint, key, body, options } = await this.requeueRequest(id, idempotencyKey, dto);
    const { requeueId, task } = await this.idempotency.readBoundReceipt<
      RequeueReceipt,
      RequeueReceipt
    >(endpoint, key, body, options);
    return {
      operation: 'requeue',
      submissionId: key,
      paymentIntentId: id,
      requeueId,
      taskId: task.id,
      kind: task.kind,
      taskCreatedAt: task.createdAt,
      escalatedAt: task.escalatedAt,
    };
  }

  private async requeueRequest(
    id: string,
    idempotencyKey: string | undefined,
    dto: RequeueDto,
  ): Promise<ReconciliationRequest<RequeueReceipt>> {
    const { actor, key, mayReplay } = await this.preauthorize(idempotencyKey, id);
    return {
      endpoint: 'POST /v1/payment-intents/:id/reconciliation/requeue',
      key,
      body: targeted(id, boundTo(actor, dto)),
      options: reconciliationReceipt<RequeueReceipt>(actor, mayReplay, (stored) =>
        this.operator.requeueEvidence(id, actor, dto, stored),
      ),
    };
  }

  @Post(':id/reconciliation/resolutions')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Propose a resolution: what the provider did, on evidence',
    description:
      'Requires the reviewed expectedTaskId and expectedEscalatedAt (UTC with milliseconds). ' +
      'A changed escalation returns 409. Records the provider’s outcome as the evidence shows it — `REFUNDED`, `DECLINED` or ' +
      '`NOT_REACHED` — with a mandatory evidence reference. Moves nothing: the resolution is ' +
      '`PENDING_APPROVAL` until a second resolver, neither the proposer nor the payment’s ' +
      'creator, approves it. Refused with 422 for an outcome that is already known, or for a ' +
      'refund out of a wallet that is not active; 409 ALREADY_EXISTS while another awaits ' +
      'approval.',
  })
  async propose(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(proposeResolutionSchema)) dto: ProposeResolutionDto,
  ): Promise<ResolutionView> {
    const { endpoint, key, body, options } = await this.proposalRequest(id, idempotencyKey, dto);
    return this.idempotency.run<ResolutionView, ResolutionView>(
      endpoint,
      key,
      body,
      200,
      (answer) => this.operator.propose(id, dto, answer),
      options,
    );
  }

  @Post(':id/reconciliation/resolutions/receipt')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Check a lost four-eyes proposal response without submitting a decision',
    description: 'Read only. Supply the original Idempotency-Key and identical proposal body.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Verified submissionId, operation, paymentIntentId, resolutionId and recordedAt only',
  })
  @ApiResponse({ status: 403, description: 'Current resolver access required' })
  @ApiResponse({
    status: 404,
    description: 'No completed, verifiable receipt in this organization',
  })
  @ApiResponse({ status: 409, description: 'The key belongs to a different request or actor' })
  async proposalReceipt(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(proposeResolutionSchema)) dto: ProposeResolutionDto,
  ): Promise<ResolutionReceipt> {
    const { endpoint, key, body, options } = await this.proposalRequest(id, idempotencyKey, dto);
    const view = await this.idempotency.readBoundReceipt<ResolutionView, ResolutionView>(
      endpoint,
      key,
      body,
      options,
    );
    return resolutionReceipt(key, 'propose', view);
  }

  private async proposalRequest(
    id: string,
    idempotencyKey: string | undefined,
    dto: ProposeResolutionDto,
  ): Promise<ReconciliationRequest<ResolutionView>> {
    const { actor, key, mayReplay } = await this.preauthorize(idempotencyKey, id);
    return {
      endpoint: 'POST /v1/payment-intents/:id/reconciliation/resolutions',
      key,
      body: targeted(id, boundTo(actor, dto)),
      options: reconciliationReceipt<ResolutionView>(actor, mayReplay, (stored) =>
        this.operator.resolutionEvidence(id, actor, dto, stored),
      ),
    };
  }

  @Post(':id/reconciliation/resolutions/:resolutionId/approve')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Approve a proposed resolution — the only step that moves money',
    description:
      'By a second resolver: never the proposer, never the payment’s creator (403). Applies ' +
      'the outcome through the reconciler’s own path, under the same locks. Refused with 409 ' +
      'while the reconciler holds the task or once the resolution is decided, and with 422 ' +
      'for a refund out of a wallet that is not active — the resolution then stays pending.',
  })
  async approve(
    @Param('id') id: string,
    @Param('resolutionId') resolutionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(operatorDecisionSchema)) dto: OperatorDecisionDto,
  ): Promise<ResolutionView> {
    const { endpoint, key, body, options } = await this.decisionRequest(
      'approve',
      id,
      resolutionId,
      idempotencyKey,
      dto,
    );
    return this.idempotency.run<ResolutionView, ResolutionView>(
      endpoint,
      key,
      body,
      200,
      (answer) => this.operator.approve(id, resolutionId, dto.reason, answer),
      options,
    );
  }

  @Post(':id/reconciliation/resolutions/:resolutionId/approve/receipt')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Check a lost four-eyes approval response without applying the outcome',
    description: 'Read only. The approver supplies the original Idempotency-Key and approval body.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Verified submissionId, operation, paymentIntentId, resolutionId and recordedAt only',
  })
  @ApiResponse({ status: 400, description: 'Invalid key or approval body' })
  @ApiResponse({ status: 401, description: 'Authentication required' })
  @ApiResponse({ status: 403, description: 'Current resolver access required' })
  @ApiResponse({
    status: 404,
    description: 'No completed, verifiable receipt in this organization',
  })
  @ApiResponse({ status: 409, description: 'The key belongs to a different request or actor' })
  approvalReceipt(
    @Param('id') id: string,
    @Param('resolutionId') resolutionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(operatorDecisionSchema)) dto: OperatorDecisionDto,
  ): Promise<ResolutionReceipt> {
    return this.readDecisionReceipt('approve', id, resolutionId, idempotencyKey, dto);
  }

  @Post(':id/reconciliation/resolutions/:resolutionId/reject')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Reject a proposed resolution',
    description: 'By a second resolver, as for approval. Moves nothing; a new proposal may follow.',
  })
  async reject(
    @Param('id') id: string,
    @Param('resolutionId') resolutionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(operatorDecisionSchema)) dto: OperatorDecisionDto,
  ): Promise<ResolutionView> {
    const { endpoint, key, body, options } = await this.decisionRequest(
      'reject',
      id,
      resolutionId,
      idempotencyKey,
      dto,
    );
    return this.idempotency.run<ResolutionView, ResolutionView>(
      endpoint,
      key,
      body,
      200,
      (answer) => this.operator.reject(id, resolutionId, dto.reason, answer),
      options,
    );
  }

  @Post(':id/reconciliation/resolutions/:resolutionId/reject/receipt')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Check a lost four-eyes rejection response without submitting a decision',
    description: 'Read only. Supply the original Idempotency-Key and identical rejection body.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Verified submissionId, operation, paymentIntentId, resolutionId and recordedAt only',
  })
  @ApiResponse({ status: 403, description: 'Current resolver access required' })
  @ApiResponse({
    status: 404,
    description: 'No completed, verifiable receipt in this organization',
  })
  @ApiResponse({ status: 409, description: 'The key belongs to a different request or actor' })
  rejectionReceipt(
    @Param('id') id: string,
    @Param('resolutionId') resolutionId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(operatorDecisionSchema)) dto: OperatorDecisionDto,
  ): Promise<ResolutionReceipt> {
    return this.readDecisionReceipt('reject', id, resolutionId, idempotencyKey, dto);
  }

  private async readDecisionReceipt(
    operation: keyof typeof decisionEndpoints,
    id: string,
    resolutionId: string,
    idempotencyKey: string | undefined,
    dto: OperatorDecisionDto,
  ): Promise<ResolutionReceipt> {
    const { endpoint, key, body, options } = await this.decisionRequest(
      operation,
      id,
      resolutionId,
      idempotencyKey,
      dto,
    );
    const view = await this.idempotency.readBoundReceipt<ResolutionView, ResolutionView>(
      endpoint,
      key,
      body,
      options,
    );
    return resolutionReceipt(key, operation, view);
  }

  private async decisionRequest(
    operation: keyof typeof decisionEndpoints,
    id: string,
    resolutionId: string,
    idempotencyKey: string | undefined,
    dto: OperatorDecisionDto,
  ): Promise<ReconciliationRequest<ResolutionView>> {
    const { actor, key, mayReplay } = await this.preauthorize(idempotencyKey, id, resolutionId);
    return {
      endpoint: decisionEndpoints[operation],
      key,
      body: targeted(`${id}/${resolutionId}`, boundTo(actor, dto)),
      options: reconciliationReceipt<ResolutionView>(actor, mayReplay, (stored) =>
        this.operator.resolutionEvidence(
          id,
          actor,
          { resolutionId, status: resolutionReceiptStatus[operation], reason: dto.reason },
          stored,
        ),
      ),
    };
  }
}

/**
 * The request a key is bound to: the body and who sent it. The same key from
 * another person is then a different request — `409 IDEMPOTENCY_KEY_REUSED`,
 * with no body — never a replay of someone else's answer.
 *
 * The store now binds every record to its actor itself (`requestActor`, review
 * of #287); this stays in the hash so that the records already stored still
 * match their own retries. It still names the platform user id, which the
 * store's actor no longer does. A token without `rasta_uid` never gets this
 * far (`authorize()` refuses it first), but a retry whose `rasta_uid` changed
 * between two tokens that both carry one is still `409 IDEMPOTENCY_KEY_REUSED`
 * (docs/23 D-054, residual risk).
 */
function boundTo(actor: OperatorActor, body: unknown): unknown {
  return { by: { userId: actor.userId, issuer: actor.issuer, subject: actor.subject }, body };
}
