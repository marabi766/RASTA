import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { transactionIdentity } from '@/server/financial-read';
import type { PageParamsResult } from '@/server/page-context';
import { paymentHistoryFields, paymentId } from '@/server/payment-intents';
import { tokenPerson } from '@/server/realm-roles';
import { mayReadRefundQueue, refundKind } from '@/server/refund-reconciliation';
import { open, seal, type WebSession } from '@/server/session';
import { actingOrganizationId } from '@/server/session-organization';
import { requestDigest } from '@/server/unresolved-request';
import type { WalletTransactionQuery } from '@/server/wallet';
import {
  paymentSelectionHistory,
  REVERSAL_VIEW,
  walletListFields,
  type PaymentContext,
} from '../transaction-navigation';

const ORIGIN_PURPOSE = 'wallet-refund-queue-origin/v1';
const ORIGIN_TTL_MS = 15 * 60 * 1000;
// The two separately signed list trails can each be up to 4 KiB before sealing.
const MAX_ORIGIN_LENGTH = 12 * 1024;
const origin = z.strictObject({
  walletId: seedIdSchema(ID_PREFIXES.wallet),
  expiresAt: z.number().int(),
  fields: paymentHistoryFields.extend({
    paymentId: paymentId.optional(),
    paymentTransactionId: transactionIdentity.shape.id.optional(),
    paymentView: z.literal(REVERSAL_VIEW).optional(),
    refundCase: z.string().optional(),
    refundSelection: z.string().optional(),
    refundCursor: z.string().optional(),
    refundKind: refundKind.optional(),
    refundReview: z.enum(['true', 'false']).optional(),
    status: z.string().optional(),
    transactionType: transactionIdentity.shape.transactionType.optional(),
    cursor: transactionIdentity.shape.id.optional(),
    transactionTrail: z.string().optional(),
  }),
});

function originKey(session: WebSession): string {
  return requestDigest(session, ORIGIN_PURPOSE, {
    organizationId: actingOrganizationId(session),
    actorId: tokenPerson(session.accessToken)?.actorId,
    csrfToken: session.csrfToken,
  });
}

// Carry only the wallet's verified navigation. No amount, payment outcome,
// submission or caller-supplied return URL is part of the queue's state.
export function walletQueueOrigin(
  session: WebSession,
  walletId: string,
  query: WalletTransactionQuery,
  payment: PaymentContext,
): string | undefined {
  const source =
    'refundCase' in payment && payment.refundCase ? { refundCase: payment.refundCase } : undefined;
  const fields = { ...paymentSelectionHistory(walletListFields(query), source), ...payment };
  if (!Object.values(fields).some(Boolean)) return undefined;
  const value = origin.safeParse({ walletId, expiresAt: Date.now() + ORIGIN_TTL_MS, fields });
  if (!value.success) return undefined;
  const token = seal(value.data, originKey(session));
  return token.length <= MAX_ORIGIN_LENGTH ? token : undefined;
}

type WalletQueueRequest = {
  page: PageParamsResult;
  origin?: z.infer<typeof origin> & { token: string };
};

// Keep the return value out of queue filters, signed queue positions and offers.
export function readWalletOrigin(session: WebSession, page: PageParamsResult): WalletQueueRequest {
  if (page.params.walletOrigin === undefined) return { page };
  const { walletOrigin, ...params } = page.params;
  if (params.refundCase !== undefined)
    return { page: { kind: 'rejected', params: {}, rejectedRefundCase: true } };
  const rejected = { page: { kind: 'rejected', params: {} } } as const;
  if (
    page.kind !== 'valid' ||
    typeof walletOrigin !== 'string' ||
    walletOrigin.length > MAX_ORIGIN_LENGTH ||
    !mayReadRefundQueue(session) ||
    Buffer.from(walletOrigin, 'base64url').toString('base64url') !== walletOrigin
  )
    return rejected;
  const value = open(walletOrigin, originKey(session), origin);
  if (!value || value.expiresAt <= Date.now()) return rejected;
  return { page: { kind: 'valid', params }, origin: { ...value, token: walletOrigin } };
}

// Restore selectors only for the owner-confirmed wallet, never alongside
// another query's selection. The wallet reads both sources of evidence again.
export function restoreWalletPage(
  { page, origin }: WalletQueueRequest,
  walletId: string | undefined,
): PageParamsResult {
  if (!origin) return page;
  if (origin.walletId !== walletId || Object.keys(page.params).length)
    return { kind: 'rejected', params: {} };
  return { kind: 'valid', params: origin.fields };
}
