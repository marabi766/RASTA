import { createHash, createHmac } from 'node:crypto';
import { RETURN_WRITE, returnReceiptMessage } from '@rasta/contracts';

interface Snapshot {
  id: string;
  orderId: string;
  buyerOrganizationId: string;
  supplierOrganizationId: string;
  status: string;
  cancelledFrom: string | null;
}

export function returnBinding(key: string, view: Snapshot, creation: unknown): string {
  const request = view.status === 'REQUESTED';
  const cancel = view.status === 'CANCELLED';
  const endpoint = request
    ? RETURN_WRITE.request
    : cancel
      ? RETURN_WRITE.cancel
      : RETURN_WRITE.decision;
  const org = request || cancel ? view.buyerOrganizationId : view.supplierOrganizationId;
  const id = request ? view.orderId : view.id;
  const body = request
    ? creation
    : cancel
      ? { expectedStatus: view.cancelledFrom }
      : { decision: view.status === 'AUTHORIZED' ? 'AUTHORIZE' : 'REJECT' };
  const message = returnReceiptMessage(endpoint, org, key, { id, body }, request ? 201 : 200, view);
  if (!message) throw new Error('Invalid return receipt fixture');
  return createHash('sha256').update(message).digest('hex');
}

export function receiptProof(token: string, binding: string): string {
  return createHmac('sha256', token).update(binding).digest('base64url');
}
