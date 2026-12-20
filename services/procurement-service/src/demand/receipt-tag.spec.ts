import { runWithContext, type RequestContext } from '@rasta/nest-common';
import {
  authenticatedCancellationReceiptSchema,
  authenticatedDemandReceiptSchema,
  authenticatedWithdrawalReceiptSchema,
  type DemandView,
} from './dto';
import { cancellationReceiptSigner, demandReceiptSigner } from './receipt-tag';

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

// Shared known answer with the portal's discovery/routes.spec.tsx.
it('binds a cancellation to the issuer, tenant, submission, command and complete snapshot', () => {
  const issuer = { ...buyer, subject: 'user', organizationId: 'ORG-A', organizationIds: ['ORG-A'] };
  const claims = encode({
    org_id: issuer.organizationId,
    org_ids: issuer.organizationIds,
    org_roles: ['ORG-A:PROCUREMENT_USER'],
    sub: issuer.subject,
    rasta_uid: issuer.userId,
  });
  const credential = `Bearer ${encode({ alg: 'none' })}.${claims}.signature`;
  const command = { id: 'AGG-1', expectedVersion: 4, reason: 'synthetic-reason' };
  const view = {
    id: command.id,
    organizationId: issuer.organizationId,
    productId: 'product-marker',
    status: 'CANCELLED' as const,
    openedAt: '2026-12-14T08:00:00.000Z',
    closesAt: '2026-12-16T08:00:00.000Z',
    totalQuantity: 5,
    demandCount: 2,
    extensionCount: 1,
    setting: {
      windowHours: 24,
      minQuantity: 5,
      shortfallPolicy: 'EXTEND' as const,
      settingVersion: 7,
    },
    closedAt: '2026-12-16T08:00:00.000Z',
    cancelledAt: '2026-12-17T08:00:00.000Z',
    cancelReason: command.reason,
    rfqId: null,
    version: 5,
  };
  const receiptTag = '8eb052753d278adfa7fde0089c5f2203802a8203469d72c353bb8940f0af5c31';
  runWithContext(issuer, () => {
    const sign = cancellationReceiptSigner(
      credential,
      issuer.organizationId,
      submissionId,
      command,
    );
    expect(authenticatedCancellationReceiptSchema.parse(sign(view))).toStrictEqual({
      ...view,
      receiptTag,
    });
    expect(() => sign({ ...view, organizationId: 'ORG-B' })).toThrow();
    expect(
      cancellationReceiptSigner(credential, issuer.organizationId, 'other-key', command)(view)
        .receiptTag,
    ).not.toBe(receiptTag);
  });
  for (const patch of [{ subject: 'another' }, { userId: 'USR_2' }]) {
    runWithContext({ ...issuer, ...patch }, () => {
      const sign = cancellationReceiptSigner(
        credential,
        issuer.organizationId,
        submissionId,
        command,
      );
      expect(sign(view).receiptTag).not.toBe(receiptTag);
    });
  }
});
