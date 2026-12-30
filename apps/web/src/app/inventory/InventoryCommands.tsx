'use client';

import { useEffect, useState } from 'react';

import { Alert, ButtonLink } from '@/ui';
import type { InventoryCommand, InventoryScope } from '@/lib/inventory-commands';
import type { Binding } from '@/lib/unresolved-order';
import {
  restoreUnresolvedInventory,
  subscribeUnresolvedInventory,
  type RestoredInventory,
  type InventorySubmission,
} from '@/lib/unresolved-inventory';

import {
  InventoryCommandForm,
  unconfirmedFrom,
  type AdjustableItem,
  type ShipmentOrder,
} from './InventoryCommandForm';

export interface OfferedInventoryCommand {
  readonly shipmentOrder?: ShipmentOrder & { readonly warehouseHref: string };
  readonly command: InventoryCommand;
  readonly submission: InventorySubmission;
}

export interface InventoryCommandsProps {
  readonly scope: InventoryScope;
  /** What this viewer may issue now, each with a fresh submission (`server/inventory-commands.ts`). */
  readonly offered: readonly OfferedInventoryCommand[];
  readonly csrfToken: string;
  readonly binding: Binding;
  readonly sessionMaxAgeSeconds: number;
  /** The stock items an adjustment may name. */
  readonly items?: readonly AdjustableItem[];
  readonly pageHref: string;
  /** Said when there is nothing to offer and nothing unresolved; nothing is said when absent. */
  readonly emptyNote?: string;
  /** Keep new reservations behind the same unresolved warehouse command check. */
  readonly shipmentReservation?: React.ReactNode;
}

/**
 * The inventory commands of one slot — the warehouse list, one warehouse or one
 * shipment — drawn only **after** this browser has been asked whether a command
 * there is still unresolved
 * (`lib/unresolved-inventory.ts`).
 *
 * If one is, and none of the forms drawn now is the one that sent it (a
 * reload), only its uncertainty view is drawn, whatever the page would now
 * offer — the outcome-unknown marker included: the same request is reconciled
 * under its original key before any fresh form, with a fresh key, is offered.
 * Nothing is drawn until that question is answered.
 *
 * The same submission id drawn again does not mean the same form: a page brought
 * back from the browser's history (Back/Forward, the router's cache) draws the
 * props it had, the submission in doubt included, in a form that has lost its
 * state. That form starts from the record, as the reload does.
 *
 * The question is asked again **whenever the slot's record changes**, not only
 * on mount: when one of the forms drawn here is sent and its outcome is not
 * confirmed, every other form becomes view-only with the uncertainty notice
 * (`heldBy`) while the one in doubt keeps its own retry — same key, same body —
 * until a definite answer, or the person, resolves it.
 */
function targetOf(scope: InventoryScope): string {
  switch (scope.kind) {
    case 'WAREHOUSES':
      return '';
    case 'WAREHOUSE':
      return scope.warehouseId;
    case 'SHIPMENT':
      return scope.shipmentId;
  }
}

function scopeOf(kind: InventoryScope['kind'], target: string): InventoryScope {
  switch (kind) {
    case 'WAREHOUSES':
      return { kind };
    case 'WAREHOUSE':
      return { kind, warehouseId: target };
    case 'SHIPMENT':
      return { kind, shipmentId: target };
  }
}

export function InventoryCommands({
  scope,
  offered,
  csrfToken,
  binding,
  sessionMaxAgeSeconds,
  items,
  pageHref,
  emptyNote,
  shipmentReservation,
}: InventoryCommandsProps) {
  const [checked, setChecked] = useState<{
    readonly slot: string;
    readonly restored: RestoredInventory | null;
  } | null>(null);
  const kind = scope.kind;
  const target = targetOf(scope);
  const slotKey = `${kind}.${target}`;

  useEffect(() => {
    const slot = scopeOf(kind, target);
    const read = () =>
      setChecked({
        slot: slotKey,
        restored: restoreUnresolvedInventory(slot, binding, sessionMaxAgeSeconds),
      });
    read();
    return subscribeUnresolvedInventory(read);
  }, [kind, target, slotKey, binding, sessionMaxAgeSeconds]);

  // What was read for another warehouse or shipment is not an answer for this one.
  if (checked === null || checked.slot !== slotKey) return null;

  const { restored } = checked;
  // A record of none of the forms drawn now — this page was drawn after it was
  // sent (a reload): only its uncertainty view. A record of one of them: that
  // form keeps it, in place, and the others wait (`heldBy`).
  const holds = (command: InventoryCommand, submissionId: string): boolean =>
    restored !== null &&
    restored.entry.submissionId === submissionId &&
    restored.entry.command === command;
  const drawnHere = offered.some(({ command, submission }) => holds(command, submission.id));
  if (restored && !drawnHere) {
    // The slot belongs to the warehouse. Never put another order's retry under this buyer.
    const prepared = offered[0]?.shipmentOrder;
    const { body, command } = restored.entry;
    if (
      prepared &&
      (command !== 'CREATE_SHIPMENT' ||
        !body ||
        !('orderReference' in body) ||
        body.orderReference !== prepared.orderReference ||
        body.consigneeOrganizationId !== prepared.consigneeOrganizationId)
    ) {
      return (
        <Alert tone="warning">
          نتیجهٔ درخواست قبلی این انبار مشخص نیست. ابتدا آن را در صفحهٔ انبار بررسی کنید.
          <ButtonLink tone="quiet" href={prepared.warehouseHref} referrerPolicy="no-referrer">
            بررسی درخواست قبلی انبار
          </ButtonLink>
        </Alert>
      );
    }
    return (
      <div className="flex flex-col gap-4">
        <InventoryCommandForm
          key={restored.entry.submissionId}
          scope={scope}
          command={restored.entry.command}
          csrfToken={csrfToken}
          submissionId={restored.entry.submissionId}
          replay={restored.entry.replay}
          binding={binding}
          sessionMaxAgeSeconds={sessionMaxAgeSeconds}
          pageHref={pageHref}
          initial={unconfirmedFrom(restored)}
        />
      </div>
    );
  }

  if (offered.length === 0) {
    return emptyNote ? <p className="text-sm text-content-muted">{emptyNote}</p> : null;
  }
  return (
    <div className="flex flex-col gap-4">
      {!restored && shipmentReservation}
      {offered.map(({ command, submission, shipmentOrder }) => (
        <InventoryCommandForm
          // A form is one submission: a page drawn again (a link to another
          // warehouse, another page of a list) brings fresh ids and stamps, and
          // the form that held the old ones, with its values and refusals, goes.
          key={`${slotKey}.${command}.${submission.id}`}
          scope={scope}
          command={command}
          csrfToken={csrfToken}
          submissionId={submission.id}
          replay={submission.replay}
          binding={binding}
          sessionMaxAgeSeconds={sessionMaxAgeSeconds}
          items={items}
          shipmentOrder={shipmentOrder}
          pageHref={pageHref}
          heldBy={restored?.entry.submissionId ?? null}
          // The form that sent it, if still mounted, keeps its own state; one
          // drawn again with the same id (Back/Forward to cached props) starts
          // from the record — never as a fresh, editable form.
          {...(restored && holds(command, submission.id)
            ? { initial: unconfirmedFrom(restored) }
            : {})}
        />
      ))}
    </div>
  );
}
