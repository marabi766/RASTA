import {
  ID_PREFIXES,
  RETURN_REQUEST_AGGREGATE,
  RFQ_AGGREGATE,
  SHIPMENT_AGGREGATE,
  ULID_REGEX,
  assetIdSchema,
  prefixedIdSchema,
  returnResolvedPayloadSchema,
  rfqIssuedPayloadSchema,
  seedIdSchema,
  shipmentDispatchedPayloadSchema,
} from '@rasta/contracts';
import { z } from 'zod';

import { webServerEnv } from './env';
import { callGateway } from './gateway';
import { paymentId } from './payment-intents';
import { RETURN_ORDER_ID_PATTERN } from './returns';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

const INBOX_LIMIT = 100;
export const REWARD_RULES_PATH = '/rewards/rules';
const REWARD_RULE_SUBJECTS: ReadonlyMap<string, string> = new Map([
  ['reward.rule-changed', 'RewardRule'],
  ['reward.participation-rule-changed', 'ParticipationRule'],
  ['reward.recognition-rule-changed', 'RecognitionRule'],
]);
export const notificationId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const message = z.object({
  id: notificationId,
  state: z.enum(['READ', 'UNREAD']),
  title: z.string(),
  body: z.string(),
  severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
  createdAt: z.iso.datetime({ offset: true }),
});
const notification = message.extend({
  ruleKey: z.unknown().optional(),
  subjectType: z.unknown().optional(),
  subjectId: z.unknown().optional(),
  actionPath: z.unknown().optional(),
});
const claimId = prefixedIdSchema(ID_PREFIXES.insuranceClaim);
const CLAIM_PATH = /^\/assets\/([^/#]+)#insurance-claims$/;
const POLICY_PATH = /^\/assets\/([^/?#]+)$/;
const expiringPolicyId = seedIdSchema(ID_PREFIXES.insurancePolicy);
const expiredPolicyId = prefixedIdSchema(ID_PREFIXES.insurancePolicy);
const QUALIFICATION_PREFIX = 'QLF_';
const qualificationId = z
  .string()
  .startsWith(QUALIFICATION_PREFIX)
  .refine((id) => ULID_REGEX.test(id.slice(QUALIFICATION_PREFIX.length)));
const supplierId = prefixedIdSchema(ID_PREFIXES.supplier);
const SUPPLIER_PATH = /^\/suppliers\/([^/?#]+)$/;
const RFQ_INVITATION_PATH = /^\/procurement\/discovery\?view=supplier$/;
const subjectDigest = z.string().regex(/^[a-f0-9]{64}$/);
const paymentSubject = z.discriminatedUnion('ruleKey', [
  z.object({
    ruleKey: z.enum(['payment.authorized', 'payment.completed']),
    subjectId: subjectDigest,
  }),
  z.object({
    ruleKey: z.enum([
      'payment.failed',
      'payment.capture-unreconciled',
      'payment.refund-unreconciled',
      'payment.refunded',
      'payment.refund-failed',
      'payment.reconciliation-escalated',
      'payment.reconciliation-resolved',
    ]),
    subjectId: paymentId,
  }),
]);
type InboxItem = z.infer<typeof message> & {
  paymentHistory?: true;
  reward?: true;
  rewardRules?: true;
  rfqInvitation?: true;
  incomingShipments?: true;
  orderId?: string;
  returnId?: string;
  supplierId?: string;
  insurance?: { kind: 'claims' | 'expiry'; assetId: string };
};

// Keep an invalid destination inert without losing the notification or its read state.
function inboxItem({
  ruleKey,
  subjectType,
  subjectId,
  actionPath,
  ...item
}: z.infer<typeof notification>): InboxItem {
  if (typeof ruleKey === 'string' && ruleKey.startsWith('payment.')) {
    // Both digests and intent IDs stay private. The destination is always unfiltered.
    return subjectType === 'PaymentIntent' &&
      actionPath === '/wallet' &&
      paymentSubject.safeParse({ ruleKey, subjectId }).success
      ? { ...item, paymentHistory: true }
      : item;
  }
  if (typeof ruleKey === 'string' && ruleKey.startsWith('reward.')) {
    // The subject is a private recipient digest. Only the destination flag reaches the UI.
    if (!subjectDigest.safeParse(subjectId).success) return item;
    if (ruleKey === 'reward.granted' || ruleKey === 'reward.level-changed') {
      const expected = ruleKey === 'reward.granted' ? 'Reward' : 'RewardBalance';
      return subjectType === expected && actionPath === '/rewards'
        ? { ...item, reward: true }
        : item;
    }
    const expected = REWARD_RULE_SUBJECTS.get(ruleKey);
    return expected !== undefined && subjectType === expected && actionPath === REWARD_RULES_PATH
      ? { ...item, rewardRules: true }
      : item;
  }
  if (typeof ruleKey === 'string' && ruleKey.startsWith('rfq.')) {
    // The supplier list checks invitations for the current tenant. Never forward a buyer's RFQ ID.
    return ruleKey === 'rfq.invited' &&
      subjectType === RFQ_AGGREGATE &&
      typeof actionPath === 'string' &&
      RFQ_INVITATION_PATH.test(actionPath) &&
      rfqIssuedPayloadSchema.shape.rfqId.safeParse(subjectId).success
      ? { ...item, rfqInvitation: true }
      : item;
  }
  if (typeof ruleKey === 'string' && ruleKey.startsWith('shipment.')) {
    // Different senders can reuse a shipment ID. Only expose the recipient's queue.
    return ruleKey === 'shipment.dispatched' &&
      subjectType === SHIPMENT_AGGREGATE &&
      actionPath === null &&
      shipmentDispatchedPayloadSchema.shape.shipmentId.safeParse(subjectId).success
      ? { ...item, incomingShipments: true }
      : item;
  }
  if (typeof ruleKey === 'string' && ruleKey.startsWith('supplier.')) {
    // The subject identifies one decision. Only its supplier record is navigable.
    if (
      (ruleKey !== 'supplier.qualified' && ruleKey !== 'supplier.rejected') ||
      subjectType !== 'Qualification' ||
      !qualificationId.safeParse(subjectId).success ||
      typeof actionPath !== 'string'
    ) {
      return item;
    }
    const id = supplierId.safeParse(SUPPLIER_PATH.exec(actionPath)?.[1]);
    return id.success ? { ...item, supplierId: id.data } : item;
  }
  if (ruleKey === 'insurance.expiring' || ruleKey === 'insurance.expired') {
    const policyId = ruleKey === 'insurance.expiring' ? expiringPolicyId : expiredPolicyId;
    if (
      subjectType !== 'InsurancePolicy' ||
      !policyId.safeParse(subjectId).success ||
      typeof actionPath !== 'string'
    ) {
      return item;
    }
    const asset = assetIdSchema.safeParse(POLICY_PATH.exec(actionPath)?.[1]);
    return asset.success ? { ...item, insurance: { kind: 'expiry', assetId: asset.data } } : item;
  }
  if (
    subjectType === 'Order' &&
    typeof subjectId === 'string' &&
    RETURN_ORDER_ID_PATTERN.test(subjectId) &&
    actionPath === `/orders/${subjectId}`
  ) {
    return { ...item, orderId: subjectId };
  }
  if (subjectType === RETURN_REQUEST_AGGREGATE) {
    const id = returnResolvedPayloadSchema.shape.returnRequestId.safeParse(subjectId);
    if (id.success && actionPath === `/returns/${id.data}`) {
      return { ...item, returnId: id.data };
    }
  }
  if (
    subjectType === 'InsuranceClaim' &&
    claimId.safeParse(subjectId).success &&
    typeof actionPath === 'string'
  ) {
    const asset = assetIdSchema.safeParse(CLAIM_PATH.exec(actionPath)?.[1]);
    if (asset.success) return { ...item, insurance: { kind: 'claims', assetId: asset.data } };
  }
  return item;
}

const inbox = z
  .object({
    items: z.array(notification).max(INBOX_LIMIT),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).nullable(),
  })
  .refine(
    ({ items, hasMore, nextCursor }) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      (hasMore ? items.length === INBOX_LIMIT && nextCursor !== null : nextCursor === null),
  );

export async function personalInbox(
  session: WebSession,
  unreadOnly = false,
): Promise<{ items: InboxItem[]; hasMore: boolean } | null> {
  if (!actingOrganizationId(session)) return null;
  try {
    const query = new URLSearchParams({ limit: String(INBOX_LIMIT) });
    if (unreadOnly) query.set('state', 'UNREAD');
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: '/v1/notifications?' + query.toString(),
      credential: tenantCredential(session),
    });
    const result = inbox.parse(response.data);
    if (unreadOnly && result.items.some((item) => item.state !== 'UNREAD')) return null;
    return { items: result.items.map(inboxItem), hasMore: result.hasMore };
  } catch {
    return null;
  }
}
