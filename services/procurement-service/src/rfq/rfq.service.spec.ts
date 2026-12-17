import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { Rfq } from '../generated/prisma';
import { cancelRfqSchema, criteriaDigest, type Criterion, type RfqView } from './dto';
import { RfqService } from './rfq.service';

const organizationId = 'ORG_BUYER';
const userId = 'USR_BUYER';
const roles = ['ORGANIZATION_ADMIN'];
const reasonCode = 'BUYER_REQUEST';
const now = new Date('2030-01-03T00:00:00.000Z');
const criterion: Criterion = {
  code: 'PRICE',
  label: 'قیمت',
  weightBp: 10000,
  scoringMethod: 'MANUAL_SCORE',
  maxScore: 100,
};
const locked = {
  id: 'RFQ_TEST',
  organizationId,
  aggregationId: 'AGG_TEST',
  status: 'CLOSED' as const,
  version: 2,
  issuedAt: new Date('2030-01-01T00:00:00.000Z'),
  quotationClosingAt: new Date('2030-01-02T00:00:00.000Z'),
  closedAt: new Date('2030-01-02T00:00:00.000Z'),
  productId: 'PRD_TEST',
  totalQuantity: 12,
  procurementNature: 'INQUIRY',
  criteriaCount: 1,
  criteriaDigest: criteriaDigest([criterion]),
  invitationCount: 1,
};

function fixture(overrides: Partial<Rfq>, reason: string) {
  const dto = cancelRfqSchema.parse({ expectedVersion: locked.version, reasonCode, reason });
  const persisted = {
    ...locked,
    status: 'CANCELLED',
    version: locked.version + 1,
    cancelledBy: userId,
    cancelledAt: new Date(now),
    cancelReasonCode: reasonCode,
    cancelReason: reason.trim() || null,
    ...overrides,
  };
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_ISSUER_ROLES: roles,
    PROCUREMENT_RFQ_CANCELLATION_CODES: [reasonCode],
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30_000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 0,
  } as ProcurementEnv;
  const tx = {};
  const moveRfq = jest.fn().mockResolvedValue(persisted);
  const scope = { organizationId, rfqId: locked.id };
  const buyerRecord = jest.fn().mockResolvedValue({
    rfq: persisted,
    criteria: [{ ...scope, ...criterion, position: 1 }],
    invitations: [{ ...scope, supplierOrganizationId: 'ORG_INVITED' }],
  });
  const repository = {
    findRfq: async () => ({ ...locked, status: 'PUBLISHED', version: 1 }),
    lockRfq: async () => locked,
    bidderIds: async () => new Set<string>(),
    moveRfq,
    buyerRecord,
  };
  const enqueue = jest.fn();
  const memberships = {
    read: async () => ({ asOf: now.toISOString(), memberships: [{ organizationId, roles }] }),
  };
  const service = new RfqService(
    ...([
      { client: {}, transaction: async (work: (client: object) => Promise<RfqView>) => work(tx) },
      repository,
      {},
      new ProcurementAccess(env),
      { enqueue },
      { now: async () => now },
      {},
      {},
      {},
      env,
      memberships,
    ] as unknown as ConstructorParameters<typeof RfqService>),
  );
  const fence = { hold: jest.fn(), complete: jest.fn(async (_tx: object, view: RfqView) => view) };
  const cancel = (): Promise<RfqView> =>
    runWithContext(
      {
        requestId: 'req-test',
        correlationId: 'req-test-cancel',
        startedAt: 0,
        authType: 'USER',
        userId,
        issuer: 'issuer',
        subject: 'sub',
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
      } as RequestContext,
      () => service.cancel(locked.id, dto, fence),
    );
  return { cancel, tx, moveRfq, buyerRecord, enqueue, fence };
}

describe('RfqService.cancel', () => {
  it.each<[string, Partial<Rfq>, string?]>([
    ['another RFQ', { id: 'RFQ_OTHER' }],
    ['another tenant', { organizationId: 'ORG_OTHER' }],
    ['another aggregation', { aggregationId: 'AGG_OTHER' }],
    ['wrong status', { status: locked.status }],
    ['unchanged version', { version: locked.version }],
    ['skipped version', { version: locked.version + 2 }],
    ['missing actor', { cancelledBy: null }],
    ['another actor', { cancelledBy: 'USR_OTHER' }],
    ['missing timestamp', { cancelledAt: null }],
    ['invalid timestamp', { cancelledAt: new Date(NaN) }],
    ['stale timestamp', { cancelledAt: new Date(now.getTime() - 1) }],
    ['another code', { cancelReasonCode: 'OTHER' }],
    ['missing reason', { cancelReason: null }],
    ['another reason', { cancelReason: 'other private note' }],
    ['empty string in place of null', { cancelReason: '' }, '   '],
  ])(
    'rejects %s before publishing or completing the claim',
    async (_, overrides, reason = 'private note') => {
      const { cancel, moveRfq, buyerRecord, enqueue, fence } = fixture(overrides, reason);
      await expect(cancel()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(moveRfq).toHaveBeenCalledTimes(1);
      expect(buyerRecord).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(fence.complete).not.toHaveBeenCalled();
    },
  );

  it.each<[string, string | null]>([
    ['   ', null],
    ['  یادداشت خصوصی  ', 'یادداشت خصوصی'],
  ])(
    'stores the normalized reason for %p and publishes only the code',
    async (reason, expected) => {
      const { cancel, tx, moveRfq, enqueue, fence } = fixture({}, reason);
      const view = await cancel();
      expect(moveRfq).toHaveBeenCalledWith(tx, locked, 'CANCELLED', {
        cancelledAt: now,
        cancelledBy: userId,
        cancelReasonCode: reasonCode,
        cancelReason: expected,
        updatedAt: now,
      });
      expect(view).toMatchObject({ status: 'CANCELLED', cancelReason: expected });
      expect(fence.complete).toHaveBeenCalledTimes(1);
      expect(fence.complete).toHaveBeenCalledWith(tx, view);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(tx, {
        eventName: 'RFQ_CANCELLED',
        aggregateId: locked.id,
        organizationId,
        occurredAt: now,
        payload: {
          rfqId: locked.id,
          organizationId,
          aggregationId: locked.aggregationId,
          rfqVersion: locked.version + 1,
          previousStatus: locked.status,
          reasonCode,
          cancelledBy: userId,
          cancelledAt: now.toISOString(),
        },
      });
    },
  );
});
