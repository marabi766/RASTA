import { createHash, createHmac } from 'node:crypto';
import { RETURN_WRITE, returnReceiptMessage } from '@rasta/contracts';
import type { ReturnRequestBody } from '@/lib/return-request';
import type { WebSession } from '@/server/session';
import { BUYER, LINE_A, ORDER_ID, REQUESTED, RETURN_ID, SUPPLIER } from './return-fixtures';

export function requestProof(submissionId: string, actorId: string, quantity: number): string {
  return createHmac('sha256', submissionId)
    .update(
      JSON.stringify([
        'POST /v1/orders/:id/returns',
        BUYER,
        'USER',
        actorId,
        null,
        ORDER_ID,
        RETURN_ID,
        SUPPLIER,
        REQUESTED.reason,
        [[LINE_A, quantity]],
      ]),
    )
    .digest('hex');
}

/** Reproduce the marketplace interceptor independently of the actor proof on the snapshot. */
export function receiptProof(
  session: WebSession,
  key: string,
  command: 'REQUEST' | 'AUTHORIZE' | 'REJECT' | 'CANCEL',
  view: ReturnRequestBody & { readonly id: string; readonly orderId: string },
  requestBody?: ReturnRequestBody,
): string {
  if (!session.organizationId) throw new Error('Missing test organization');
  const request = command === 'REQUEST';
  const cancel = command === 'CANCEL';
  const body = request
    ? (requestBody ?? {
        reason: view.reason,
        lines: view.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
      })
    : cancel
      ? { expectedStatus: 'REQUESTED' }
      : { decision: command };
  const message = returnReceiptMessage(
    request ? RETURN_WRITE.request : cancel ? RETURN_WRITE.cancel : RETURN_WRITE.decision,
    session.organizationId,
    key,
    { id: request ? view.orderId : view.id, body },
    request ? 201 : 200,
    view,
  );
  if (!message) throw new Error('Invalid test return');
  const binding = createHash('sha256').update(message).digest('hex');
  return createHmac('sha256', session.accessToken).update(binding).digest('base64url');
}
