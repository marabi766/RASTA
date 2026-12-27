import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  amountMinorSchema,
  currencySchema,
  isWithin,
  legacyParse,
  MAX_AMOUNT_MINOR,
  orderReviewReceiptMessage,
  orderReviewReceiptProof,
  orderReviewReceiptSchema,
  plainText,
} from '@rasta/contracts';

import { firstIssuePerField } from '@/lib/form-issues';
import { normalizePersianText, toLatinDigits, toPersianDigits } from '@/lib/format';
import {
  DISPUTE_OUTCOMES,
  IRREVERSIBLE_COMMANDS,
  ORDER_COMMANDS,
  ORDER_FIELD_LIMITS as LIMITS,
  RESPONSIBILITIES,
  isOrderCommand,
  type OrderCommand,
  type OrderCommandField,
  type OrderCommandFormValues,
  type OrderListRole,
} from '@/lib/order-fields';
import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';

import { callGateway, GatewayOutcomeUnknownError, GatewayRequestError } from './gateway';
import { tokenPerson } from './realm-roles';
import { OVERSIGHT_ROLE, rolesGuardAdmits, SUPER_ROLE } from './roles-guard';
import { sessionAuthority, tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import { renderableDate, utcInstant } from './instant';
import type { WebSession } from './session';
import type { ReadResult } from './assets';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';
import { formMessage } from '@/lib/form-issues';

export type { ReadResult };

/**
 * Reading orders and issuing the seven order commands, through the gateway.
 *
 * Reads follow `assets.ts`; writes follow `usage.ts` and `drivers.ts`. The
 * `orders` prefix is `requiresIdempotencyKey` at the gateway and
 * marketplace-service requires the key again itself, so every command carries
 * the form's submission id as `Idempotency-Key` — and here, unlike identity,
 * the service really does replay: the same key with the same body returns the
 * original result instead of acting twice.
 *
 * ## Money
 *
 * Amounts travel as strings (ADR-022). Reconcile the snapshot with bigint
 * before showing any action. `formatMoney` takes the string as it arrived.
 */

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// Match marketplace's createOrderSchema and canonical OrderView amounts.
const MAX_ORDER_LINES = 50;
// Abort before the order refinement can pass malformed strings to BigInt.
const minorUnits = z
  .string()
  .max(MAX_AMOUNT_MINOR.toString().length, { abort: true })
  .regex(/^[1-9]\d*$/, { abort: true })
  .pipe(amountMinorSchema);

const orderLineSchema = z.object({
  /**
   * The order line a return request names (RUN-005). A service that does not
   * send it leaves the line out of every return form rather than guessed.
   */
  id: z.string().min(1).nullable().prefault(null),
  offerId: z.string(),
  productId: z.string(),
  productName: z.string(),
  quantity: z.number().int().positive().max(PLACE_ORDER_LIMITS.quantity.max),
  unitPriceMinor: minorUnits,
  lineTotalMinor: minorUnits,
  currency: currencySchema,
});

const orderFields = z.object({
  id: z.string(),
  status: z.string(),
  buyerOrganizationId: z.string(),
  supplierOrganizationId: z.string(),
  totalAmountMinor: minorUnits,
  currency: currencySchema,
  lines: z.array(orderLineSchema).min(1).max(MAX_ORDER_LINES),
  confirmedAt: z.string().nullable().prefault(null),
  fulfilledAt: z.string().nullable().prefault(null),
  receiptConfirmedAt: z.string().nullable().prefault(null),
  completedAt: z.string().nullable().prefault(null),
  cancelledAt: z.string().nullable().prefault(null),
  cancellationReason: z.string().nullable().prefault(null),
  failureReason: z.string().nullable().prefault(null),
  createdAt: renderableDate,
  /**
   * The dispute the order holds now (D-083) — what an operator's decision
   * form names. Null when there is none, or from a service that does not send
   * it, and then the decision form refuses before sending.
   */
  openDisputeId: z.string().nullable().prefault(null),
  /**
   * The commands *this viewer* may issue now, computed by marketplace-service
   * (`order-actions.ts`). Anything the portal does not recognise is dropped
   * rather than rendered as a button it cannot build a form for — and a
   * service that stops sending the field leaves the order with no actions,
   * which offers nothing rather than guessing.
   */
  availableActions: z
    .array(z.string())
    .prefault([])
    .transform((actions) => actions.filter(isOrderCommand)),
});

const orderSchema = orderFields.refine(({ lines, currency, totalAmountMinor }) => {
  let total = 0n;
  for (const line of lines) {
    if (line.currency !== currency) return false;
    const subtotal = BigInt(line.unitPriceMinor) * BigInt(line.quantity);
    if (subtotal !== BigInt(line.lineTotalMinor)) return false;
    total += subtotal;
  }
  return total === BigInt(totalAmountMinor);
});

/**
 * `placedBy`, `economicTransactionId`, `economicSettlementId`, reminder counts
 * and `supplierQualification` are not declared, so Zod drops them: the screens
 * do not render them, and a React tree is serialized into the page.
 */
export type Order = z.infer<typeof orderSchema>;

const orderDetailSchema = orderSchema
  .safeExtend({
    trackingReference: plainText().min(1).max(LIMITS.trackingReference.max).optional(),
  })
  .refine((order) => !order.trackingReference || utcInstant.safeParse(order.fulfilledAt).success);
export type OrderDetail = z.infer<typeof orderDetailSchema>;

// These references are needed only to verify a return. Keep them out of Order.
const returnOrderSchema = orderSchema.safeExtend({
  economicTransactionId: z.string().nullish(),
  economicSettlementId: z.string().nullish(),
});
export type ReturnOrder = z.infer<typeof returnOrderSchema>;

function isOrderParty(order: Order, organizationId: string): boolean {
  return (
    order.buyerOrganizationId === organizationId || order.supplierOrganizationId === organizationId
  );
}

export function fetchReturnOrder(
  session: WebSession,
  orderId: string,
): Promise<ReadResult<ReturnOrder>> {
  return read(
    session,
    `/v1/orders/${encodeURIComponent(orderId)}`,
    returnOrderSchema,
    (order, organizationId) => order.id === orderId && isOrderParty(order, organizationId),
  );
}
export type OrderLine = z.infer<typeof orderLineSchema>;

const orderPageSchema = z.object({
  items: z.array(orderSchema),
  nextCursor: z.string().nullable().prefault(null),
});

export type OrderPage = z.infer<typeof orderPageSchema>;

export const ORDERS_PER_PAGE = 20;

export interface OrderListQuery {
  /** Which side of the order the caller is asking about — the service's own term. */
  readonly role: OrderListRole;
  readonly status?: string;
  readonly cursor?: string;
}

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  visible: (data: z.infer<S>, organizationId: string, roles: readonly string[]) => boolean,
): Promise<ReadResult<z.infer<S>>> {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId || authority.roles.includes(OVERSIGHT_ROLE)) {
    return { kind: 'FORBIDDEN' };
  }
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });

    const parsed = schema.safeParse(response.data);
    if (!parsed.success || !visible(parsed.data, authority.organizationId, authority.roles)) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayOutcomeUnknownError && error.reason === 'UNREADABLE_BODY') {
      return { kind: 'MALFORMED', correlationId: error.correlationId };
    }
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      // Preserve marketplace's 404 for orders outside the caller's visibility.
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export function fetchOrders(
  session: WebSession,
  query: OrderListQuery,
): Promise<ReadResult<OrderPage>> {
  const { role } = query;
  const search = new URLSearchParams({ role, limit: String(ORDERS_PER_PAGE) });
  if (query.status) search.set('status', query.status);
  if (query.cursor) search.set('cursor', query.cursor);
  // A single out-of-scope row also invalidates the gateway's cursor.
  return read(
    session,
    `/v1/orders?${search.toString()}`,
    orderPageSchema,
    ({ items }, organizationId) =>
      items.every(
        (order) =>
          (role === 'BUYER' && order.buyerOrganizationId === organizationId) ||
          (role === 'SUPPLIER' && order.supplierOrganizationId === organizationId),
      ),
  );
}

// Mirrors marketplace's assertOrderVisible for detail only. The service
// separately checks the buyer's subtree when a reviewer decides a dispute.
const PLATFORM_ROLES = [SUPER_ROLE, 'UNION_ADMIN'] as const;
const SUPPLIER_COMMAND_ROLES = [...PLATFORM_ROLES, 'ORGANIZATION_ADMIN', 'SUPPLIER'] as const;
const BUYER_COMMAND_ROLES = [...PLATFORM_ROLES, 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER'] as const;

export function fetchOrder(session: WebSession, orderId: string): Promise<ReadResult<OrderDetail>> {
  return read(
    session,
    `/v1/orders/${encodeURIComponent(orderId)}`,
    orderDetailSchema,
    (order, organizationId, roles) =>
      order.id === orderId &&
      (isOrderParty(order, organizationId) || PLATFORM_ROLES.some((role) => roles.includes(role))),
  );
}

// ---------------------------------------------------------------------------
// Issuing a command
// ---------------------------------------------------------------------------

export function orderCommandFormValues(form: FormData): OrderCommandFormValues {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? normalizePersianText(value) : '';
  };

  return {
    command: text('command'),
    reason: text('reason'),
    note: text('note'),
    trackingReference: text('trackingReference'),
    outcome: text('outcome'),
    resolution: text('resolution'),
    responsibility: text('responsibility'),
    rating: toLatinDigits(text('rating')),
    comment: text('comment'),
    disputeId: text('disputeId'),
    acknowledge: text('acknowledge'),
  };
}

const DISPUTE_ID = /^DSP_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * What an operator reads when the decision form names no dispute the page
 * knew of. Plain words: nothing was sent, and the page must be reloaded.
 */
export const DISPUTE_FORM_STALE = formMessage(
  'این فرم به اختلاف مشخصی وصل نیست، پس چیزی ارسال نشد. صفحه را تازه کنید و دوباره تصمیم بگیرید.',
);

/**
 * What the buyer reads when a receipt confirmation arrives with a note. Plain
 * words: the note is not kept, nothing was confirmed, and what to do next.
 */
export const RECEIPT_NOTE_REFUSAL = formMessage(
  'یادداشت هنگام تأیید دریافت ذخیره نمی‌شود، پس چیزی ارسال نشد. صفحه را تازه کنید و بدون یادداشت تأیید کنید.',
);

/** An optional free-text field: blank means "not given", so it is left out. */
const optionalText = (max: number, message: string) =>
  z
    .string()
    .trim()
    .max(max, message)
    .transform((value) => (value.length === 0 ? undefined : value));

/**
 * A limit as it appears inside a message a person reads: Persian digits, at
 * the last moment. The limit itself stays a number, and is what the schema
 * enforces (docs/16 § 16.3).
 */
const digits = (limit: number): string => toPersianDigits(String(limit));

const COMMAND_SCHEMAS = {
  // `confirm` takes no body. `{}` is sent so the request is a well-formed JSON
  // post like every other, and the service ignores it.
  CONFIRM: z.object({}),

  FULFILL: z.object({
    trackingReference: optionalText(
      LIMITS.trackingReference.max,
      formMessage(`کد رهگیری نباید بیش از ${digits(LIMITS.trackingReference.max)} نویسه باشد`),
    ),
    note: optionalText(
      LIMITS.note.max,
      formMessage(`یادداشت نباید بیش از ${digits(LIMITS.note.max)} نویسه باشد`),
    ),
  }),

  // Q-110 (docs/06 § order commands, temporary decision): marketplace-service
  // refuses a non-empty receipt note, because confirming receipt records who
  // and when and has no place to keep a note. The form therefore has no note
  // field; a post that still carries one (a stale page, a crafted request) is
  // refused HERE, in Persian, before anything is sent — never dropped silently
  // and never settled with the text lost. Blank (after normalising) is no note.
  // The sentence names no ticket number.
  CONFIRM_RECEIPT: z.object({
    note: z
      .string()
      .trim()
      .max(0, RECEIPT_NOTE_REFUSAL)
      .transform(() => undefined),
  }),

  RAISE_DISPUTE: z.object({
    reason: z
      .string()
      .trim()
      .min(
        LIMITS.disputeReason.min,
        formMessage(
          `دلیل اختلاف را دست‌کم در ${digits(LIMITS.disputeReason.min)} نویسه بنویسید — کسی که رسیدگی می‌کند باید بداند موضوع چیست`,
        ),
      )
      .max(
        LIMITS.disputeReason.max,
        formMessage(`دلیل نباید بیش از ${digits(LIMITS.disputeReason.max)} نویسه باشد`),
      ),
  }),

  RESOLVE_DISPUTE: z
    .object({
      // The dispute the page showed (`openDisputeId`), never looked up at submit
      // time: a decision drawn for one dispute must not decide another raised
      // since. Missing — a page drawn from a service that did not send it — is
      // refused here rather than posted unnamed.
      disputeId: z.string().regex(DISPUTE_ID, DISPUTE_FORM_STALE),
      outcome: z.enum(DISPUTE_OUTCOMES, { error: formMessage('نتیجه را انتخاب کنید') }),
      resolution: z
        .string()
        .trim()
        .min(
          LIMITS.resolution.min,
          formMessage(`شرح تصمیم را دست‌کم در ${digits(LIMITS.resolution.min)} نویسه بنویسید`),
        )
        .max(
          LIMITS.resolution.max,
          formMessage(`شرح نباید بیش از ${digits(LIMITS.resolution.max)} نویسه باشد`),
        ),
      // Required, never defaulted: ADR-052 rule 14 forbids reading
      // responsibility out of the outcome or out of free text.
      responsibility: z.enum(RESPONSIBILITIES, {
        error: formMessage('مسئول را صریحاً مشخص کنید'),
      }),
    })
    // A REFUND resolution is also the refund's reason, which is shorter
    // (`REFUND_RESOLUTION_BOUNDS`, FU-134): said here, before the post.
    .superRefine((values, context) => {
      if (values.outcome !== 'REFUND' || isWithin(values.resolution, LIMITS.refundResolution)) {
        return;
      }
      context.addIssue({
        code: 'custom',
        path: ['resolution'],
        message: formMessage(
          `شرح تصمیم بازگشت وجه نباید بیش از ${digits(LIMITS.refundResolution.max)} نویسه باشد`,
        ),
      });
    }),

  CANCEL: z.object({
    reason: z
      .string()
      .trim()
      .min(LIMITS.cancelReason.min, formMessage('دلیل لغو را بنویسید'))
      .max(
        LIMITS.cancelReason.max,
        formMessage(`دلیل نباید بیش از ${digits(LIMITS.cancelReason.max)} نویسه باشد`),
      ),
  }),

  REVIEW: z.object({
    rating: z
      .string()
      .regex(/^[1-5]$/, formMessage('امتیازی از ۱ تا ۵ انتخاب کنید'))
      .transform((value) => Number(value)),
    comment: optionalText(
      LIMITS.reviewComment.max,
      formMessage(`نظر نباید بیش از ${digits(LIMITS.reviewComment.max)} نویسه باشد`),
    ),
  }),
} satisfies Record<OrderCommand, z.ZodTypeAny>;

/** The path under `/v1/orders/:id` each command posts to. */
const COMMAND_PATHS: Readonly<Record<OrderCommand, string>> = {
  CONFIRM: 'confirm',
  FULFILL: 'fulfill',
  CONFIRM_RECEIPT: 'confirm-receipt',
  RAISE_DISPUTE: 'disputes',
  RESOLVE_DISPUTE: 'disputes/resolve',
  CANCEL: 'cancel',
  REVIEW: 'reviews',
};

export interface OrderCommandRequest {
  readonly command: OrderCommand;
  readonly body: Record<string, unknown>;
}

export type ParsedOrderCommand =
  | { readonly ok: true; readonly request: OrderCommandRequest }
  | {
      readonly ok: false;
      /** `null` when the command itself was not one the portal knows. */
      readonly command: OrderCommand | null;
      readonly fieldErrors: Partial<Record<OrderCommandField, string>>;
    };

/**
 * One form's values, into exactly the body that command's DTO accepts.
 *
 * Every marketplace input schema is `.strict()`, so a field posted for another
 * command would be refused as unknown — each command therefore gets only its
 * own fields, and an optional field left blank is omitted rather than sent as
 * `""`.
 */
export function parseOrderCommand(values: OrderCommandFormValues): ParsedOrderCommand {
  if (!isOrderCommand(values.command)) {
    return { ok: false, command: null, fieldErrors: {} };
  }

  const command = values.command;
  const parsed = legacyParse(COMMAND_SCHEMAS[command], values);

  // Checked here, on the server, not only by the checkbox's `required`: a
  // browser attribute is a convenience a crafted post does not have to honour,
  // and `CONFIRM_RECEIPT` is the one command that releases money to the
  // supplier (ADR-038). The service does not ask for this, so it is not part
  // of the body — it is the portal making sure a person meant it.
  const acknowledged = !IRREVERSIBLE_COMMANDS.has(command) || values.acknowledge === 'yes';

  if (parsed.success && acknowledged) {
    // Strip the `undefined`s the optional fields produced, so a blank note is
    // absent from the JSON rather than present as `null`.
    const body = Object.fromEntries(
      Object.entries(parsed.data as Record<string, unknown>).filter(([, v]) => v !== undefined),
    );
    return { ok: true, request: { command, body } };
  }

  const fieldErrors: Partial<Record<OrderCommandField, string>> = parsed.success
    ? {}
    : firstIssuePerField(
        parsed.refusal,
        (field): field is OrderCommandField => field !== 'command',
      );
  if (!acknowledged) {
    fieldErrors.acknowledge = 'برای ادامه تأیید کنید که این اقدام بازگشت‌پذیر نیست';
  }
  return { ok: false, command, fieldErrors };
}

const ORDER_STATE_REFUSAL =
  'وضعیت سفارش اجازه‌ی این اقدام را نمی‌دهد؛ ممکن است طرف مقابل همین حالا اقدام کرده باشد. صفحه را تازه کنید.';

export const ORDER_COMMAND_FIELD_MAPPING: FieldMapping<OrderCommandField> = {
  paths: {
    reason: 'reason',
    note: 'note',
    trackingReference: 'trackingReference',
    outcome: 'outcome',
    resolution: 'resolution',
    responsibility: 'responsibility',
    rating: 'rating',
    comment: 'comment',
    disputeId: 'disputeId',
  },
  messages: {
    // D-083: the operator's decision names the dispute the page showed.
    'This decision is about a dispute the order no longer holds; reload the order':
      'این تصمیم دربارهٔ اختلافی است که دیگر روی سفارش باز نیست؛ چیزی تغییر نکرد. صفحه را تازه کنید.',
    'Where this dispute found the order is not recorded; it can be refunded, not settled':
      'مرحله‌ای که اختلاف در آن ثبت شد معلوم نیست؛ این اختلاف را فقط با بازگشت وجه می‌توان بست.',
    'The order holds no confirmed receipt to return to; it can be refunded, not settled':
      'تأیید دریافتی برای این سفارش ثبت نشده است؛ این اختلاف را فقط با بازگشت وجه می‌توان بست.',
    // Q-110: the service's refusal of a receipt note, if a post ever got past
    // the portal's own check above. The ticket number is the service's, not
    // the reader's.
    'A receipt confirmation note is not stored yet (open question Q-110); leave it out':
      RECEIPT_NOTE_REFUSAL,
    'Only a completed order may be reviewed': 'فقط برای سفارش تکمیل‌شده می‌توان نظر ثبت کرد.',
  },
  // An order's state moves under both parties' hands; the service says which
  // transition it refused ("Order ORD_… cannot move from …", "… is already …")
  // with ids and statuses in the sentence, which are not for the reader.
  patterns: [
    [
      /^Order \S+ (?:cannot move from \S+ to \S+|is already \S+ and cannot change further)$/,
      ORDER_STATE_REFUSAL,
    ],
  ],
  byCode: {
    BUSINESS_RULE_VIOLATION: ORDER_STATE_REFUSAL,
    INVALID_STATE_TRANSITION: ORDER_STATE_REFUSAL,
    VALIDATION_FAILED: 'اطلاعات فرم پذیرفته نشد؛ فیلدها را بررسی کنید.',
  },
};

function reviewConfirmation(
  session: WebSession,
  orderId: string,
  submissionId: string,
  body: OrderCommandRequest['body'],
): z.ZodType<{ id: string }> {
  const authority = sessionAuthority(session);
  return orderReviewReceiptSchema
    .refine((review) => {
      if (!authority?.organizationId || authority.roles.includes(OVERSIGHT_ROLE)) return false;
      const buyer = authority.organizationId;
      const message = orderReviewReceiptMessage(
        session.subject,
        buyer,
        orderId,
        submissionId,
        body,
        review,
      );
      if (!message) return false;
      const expected = orderReviewReceiptProof(createHmac, session.accessToken, message);
      const actual = Buffer.from(review.receiptProof);
      return actual.length === expected.length && timingSafeEqual(actual, Buffer.from(expected));
    })
    .transform(({ id }) => ({ id }));
}

// A replay returns the original snapshot. Read-side defaults (especially a
// missing openDisputeId) cannot stand in for evidence of a successful write.
const commandOrderSchema = orderSchema.safeExtend({
  id: z.string().regex(/^\S+$/),
  buyerOrganizationId: z.string().regex(/^\S+$/),
  supplierOrganizationId: z.string().regex(/^\S+$/),
  confirmedAt: utcInstant.nullable(),
  fulfilledAt: utcInstant.nullable(),
  receiptConfirmedAt: utcInstant.nullable(),
  openDisputeId: z.string().regex(DISPUTE_ID).nullable(),
  commandProof: z.string().optional(),
  disputeProof: z.string().optional(),
  cancellationReason: z.string().regex(/\S/).nullable(),
  completedAt: z.null(),
  cancelledAt: z.null(),
  failureReason: z.null(),
});

/** SETTLE resumes the recorded stage, without creating a receipt (D-083). */
function matchesOrderStage(order: Order): boolean {
  const confirmed = order.confirmedAt !== null;
  const fulfilled = order.fulfilledAt !== null;
  const received = order.receiptConfirmedAt !== null;
  switch (order.status) {
    case 'FUNDS_HELD':
      return !confirmed && !fulfilled && !received;
    case 'CONFIRMED':
      return confirmed && !fulfilled && !received;
    case 'AWAITING_RECEIPT_CONFIRMATION':
      return confirmed && fulfilled && !received;
    case 'RECEIPT_CONFIRMED':
      return confirmed && fulfilled && received;
    default:
      return false;
  }
}

function commandResponse(
  session: WebSession,
  orderId: string,
  { command, body }: OrderCommandRequest,
  submissionId: string,
): z.ZodType<{ id: string }> {
  const authority = sessionAuthority(session);
  if (command === 'REVIEW') return reviewConfirmation(session, orderId, submissionId, body);
  return commandOrderSchema
    .refine((order): boolean => {
      if (!authority?.organizationId || authority.roles.includes(OVERSIGHT_ROLE)) return false;
      if (order.id !== orderId || order.buyerOrganizationId === order.supplierOrganizationId)
        return false;
      if ((order.openDisputeId !== null) !== (command === 'RAISE_DISPUTE')) return false;
      if ((order.cancellationReason !== null) !== (order.status === 'CANCELLING')) return false;

      // A stage alone cannot identify the actor or the submission that produced it.
      const dispute = command === 'RAISE_DISPUTE' || command === 'RESOLVE_DISPUTE';
      if (order.disputeProof !== undefined && order.commandProof !== undefined) return false;
      const proof = dispute ? order.disputeProof : order.commandProof;
      const actorId = tokenPerson(session.accessToken)?.actorId;
      if (!actorId || !proof || !/^[0-9a-f]{64}$/.test(proof)) return false;
      const terms = {
        CONFIRM: [],
        FULFILL: [body.trackingReference ?? null, body.note ?? null],
        CONFIRM_RECEIPT: [body.note ?? null],
        CANCEL: [body.reason],
        RAISE_DISPUTE: [order.openDisputeId, body.reason],
        RESOLVE_DISPUTE: [body.disputeId, body.outcome, body.resolution, body.responsibility],
      }[command];
      const expected = createHmac('sha256', submissionId)
        .update(
          JSON.stringify([
            `POST /v1/orders/:id/${COMMAND_PATHS[command]}`,
            authority.organizationId,
            'USER',
            actorId,
            null,
            orderId,
            order.buyerOrganizationId,
            order.supplierOrganizationId,
            order.status,
            ...terms,
          ]),
        )
        .digest();
      if (!timingSafeEqual(expected, Buffer.from(proof, 'hex'))) return false;

      const buyer =
        order.buyerOrganizationId === authority.organizationId &&
        rolesGuardAdmits(authority.roles, BUYER_COMMAND_ROLES);
      const supplier =
        order.supplierOrganizationId === authority.organizationId &&
        rolesGuardAdmits(authority.roles, SUPPLIER_COMMAND_ROLES);
      switch (command) {
        case 'CONFIRM':
          return supplier && order.status === 'CONFIRMED' && matchesOrderStage(order);
        case 'FULFILL':
          return (
            supplier && order.status === 'AWAITING_RECEIPT_CONFIRMATION' && matchesOrderStage(order)
          );
        case 'CONFIRM_RECEIPT':
          return buyer && order.status === 'RECEIPT_CONFIRMED' && matchesOrderStage(order);
        case 'RAISE_DISPUTE':
          return buyer && order.status === 'DISPUTED';
        case 'CANCEL':
          return buyer && order.status === 'CANCELLING' && order.cancellationReason === body.reason;
        case 'RESOLVE_DISPUTE':
          if (!PLATFORM_ROLES.some((role) => authority.roles.includes(role))) return false;
          if (body.outcome === 'REFUND') {
            return order.status === 'CANCELLING' && order.cancellationReason === body.resolution;
          }
          return body.outcome === 'SETTLE' && matchesOrderStage(order);
      }
    })
    .transform(({ id }) => ({ id }));
}

export function issueOrderCommand(
  session: WebSession,
  orderId: string,
  request: OrderCommandRequest,
  submissionId: string,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<{ id: string }, OrderCommandField>> {
  return writeThroughGateway(session, {
    path: `/v1/orders/${encodeURIComponent(orderId)}/${COMMAND_PATHS[request.command]}`,
    body: request.body,
    submissionId,
    schema: commandResponse(session, orderId, request, submissionId),
    mapping: ORDER_COMMAND_FIELD_MAPPING,
    fetchImpl,
  });
}

/** Exposed so a test can prove every command has a path and a schema. */
export const ORDER_COMMAND_TABLE = ORDER_COMMANDS.map((command) => ({
  command,
  path: COMMAND_PATHS[command],
}));
