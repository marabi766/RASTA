import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { RETURN_WRITE, returnReceiptMessage, returnReceiptSchema } from '@rasta/contracts';
import type { GatewayCredential } from './session-organization';

interface ReturnTarget {
  endpoint: string;
  id: string;
}

export function returnWriteTarget(route: string): ReturnTarget | undefined {
  const request = /^\/v1\/orders\/([^/]+)\/returns\/?$/i.exec(route);
  if (request?.[1]) return { endpoint: RETURN_WRITE.request, id: request[1] };
  const command = /^\/v1\/returns\/([^/]+)\/(decisions|cancellation)\/?$/i.exec(route);
  if (!command?.[1]) return undefined;
  return {
    endpoint:
      command[2]?.toLowerCase() === 'decisions' ? RETURN_WRITE.decision : RETURN_WRITE.cancel,
    id: command[1],
  };
}

/** Bind to the exact serialized request sent with this credential, including on retries. */
export function matchesReturnReceipt(
  target: ReturnTarget,
  credential: GatewayCredential,
  key: string | undefined,
  body: string | undefined,
  status: number,
  data: unknown,
): boolean {
  if (!credential.organizationId || !key || !body) return false;
  const receipt = returnReceiptSchema.safeParse(data);
  if (!receipt.success) return false;
  const message = returnReceiptMessage(
    target.endpoint,
    credential.organizationId,
    key,
    { id: target.id, body: JSON.parse(body) as unknown },
    status,
    receipt.data,
  );
  if (!message) return false;
  const binding = createHash('sha256').update(message).digest('hex');
  const expected = createHmac('sha256', credential.accessToken).update(binding).digest('base64url');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(receipt.data.receiptProof));
}
