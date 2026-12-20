import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { IRR } from '@/lib/format';
import { webServerEnv } from './env';
import { positiveMinor } from './finance-amounts';
import { financialReader } from './financial-read';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import { tenantCredential } from './session-organization';
import type { ReadResult, Wallet } from './wallet';

const PAGE_SIZE = 10;
const paymentId = seedIdSchema(ID_PREFIXES.payment);
const walletId = seedIdSchema(ID_PREFIXES.wallet);
const pendingRefund = z.enum([
  'REFUND_REQUESTED',
  'REFUND_UNKNOWN',
  'REFUNDED_NOT_REVERSED',
  'REFUND_DECLINED_RELEASE_PENDING',
]);

// ADR-064: a provider refund can precede the ledger reversal. Only the
// service's final transition clears the marker and records refundedAt.
const intent = z
  .object({
    id: paymentId,
    organizationId: seedIdSchema(ID_PREFIXES.organization),
    walletId,
    provider: z.literal('mock'),
    simulated: z.literal(true),
    currency: z.literal(IRR.code),
    amountMinor: positiveMinor,
    createdAt: utcInstant,
    capturedAt: utcInstant.nullable(),
    transactionId: seedIdSchema(ID_PREFIXES.transaction).nullable(),
    status: z.enum(['CREATED', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'REFUNDED']),
    failureReason: z.string().nullable(),
    refundedAt: utcInstant.nullable(),
  })
  .transform(({ status, failureReason, refundedAt, capturedAt, transactionId, ...row }, ctx) => {
    const marker = pendingRefund.safeParse(failureReason);
    const credited = status === 'CAPTURED' || status === 'REFUNDED';
    if (
      credited !== (capturedAt !== null) ||
      credited !== (transactionId !== null) ||
      (status === 'REFUNDED') !== (refundedAt !== null) ||
      (status === 'REFUNDED' && failureReason !== null) ||
      (status === 'CAPTURED' && failureReason !== null && !marker.success)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent payment state' });
      return z.NEVER;
    }
    return { ...row, progress: status === 'CAPTURED' && marker.success ? marker.data : status };
  });

type PaymentRow = Pick<z.infer<typeof intent>, 'id' | 'createdAt' | 'amountMinor' | 'progress'>;
export interface PaymentPage {
  readonly items: readonly PaymentRow[];
  readonly cursor?: string;
  readonly nextCursor?: string;
}

export async function fetchPaymentIntents(
  session: WebSession,
  wallet: Pick<Wallet, 'id' | 'organizationId' | 'currency'>,
  cursor?: string,
): Promise<ReadResult<PaymentPage>> {
  const reader = financialReader(session);
  if (
    !reader ||
    reader.organizationId !== wallet.organizationId ||
    !walletId.safeParse(wallet.id).success ||
    wallet.currency !== IRR.code ||
    !paymentId.optional().safeParse(cursor).success
  )
    return { kind: 'FORBIDDEN' };

  // The list has no hasMore field. Validate the extra row too, then advance
  // from the last visible one so the next page never skips a payment.
  const limit = PAGE_SIZE + 1;
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents?${query}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = z.object({ items: z.array(intent).max(limit) }).safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    const { items } = parsed.data;
    const seen = new Set(cursor ? [cursor] : []);
    for (const row of items) {
      if (
        row.organizationId !== reader.organizationId ||
        row.walletId !== wallet.id ||
        seen.has(row.id)
      ) {
        return { kind: 'MALFORMED', correlationId: response.correlationId };
      }
      seen.add(row.id);
    }
    const visible = items.slice(0, PAGE_SIZE).map(({ id, createdAt, amountMinor, progress }) => ({
      id,
      createdAt,
      amountMinor,
      progress,
    }));
    return {
      kind: 'OK',
      data: {
        items: visible,
        cursor,
        nextCursor: items.length > PAGE_SIZE ? visible.at(-1)?.id : undefined,
      },
    };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
