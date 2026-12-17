import { createHmac } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { OrderReviewReceipt } from '@rasta/contracts';
import { getContext, getOrganizationId, RastaError, Roles, zodPipe } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import { assertPartsEnabled } from '../config/province-profile';
import { ENV } from '../tokens';
import {
  IdempotencyStore,
  requireIdempotencyKey,
  targeted,
  type RecordResponse,
} from '../shared/idempotency';
import { OrderSagaClient } from '../temporal/saga.client';
import { OrderService, type OrderCommand } from './order.service';
import { ReviewReceipt, type StoredReview } from './review-receipt';
import {
  cancelOrderSchema,
  confirmReceiptSchema,
  createOrderSchema,
  fulfillOrderSchema,
  listOrdersQuerySchema,
  raiseDisputeSchema,
  resolveDisputeSchema,
  submitReviewSchema,
  type CancelOrderDto,
  type ConfirmReceiptDto,
  type CreateOrderDto,
  type FulfillOrderDto,
  type ListOrdersQuery,
  type OrderView,
  type RaiseDisputeDto,
  type ResolveDisputeDto,
  type SubmitReviewDto,
} from './dto';

const COMMAND_RECEIPT =
  ' The commandProof field correlates the result with the caller, parties, order, action, submitted terms and idempotency key.';
const PLACEMENT_ENDPOINT = 'POST /v1/orders';
const REVIEW_ENDPOINT = 'POST /v1/orders/:id/reviews';

/**
 * The order HTTP surface (`docs/06` § Marketplace).
 *
 * ## Why the transition routes declare 200 explicitly
 *
 * Nest answers a POST with 201 by default, which would be wrong twice over
 * here: these commands change an existing order rather than creating anything,
 * and the status recorded for an idempotent replay is 200 — so the default
 * meant a retry answered with a different status than the original call. Only
 * `POST /orders` and `POST /orders/{id}/reviews` create a resource, and only
 * those two return 201.
 *
 * ## Two things every unsafe route here does
 *
 * **It requires an `Idempotency-Key`.** The gateway marks the whole `orders`
 * prefix `requiresIdempotencyKey`, and the service requires it again
 * ({@link requireIdempotencyKey}) rather
 * than trusting that: a request that reaches this port directly — another
 * service, a port-forward, a future ingress — must not be able to place two
 * orders by retrying.
 *
 * **It writes the state change before it signals the saga.** The database is
 * the source of truth; the signal is a nudge. Reversing that order would let a
 * workflow act on something that never committed.
 *
 * ## Roles
 *
 * `@Roles` is the coarse first filter. Which *organization* may do a thing is
 * decided in `access.ts` against the record, because the gateway and the guard
 * never see it — and in a marketplace every order has two organizations, each
 * of which may do exactly one half of what can be done (S-03).
 */
@ApiTags('orders')
@Controller({ path: 'orders', version: '1' })
export class OrderController {
  constructor(
    private readonly orders: OrderService,
    private readonly saga: OrderSagaClient,
    private readonly idempotency: IdempotencyStore,
    @Inject(ENV) private readonly env: Pick<MarketplaceEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER')
  @ApiOperation({
    summary: 'Place an order',
    description:
      'Prices the order from the current server-side offers — a price in the body is ' +
      'refused, not ignored. Each line names the `offerVersion` the buyer read (required); ' +
      'an offer repriced since is refused with 409 `OPTIMISTIC_LOCK_FAILED`, ' +
      '`details[].code` `OFFER_VERSION_CHANGED`, and nothing is placed: read the offer ' +
      'again. Requires an `Idempotency-Key`; the same key with the same body returns the ' +
      'original order without placing a second one, and the same key with another body ' +
      '(another `offerVersion` included) is 409 `IDEMPOTENCY_KEY_REUSED`. A line total or an ' +
      'order total past the largest storable amount (2^63 - 1 minor units) is refused with ' +
      '422 `BUSINESS_RULE_VIOLATION`, `details[].code` `ORDER_AMOUNT_EXCEEDS_LIMIT`, and ' +
      'nothing is placed. Every product in a new order must be a good (422 ORDER_REQUIRES_GOODS). ' +
      'New orders require current goods supply approval and no open ' +
      'suspension (422 SUPPLIER_NOT_ELIGIBLE). An unresolved check returns 503 or 504 ' +
      'before reservation. A committed replay retains its original result. Both responses ' +
      'include `placementProof`, the lowercase hex HMAC-SHA256 keyed by `Idempotency-Key` ' +
      'over UTF-8 JSON.stringify(["POST /v1/orders", buyerOrganizationId, id]). The HTTP ' +
      'response also includes a bearer-bound receiptProof for the verified placement.',
  })
  async place(
    @Body(zodPipe(createOrderSchema)) dto: CreateOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<OrderView & { placementProof: string }> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);

    const order = await this.idempotency.run<OrderView>(
      PLACEMENT_ENDPOINT,
      key,
      dto,
      201,
      (record) => this.orders.place(dto, key, record),
      (stored) => this.orders.replayPlacement(key, stored),
    );

    // After the order is committed. A saga started before the commit could
    // observe an order that then rolls back.
    await this.saga.start(order.id);
    // Derive only on the wire, including for verified replays of older snapshots.
    const placementProof = createHmac('sha256', key)
      .update(JSON.stringify([PLACEMENT_ENDPOINT, order.buyerOrganizationId, order.id]))
      .digest('hex');
    return { ...order, placementProof };
  }

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER')
  @ApiOperation({
    summary: 'List orders',
    description:
      'Scoped to the caller organization. `role=SUPPLIER` lists orders where the caller ' +
      'is the seller; the default lists orders it placed.',
  })
  async list(@Query(zodPipe(listOrdersQuerySchema)) query: ListOrdersQuery) {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.orders.list(query);
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER')
  @ApiOperation({
    summary: 'Read one order',
    description:
      'Either party may read it. An organization that is neither gets 404 rather than ' +
      '403, because refusing by name would confirm the order exists.',
  })
  async get(@Param('id') id: string) {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.orders.get(id);
  }

  @Post(':id/confirm')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Accept an order',
    description: 'The supplier accepts. Only the supplying organization may.' + COMMAND_RECEIPT,
  })
  async confirm(@Param('id') id: string, @Headers('idempotency-key') idempotencyKey?: string) {
    return this.command('POST /v1/orders/:id/confirm', id, idempotencyKey, undefined, {
      command: 'confirm',
      terms: () => [],
      work: (record) => this.orders.confirm(id, record),
      signal: ['orderConfirmed'],
    });
  }

  @Post(':id/fulfill')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Record fulfilment',
    description:
      'The supplier records delivery. The order then waits for the buyer — nothing here ' +
      'releases money, and no timer will.' +
      COMMAND_RECEIPT,
  })
  async fulfill(
    @Param('id') id: string,
    @Body(zodPipe(fulfillOrderSchema)) dto: FulfillOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.command('POST /v1/orders/:id/fulfill', id, idempotencyKey, dto, {
      command: 'fulfill',
      terms: () => [dto.trackingReference ?? null, dto.note ?? null],
      work: (record) => this.orders.fulfill(id, dto, record),
      signal: ['orderFulfilled'],
    });
  }

  @Post(':id/confirm-receipt')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER')
  @ApiOperation({
    summary: 'Confirm receipt',
    description:
      'The only command that permits settlement. Only the **buying** organization may ' +
      'issue it — not the supplier, who would be confirming their own delivery, and not ' +
      'a platform operator, who was not there.' +
      COMMAND_RECEIPT,
  })
  async confirmReceipt(
    @Param('id') id: string,
    @Body(zodPipe(confirmReceiptSchema)) dto: ConfirmReceiptDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.command('POST /v1/orders/:id/confirm-receipt', id, idempotencyKey, dto, {
      command: 'confirmReceipt',
      terms: () => [dto.note ?? null],
      work: (record) => this.orders.confirmReceipt(id, dto, record),
      signal: ['receiptConfirmed'],
    });
  }

  @Post(':id/disputes')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER')
  @ApiOperation({
    summary: 'Raise a dispute',
    description:
      'Stops settlement completely, on both this service and economic-service. Requires ' +
      'a reason of at least a sentence: whoever resolves it needs to know what it is about. ' +
      'Returns the order with disputeProof binding this filing to its openDisputeId.',
  })
  async dispute(
    @Param('id') id: string,
    @Body(zodPipe(raiseDisputeSchema)) dto: RaiseDisputeDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.command('POST /v1/orders/:id/disputes', id, idempotencyKey, dto, {
      command: 'raiseDispute',
      terms: (order) => [order.openDisputeId, dto.reason],
      work: (record) => this.orders.raiseDispute(id, dto, record),
      signal: ['orderDisputed', dto.reason],
    });
  }

  @Post(':id/disputes/resolve')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Resolve a dispute',
    description:
      "A platform operator decides the dispute named by `disputeId` (the order's " +
      '`openDisputeId`). `SETTLE` lifts it and resumes the order where the dispute found it ' +
      '(D-083): a dispute raised after the buyer confirmed receipt returns to ' +
      '`RECEIPT_CONFIRMED` and settles; one raised before returns to `FUNDS_HELD`, `CONFIRMED` ' +
      'or `AWAITING_RECEIPT_CONFIRMATION`, and settlement still waits for delivery and the ' +
      "buyer's confirmation. `REFUND` cancels it and compensates. Neither moves money here. " +
      'A decision about a dispute the order no longer holds is refused 409 `CONFLICT`, ' +
      '`details[].code` `DISPUTE_DECISION_STALE`; `SETTLE` where the origin is not recorded, ' +
      'or a receipt to return to is missing, is refused 422 `BUSINESS_RULE_VIOLATION` ' +
      '(`DISPUTE_ORIGIN_UNKNOWN`, `DISPUTE_RECEIPT_EVIDENCE_MISSING`). ' +
      'Returns the order with disputeProof binding this decision to the resolved dispute.',
  })
  async resolveDispute(
    @Param('id') id: string,
    @Body(zodPipe(resolveDisputeSchema)) dto: ResolveDisputeDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.command('POST /v1/orders/:id/disputes/resolve', id, idempotencyKey, dto, {
      command: 'resolveDispute',
      terms: () => [dto.disputeId, dto.outcome, dto.resolution, dto.responsibility],
      work: (record) => this.orders.resolveDispute(id, dto, record),
      signal: ['disputeResolved', dto.outcome],
    });
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER')
  @ApiOperation({
    summary: 'Cancel an order',
    description:
      "Moves the order to CANCELLING. The refund is the saga's compensation step, so " +
      'the order is not CANCELLED until the money has actually come back.' +
      COMMAND_RECEIPT,
  })
  async cancel(
    @Param('id') id: string,
    @Body(zodPipe(cancelOrderSchema)) dto: CancelOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.command('POST /v1/orders/:id/cancel', id, idempotencyKey, dto, {
      command: 'cancel',
      terms: () => [dto.reason],
      work: (record) => this.orders.cancel(id, dto, record),
      signal: ['orderCancelled', dto.reason],
    });
  }

  @Post(':id/reviews')
  @HttpCode(HttpStatus.CREATED)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER')
  @ApiOperation({
    summary: 'Review a completed order',
    description:
      'Only after the order is COMPLETED, and only once. A rating on an order that was ' +
      'never delivered would be a rating of nothing. The receiptProof binds this submission ' +
      'and the committed review to the authenticated buyer and is renewed on replay.',
  })
  async review(
    @Param('id') id: string,
    @Body(zodPipe(submitReviewSchema)) dto: SubmitReviewDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers() headers?: { authorization?: string },
  ): Promise<OrderReviewReceipt> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);
    const token = headers?.authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    if (!token) throw RastaError.unauthenticated();
    const receipt = new ReviewReceipt(getOrganizationId(), id, key, dto);
    const buyer = await this.orders.assertReplayVisible(id, 'review');
    const stored = await this.idempotency.run<StoredReview>(
      REVIEW_ENDPOINT,
      key,
      targeted(id, dto),
      HttpStatus.CREATED,
      async (record) => {
        const review = await this.orders.submitReview(id, dto, (tx, result) =>
          record(tx, receipt.bind(result)),
        );
        return receipt.bind(review);
      },
      async (completion) => {
        const review = await this.orders.replayReview(id, dto, completion, buyer);
        if (
          !completion ||
          typeof completion !== 'object' ||
          !('binding' in completion) ||
          typeof completion.binding !== 'string'
        ) {
          throw RastaError.internal('Invalid order review completion');
        }
        // Keep the original fields for the strict completion check before signing.
        return { ...completion, ...review, binding: completion.binding };
      },
    );
    return receipt.confirm(stored, token);
  }

  /**
   * One command on one existing order: run it at most once, then tell the saga.
   *
   * Written once so that the two properties below cannot be forgotten by the
   * next route. Both exist because of one defect: the key was stored under the
   * route template and hashed over the body alone, and the saga was signalled
   * unconditionally for the URL's id. A buyer who confirmed receipt on its own
   * order X with key K could send the same K and body to
   * `/orders/Y/confirm-receipt`, get X's stored response — so no party check
   * and no transition check ever ran against Y — and still deliver
   * `receiptConfirmed` to Y's saga, any tenant's. With `cancel` the saga's
   * compensation then refunded Y's money while Y's order row never moved.
   *
   * **The order id is part of the request identity** ({@link targeted}). Only after
   * the caller passes the party check can reusing a key on a different order
   * return `409 IDEMPOTENCY_KEY_REUSED`. Recheck on replay and under the write lock.
   *
   * **The saga is signalled only when the command ran in this request.** A
   * replay ran nothing, so it has nothing to tell the saga: the original
   * request already signalled, and signalling again would hand the workflow a
   * command no check approved — a replayed dispute, arriving after the dispute
   * was resolved, would halt a settlement the operator had released. A signal
   * lost in the original request is the workflow's to recover, by re-reading
   * the order on its timer (ADR-039), not a client retry's. The workflow does
   * not do that re-read yet; it is tracked with the saga's other failure
   * windows.
   *
   * **A replay is re-authorized** (#253): before the stored response is
   * returned, the caller must still see the order and still be the party
   * `step.command` requires, by the rules as they are now — otherwise the
   * live command's 404 or 403, never the stored body.
   */
  private async command(
    endpoint: string,
    id: string,
    idempotencyKey: string | undefined,
    body: unknown,
    step: {
      work: (record: RecordResponse<OrderView>) => Promise<OrderView>;
      signal: [name: string, ...args: unknown[]];
      command: Exclude<OrderCommand, 'place' | 'review'>;
      terms: (order: OrderView) => readonly (string | null)[];
    },
  ): Promise<OrderView & { disputeProof?: string; commandProof?: string }> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);
    const buyer = await this.orders.assertReplayVisible(id, step.command);
    const { result, executed } = await this.idempotency.execute(
      endpoint,
      key,
      targeted(id, body),
      200,
      step.work,
      (stored, resultId) =>
        this.orders.replayCommand(id, step.command, body, stored, buyer, resultId),
    );
    if (executed) await this.saga.signal(id, ...step.signal);

    // Correlate only committed or revalidated responses. Never persist the proof
    // or echo the key, actor or submitted text in an additional receipt field.
    const actor = getContext();
    const proof = createHmac('sha256', key)
      .update(
        JSON.stringify([
          endpoint,
          getOrganizationId(),
          actor.authType,
          actor.userId ?? null,
          actor.callerService ?? null,
          id,
          result.buyerOrganizationId,
          result.supplierOrganizationId,
          result.status,
          ...step.terms(result),
        ]),
      )
      .digest('hex');
    return step.command === 'raiseDispute' || step.command === 'resolveDispute'
      ? { ...result, disputeProof: proof }
      : { ...result, commandProof: proof };
  }
}
