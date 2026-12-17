import { runWithContext, type RequestContext } from '@rasta/nest-common';
import {
  authenticatedDemandReceiptSchema,
  authenticatedWithdrawalReceiptSchema,
  type DemandView,
} from './dto';
import { demandReceiptSigner } from './receipt-tag';

const buyer: RequestContext = {
  requestId: 'req-1',
  correlationId: 'corr-1',
  authType: 'USER',
  roles: ['PROCUREMENT_USER'],
  organizationIds: ['ORG-BUYER', 'ORG-OTHER'],
  organizationId: 'ORG-BUYER',
  userId: 'USR_1',
  subject: 'user-1',
  platformUserId: true,
  startedAt: 0,
};
const snapshot: DemandView = {
  id: 'DMD_01J00000000000000000000001',
  organizationId: 'ORG-BUYER',
  productId: 'PRD_01J00000000000000000000000',
  quantity: 12,
  note: null,
  aggregationId: 'AGG_01J00000000000000000000002',
  status: 'SUBMITTED',
  submittedAt: '2026-11-01T08:00:00.000Z',
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
};

// Same synthetic credential and known answers as the web demands.spec.ts.
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const claims = encode({
  org_id: 'ORG-OTHER',
  org_ids: buyer.organizationIds,
  org_roles: ['ORG-BUYER:PROCUREMENT_USER', 'ORG-OTHER:PROCUREMENT_USER'],
  sub: buyer.subject,
  rasta_uid: buyer.userId,
});
const authorization = `Bearer ${encode({ alg: 'none' })}.${claims}.signature`;
const submissionId = 'sub-key-0001';

describe('demand receipts', () => {
  it('binds the withdrawal command and result to the buyer and key', () => {
    const command = { id: snapshot.id, expectedVersion: 1, reason: 'نیاز برطرف شده است' };
    const result = {
      ...snapshot,
      status: 'WITHDRAWN' as const,
      withdrawnAt: '2026-11-01T08:05:00.000Z',
      withdrawReason: command.reason,
      version: 2,
      receiptTag: 'd47984bcbcd9026b35021d9826e9f34a584b8464918e2f8032029d10902a9894',
    };
    runWithContext(buyer, () => {
      const sign = demandReceiptSigner(
        authorization,
        snapshot.organizationId,
        submissionId,
        command,
      );
      const { receiptTag, ...view } = result;
      expect(authenticatedWithdrawalReceiptSchema.parse(sign(view))).toStrictEqual({
        ...view,
        receiptTag,
      });
    });
  });

  it('authenticates the original snapshot under the current credential without changing storage', () => {
    runWithContext(buyer, () => {
      const sign = demandReceiptSigner(authorization, snapshot.organizationId, submissionId);
      const receipt = sign(snapshot);
      expect(authenticatedDemandReceiptSchema.parse(receipt)).toStrictEqual({
        ...snapshot,
        receiptTag: '1ea4b62fd2e283b2e8692172dc8e3efc3a16ad4cbd3ad9451d4abc0f2e25a5ec',
      });
      expect(sign(snapshot)).toStrictEqual(receipt);
      const refreshed = demandReceiptSigner(
        authorization + '2',
        snapshot.organizationId,
        submissionId,
      );
      expect(refreshed(snapshot)).toStrictEqual({
        ...snapshot,
        receiptTag: 'c15571db57afc41bcb3ae4249fef3f6ca9082c1e4f226093832a998cf7c77785',
      });
      expect(snapshot).not.toHaveProperty('receiptTag');
    });
  });

  it('refuses to sign another tenant’s snapshot', () => {
    runWithContext(buyer, () => {
      const sign = demandReceiptSigner(authorization, snapshot.organizationId, submissionId);
      expect(() => sign({ ...snapshot, organizationId: 'ORG-OTHER' })).toThrow();
    });
  });

  it.each([undefined, ['Bearer duplicate'], 'Basic invalid', 'Bearer '])(
    'requires a single bearer credential before a claim (%#)',
    (header) => {
      runWithContext(buyer, () => {
        expect(() => demandReceiptSigner(header, snapshot.organizationId, submissionId)).toThrow();
      });
    },
  );

  it.each([{ platformUserId: false }, { subject: '' }])(
    'requires an authenticated buyer (%#)',
    (change) => {
      runWithContext({ ...buyer, ...change }, () => {
        expect(() =>
          demandReceiptSigner(authorization, snapshot.organizationId, submissionId),
        ).toThrow();
      });
    },
  );
});
