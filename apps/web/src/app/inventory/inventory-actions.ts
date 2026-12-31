'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { readShipmentOrder } from '@/app/orders/[id]/OrderDetailScreen';
import { CSRF_FIELD, FLASH_PARAM, REPLAY_FIELD } from '@/lib/form-fields';
import { toLatinDigits } from '@/lib/format';
import {
  CONSIGNEE_FIELD,
  CONSIGNEE_PATTERN,
  INVENTORY_FORM_MESSAGES,
  ORDER_FIELD,
  QUANTITY_FIELD,
  STOCK_ITEM_ID_PATTERN,
  hasFields,
  inventoryFormValues,
  parseInventoryForm,
  valuesOfBody,
  type InventoryBody,
  type InventoryCommand,
  type InventoryFormValues,
  type InventoryScope,
} from '@/lib/inventory-commands';
import { isWarehouseId, MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { RETURN_ORDER_ID_PATTERN } from '@/server/returns';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { verifyCsrf } from '@/server/csrf';
import { mintFlash } from '@/server/flash';
import { pageHref } from '@/server/page-context';
import {
  inventoryReplayWindowSeconds,
  verifyInventoryStamp,
  type VerifiedInventoryStamp,
} from '@/server/inventory-replay';
import {
  inventoryCallerOf,
  inventoryRequestOf,
  issueInventoryCommand,
  mayOperateInventory,
  type InventoryWriteResult,
} from '@/server/inventory-commands';
import {
  fetchActiveReservations,
  fetchReservation,
  issueReservation,
  mintReservationSubmission,
  releaseReservation,
  reserveStock,
  type StockReservation,
} from '@/server/inventory-reservations';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId, SUBMISSION_FIELD } from '@/server/submission';

import { afterRetry, type InventoryFormState } from './inventory-form-state';
import { readShipmentPreparation, verifyPreparedShipment } from './shipment-preparation';
import {
  RESERVATION_ACTION_FIELD,
  RESERVATION_ID_FIELD,
  RESERVATION_TARGET,
  type ReservationResult,
} from './reservation-form-state';

/**
 * The server action behind every inventory form on `/inventory` (a warehouse,
 * a receipt, an adjustment, a new shipment) and `/inventory/shipments/[id]`
 * (its dispatch and its delivery).
 *
 * The order of every write in this portal (ADR-059 § 3, § 5): session, CSRF,
 * submission id, the signed replay stamp (`server/inventory-replay.ts`), the
 * form, then the gateway — each gate returning before the next runs. The slot
 * is bound, not posted; a shipment move's whole body is the version from the
 * verified stamp.
 *
 * **Whether the command is allowed is not decided here.** inventory-service
 * decides — roles, tenant, state — and its refusal is said in fixed words; the
 * page only chose what to draw.
 *
 * Once a command is unconfirmed, no answer to a retry but a successful one
 * (which redirects) may claim the first request did not commit.
 */

type Attempt = (
  session: WebSession,
  stamp: VerifiedInventoryStamp,
  submissionId: string,
  form: FormData,
  receiptOnly?: boolean,
) => Promise<InventoryFormState>;

async function gated(
  scope: InventoryScope,
  form: FormData,
  previous: InventoryFormState,
  attempt: Attempt,
): Promise<InventoryFormState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const csrf = verifyCsrf(session, form);
  if (!csrf.ok) return { kind: 'REFUSED', reason: 'CSRF' };

  const submissionId = single(form, SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return { kind: 'REFUSED', reason: 'SUBMISSION' };

  // On every send under this key — the first and each retry — against the
  // deadline and the binding signed when the form was drawn.
  const token = single(form, REPLAY_FIELD);
  const stamp = verifyInventoryStamp(session, token, scope, submissionId);
  if (stamp) return attempt(session, stamp, submissionId, form);

  // A prepared shipment can never fall back to a free-form reference, even if
  // the browser removes the locked fields. Reject duplicate values before parsing.
  const refused = { kind: 'REFUSED', reason: 'REPLAY' } as const;
  if (scope.kind !== 'WAREHOUSE' || !token) return refused;
  const reference = single(form, ORDER_FIELD);
  const buyer = single(form, CONSIGNEE_FIELD);
  if (
    !reference ||
    !RETURN_ORDER_ID_PATTERN.test(reference) ||
    !buyer ||
    !CONSIGNEE_PATTERN.test(buyer)
  )
    return refused;
  const prepared = verifyPreparedShipment(session, scope, token, submissionId, reference, buyer);
  if (!prepared) return refused;
  const order = await readShipmentOrder(session, reference);
  if (!order || order.buyerOrganizationId !== buyer) return { kind: 'REFUSED', reason: 'COMMAND' };
  if (Date.now() >= prepared.until) return refused;
  const current = await readShipmentPreparation(session, order, scope.warehouseId);
  if (Date.now() >= prepared.until) return refused;
  if (!current) return { kind: 'REFUSED', reason: 'SHIPMENTS' };
  if (current.additional !== prepared.additional) {
    // A missing response may be the very shipment just listed. The browser
    // can request a receipt, never authorize a write against a changed set.
    if (
      current.items.length > 0 &&
      previous.kind === 'UNCONFIRMED' &&
      previous.command === 'CREATE_SHIPMENT' &&
      previous.submissionId === submissionId
    )
      return attempt(session, prepared, submissionId, form, true);
    return { kind: 'REFUSED', reason: 'SHIPMENTS' };
  }
  return attempt(session, prepared, submissionId, form);
}

function targetOf(scope: InventoryScope): string | null {
  switch (scope.kind) {
    case 'WAREHOUSES':
      return null;
    case 'WAREHOUSE':
      return scope.warehouseId;
    case 'SHIPMENT':
      return scope.shipmentId;
  }
}

/** Where a confirmed command lands: the warehouse it touched, or the shipment. */
function landing(
  scope: InventoryScope,
  command: InventoryCommand,
  answeredId: string,
): {
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly subject: string;
} {
  switch (command) {
    case 'CREATE_WAREHOUSE':
      return {
        path: '/inventory',
        params: { warehouse: answeredId },
        subject: answeredId,
      };
    case 'RECEIVE_STOCK':
    case 'ADJUST_STOCK': {
      const warehouseId = scope.kind === 'WAREHOUSE' ? scope.warehouseId : answeredId;
      return {
        path: '/inventory',
        params: { warehouse: warehouseId },
        subject: warehouseId,
      };
    }
    case 'CREATE_SHIPMENT':
      return {
        path: `/inventory/shipments/${encodeURIComponent(answeredId)}`,
        params: {},
        subject: answeredId,
      };
    case 'DISPATCH_SHIPMENT':
    case 'DELIVER_SHIPMENT': {
      const shipmentId = scope.kind === 'SHIPMENT' ? scope.shipmentId : answeredId;
      return {
        path: `/inventory/shipments/${encodeURIComponent(shipmentId)}`,
        params: {},
        subject: shipmentId,
      };
    }
  }
}

function outcome(
  result: InventoryWriteResult,
  sent: Extract<InventoryFormState, { kind: 'UNCONFIRMED' }>,
  values: InventoryFormValues | null,
  onDone: (answeredId: string) => never,
): InventoryFormState {
  switch (result.kind) {
    case 'CREATED':
      return onDone(result.data.id);
    case 'INVALID':
      return {
        kind: 'INVALID',
        command: sent.command,
        submissionId: sent.submissionId,
        values,
        fieldErrors: result.fieldErrors,
        message: result.message,
      };
    case 'FORBIDDEN':
      return { kind: 'FORBIDDEN', correlationId: result.correlationId };
    case 'NOT_FOUND':
      return { kind: 'NOT_FOUND' };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      // Sent, maybe committed, not confirmed: never "nothing changed". What is
      // kept for the retry is what was sent, so the retry is the same request.
      return { ...sent, correlationId: result.correlationId };
  }
}

/** Runs the one inventory command of slot `scope` that the form's stamp names. */
export async function submitInventoryCommand(
  scope: InventoryScope,
  previous: InventoryFormState,
  form: FormData,
): Promise<InventoryFormState> {
  const state = await gated(
    scope,
    form,
    previous,
    async (session, stamp, submissionId, sent, receiptOnly) => {
      const { command } = stamp;
      let body: InventoryBody | null = null;
      let typed: InventoryFormValues | null = null;
      if (hasFields(command)) {
        typed = inventoryFormValues(sent);
        const parsed = parseInventoryForm(command, typed);
        if (!parsed.ok) {
          return {
            kind: 'INVALID',
            command,
            submissionId,
            values: typed,
            fieldErrors: parsed.fieldErrors,
            message: parsed.message,
          };
        }
        body = parsed.body;
      }

      const request = inventoryRequestOf(command, targetOf(scope), body, stamp.expectedVersion);
      if (!request) return { kind: 'REFUSED', reason: 'COMMAND' };

      const result = await issueInventoryCommand(
        session,
        command,
        receiptOnly ? { ...request, receiptDeadline: stamp.until } : request,
        body,
        submissionId,
      );
      return outcome(
        result,
        {
          kind: 'UNCONFIRMED',
          command,
          correlationId: null,
          submissionId,
          body,
          replay: { token: stamp.token, until: stamp.until },
        },
        // A refusal names the field of the body as sent (legs renumbered from 0), so the
        // form is drawn again from that body.
        body ? valuesOfBody(command, body) : null,
        (answeredId) => {
          const { path, params, subject } = landing(scope, command, answeredId);
          const flash = mintFlash(session, subject, command);
          // Bound to the organization this session acts for, as every page's links are.
          return redirect(pageHref(session, path, { ...params, [FLASH_PARAM]: flash }));
        },
      );
    },
  );
  return previous.kind === 'UNCONFIRMED' ? afterRetry(previous, state) : state;
}

const reservationTarget = z.object({
  warehouseId: z.string().refine(isWarehouseId),
  stock: z
    .strictObject({
      stockItemId: z.string().regex(STOCK_ITEM_ID_PATTERN),
      availableQuantity: z.number().int().positive().max(MAX_STOCK_QUANTITY),
      submission: z.string().min(1),
    })
    .optional(),
});
// verifyPayload checks the exact shape. A list cursor cannot authorize a
// selection, a free-form lookup or a stock command.
const itemTarget = reservationTarget.pick({ warehouseId: true }).extend({
  stockItemId: z.string().regex(STOCK_ITEM_ID_PATTERN),
});
const listTarget = itemTarget.extend({ cursor: z.string().min(1).optional() });
const selectionTarget = itemTarget.extend({
  id: z.string().min(1),
  quantity: z.number().int().positive().max(MAX_STOCK_QUANTITY),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1).nullable(),
});
type ActiveReservationPage = {
  kind: 'ACTIVE_PAGE';
  stockItemId: string;
  items: (Pick<StockReservation, 'id' | 'quantity' | 'createdAt' | 'expiresAt'> & {
    token: string;
  })[];
  next: string | null;
};
type StockReservationResult =
  ReservationResult | ActiveReservationPage | { kind: 'REFUSED'; reason: SessionRefusal };
const invalidReservationForm = {
  kind: 'REFUSED',
  message: 'دسترسی یا فرم رزرو معتبر نیست. صفحه را تازه کنید.',
} as const;
const unavailableReservation = {
  kind: 'REFUSED',
  message: 'بررسی این رزرو در انبار انتخاب‌شده ممکن نیست.',
} as const;

function single(form: FormData, name: string): string | null {
  const values = form.getAll(name);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}

function reservationFailure(
  result: Exclude<Awaited<ReturnType<typeof issueReservation>>, { kind: 'CREATED' }>,
): ReservationResult {
  switch (result.kind) {
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', retryAfterSeconds: result.retryAfterSeconds };
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNCONFIRMED' };
    case 'INVALID':
    case 'INVALID_INPUT':
      // Only the adapter's closed Persian messages, never gateway details.
      return { kind: 'REFUSED', message: result.message ?? unavailableReservation.message };
    case 'INVALID_SUBMISSION':
      return invalidReservationForm;
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'UNAVAILABLE':
      return unavailableReservation;
  }
}

function reservationView(
  session: WebSession,
  row: StockReservation,
  verified = true,
): ReservationResult {
  const { id, stockItemId, quantity } = row;
  const status = verified ? row.status : 'UNVERIFIED';
  const active = status === 'ACTIVE';
  const issue = active && mintReservationSubmission(session, { action: 'issue', reservation: row });
  const release =
    active && mintReservationSubmission(session, { action: 'release', reservation: row });
  return {
    kind: 'CONFIRMED',
    id,
    stockItemId,
    quantity,
    status,
    ends: issue && release ? { issue, release } : null,
  };
}

async function activeReservations(
  session: WebSession,
  token: string,
): Promise<ActiveReservationPage | typeof invalidReservationForm | typeof unavailableReservation> {
  const target = verifyPayload(session, RESERVATION_TARGET, token, listTarget);
  if (!target) return invalidReservationForm;
  const { warehouseId, stockItemId, cursor } = target;
  const page = await fetchActiveReservations(session, stockItemId, cursor);
  if (page.kind !== 'OK' || page.data.items.some((row) => row.warehouseId !== warehouseId))
    return unavailableReservation;

  const { items, nextCursor } = page.data;
  const ttl = inventoryReplayWindowSeconds();
  const scope = { warehouseId, stockItemId };
  return {
    kind: 'ACTIVE_PAGE',
    stockItemId,
    items: items.map(({ id, quantity, createdAt, expiresAt }) => {
      const summary = { id, quantity, createdAt, expiresAt };
      return {
        ...summary,
        token: signPayload(session, RESERVATION_TARGET, { ...scope, ...summary }, ttl),
      };
    }),
    next: nextCursor
      ? signPayload(session, RESERVATION_TARGET, { ...scope, cursor: nextCursor }, ttl)
      : null,
  };
}

// Re-read the selected hold before offering commands. The list may have
// changed or expired while the operator was paging through it.
async function selectReservation(session: WebSession, token: string): Promise<ReservationResult> {
  const target = verifyPayload(session, RESERVATION_TARGET, token, selectionTarget);
  if (!target) return invalidReservationForm;
  const row = await fetchReservation(session, target.id);
  if (
    row.kind !== 'OK' ||
    row.data.warehouseId !== target.warehouseId ||
    row.data.stockItemId !== target.stockItemId ||
    row.data.quantity !== target.quantity ||
    row.data.createdAt !== target.createdAt ||
    row.data.expiresAt !== target.expiresAt
  )
    return unavailableReservation;
  const view = reservationView(session, row.data);
  return view.kind === 'CONFIRMED' && view.ends ? view : unavailableReservation;
}

/** End commands take the adapter's signed hold and version only. The service
 * checks expiry under lock and can replay a committed operation after expiry. */
export async function submitStockReservation(form: FormData): Promise<StockReservationResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  if (
    !(form instanceof FormData) ||
    !single(form, CSRF_FIELD) ||
    !verifyCsrf(session, form).ok ||
    !mayOperateInventory(inventoryCallerOf(session))
  )
    return invalidReservationForm;
  const action = single(form, RESERVATION_ACTION_FIELD);
  const token = single(form, REPLAY_FIELD);
  const allowed = [CSRF_FIELD, RESERVATION_ACTION_FIELD, REPLAY_FIELD];
  if (action === 'reserve') allowed.push(QUANTITY_FIELD);
  if (action === 'lookup') allowed.push(RESERVATION_ID_FIELD);
  if (!token || Array.from(form.keys()).some((field) => !allowed.includes(field)))
    return invalidReservationForm;
  if (action === 'list') return activeReservations(session, token);
  if (action === 'select') return selectReservation(session, token);
  if (action === 'issue' || action === 'release') {
    const end = action === 'issue' ? issueReservation : releaseReservation;
    const result = await end(session, token);
    if (result.kind !== 'CREATED') return reservationFailure(result);
    revalidatePath('/inventory');
    return reservationView(session, result.data);
  }

  const target = verifyPayload(session, RESERVATION_TARGET, token, reservationTarget);
  if (!target) return invalidReservationForm;
  const { warehouseId, stock } = target;
  if (action === 'lookup' && !stock) {
    const id = single(form, RESERVATION_ID_FIELD);
    if (!id) return invalidReservationForm;
    const result = await fetchReservation(session, toLatinDigits(id).trim().toUpperCase());
    return result.kind === 'OK' && result.data.warehouseId === warehouseId
      ? reservationView(session, result.data)
      : unavailableReservation;
  }
  if (action !== 'reserve' || !stock) return invalidReservationForm;
  const typed = toLatinDigits(single(form, QUANTITY_FIELD) ?? '').trim();
  const quantity = Number(typed);
  if (!/^[0-9]{1,10}$/.test(typed) || quantity < 1)
    return { kind: 'REFUSED', message: INVENTORY_FORM_MESSAGES.quantity };
  if (quantity > stock.availableQuantity)
    return { kind: 'REFUSED', message: 'تعداد رزرو از موجودی آزاد این کالا بیشتر است.' };

  const result = await reserveStock(
    session,
    { lines: [{ stockItemId: stock.stockItemId, quantity }] },
    stock.submission,
  );
  if (result.kind !== 'CREATED') return reservationFailure(result);
  const [receipt] = result.data.reservations;
  if (!receipt || receipt.warehouseId !== warehouseId) return { kind: 'UNCONFIRMED' };

  // Include the refreshed warehouse in this action's server render. A separate
  // navigation can be interrupted after the hold is already on screen.
  revalidatePath('/inventory');

  // A replay gives the original receipt. Keep its id if the current read fails,
  // but never mint an issue/release from that potentially stale receipt.
  const current = await fetchReservation(session, receipt.id).catch(() => null);
  return current?.kind === 'OK' &&
    current.data.warehouseId === warehouseId &&
    current.data.stockItemId === receipt.stockItemId &&
    current.data.quantity === receipt.quantity &&
    current.data.createdAt === receipt.createdAt &&
    current.data.expiresAt === receipt.expiresAt &&
    current.data.orderReference === receipt.orderReference
    ? reservationView(session, current.data)
    : reservationView(session, receipt, false);
}
