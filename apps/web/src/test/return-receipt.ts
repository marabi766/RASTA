import { createHash, createHmac } from 'node:crypto';
import { RETURN_WRITE, returnReceiptMessage } from '@rasta/contracts';
import type { WebSession } from '@/server/session';
import { AUTHORIZED, ORDER_ID, REQUESTED, RETURN_ID } from './return-fixtures';

export function signedReturn(
  session: WebSession,
  key: string,
  body: unknown,
  command: 'REQUEST' | 'AUTHORIZE' | 'CANCEL',
): Response {
  const request = command === 'REQUEST';
  const cancel = command === 'CANCEL';
  const view = request
    ? { ...REQUESTED, reason: (body as { reason: string }).reason }
    : cancel
      ? { ...REQUESTED, status: 'CANCELLED', cancelledFrom: 'REQUESTED' }
      : AUTHORIZED;
  const status = request ? 201 : 200;
  const message = returnReceiptMessage(
    request ? RETURN_WRITE.request : cancel ? RETURN_WRITE.cancel : RETURN_WRITE.decision,
    session.organizationId!,
    key,
    { id: request ? ORDER_ID : RETURN_ID, body },
    status,
    view,
  );
  if (!message) throw new Error('Invalid test return');
  const binding = createHash('sha256').update(message).digest('hex');
  const receiptProof = createHmac('sha256', session.accessToken)
    .update(binding)
    .digest('base64url');
  return Response.json({ ...view, receiptProof }, { status });
}
