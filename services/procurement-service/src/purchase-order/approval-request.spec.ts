import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { recordApprovalRequest, type ApprovalRequestPreview } from './approval-request';

const organizationId = 'ORG_' + '1'.repeat(26);
const buyer: RequestContext = {
  organizationId,
  organizationIds: [organizationId],
  requestId: 'request',
  correlationId: 'correlation',
  startedAt: 0,
  authType: 'USER',
  platformUserId: true,
  userId: 'USR_SELECTOR',
  issuer: 'issuer',
  subject: 'selector',
  roles: ['ORGANIZATION_ADMIN'],
};
const steps = [
  {
    stepOrder: 1,
    authorityOrganizationId: organizationId,
    role: 'ORGANIZATION_ADMIN' as const,
    label: 'بررسی سفارش',
  },
];
const preview: ApprovalRequestPreview = {
  terms: {
    organizationId,
    rfqId: 'RFQ_' + '2'.repeat(26),
    quotationId: 'QOT_' + '3'.repeat(26),
    supplierOrganizationId: 'ORG_' + '4'.repeat(26),
    revision: 1,
    rfqVersion: 6,
    matrixDigest: 'a'.repeat(64),
    quantity: 3,
    unitPriceMinor: '9007199254740993',
    amountMinor: '27021597764222979',
    rank: 1,
    tied: false,
    justification: null,
  },
  policy: {
    organizationId,
    workflowKey: WORKFLOW,
    policyId: 'POP_' + '5'.repeat(26),
    policyVersion: 2,
    hierarchyVersion: 1,
    steps,
  },
  steps,
};

function fixture() {
  const read = jest.fn().mockResolvedValue([]);
  const insert = jest.fn().mockResolvedValue(1);
  const tx = { $queryRaw: read, $executeRaw: insert } as unknown as ExtendedPrismaClient;
  const enqueueAudit = jest.fn().mockResolvedValue(undefined);
  const clock = { now: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00Z')) };
  const submit = (replay?: Parameters<typeof recordApprovalRequest>[3], actor = buyer) =>
    runWithContext(actor, () =>
      recordApprovalRequest(tx, preview, { clock, enqueueAudit }, replay),
    );
  return { read, insert, enqueueAudit, submit };
}

describe('purchase order approval storage boundary', () => {
  const live = { id: 'POA_' + '6'.repeat(26), matches: true };
  const stale = { status: 409, details: [{ code: 'APPROVAL_STALE' }] };

  it('refuses another active tenant even when the buyer is a member of both', async () => {
    const f = fixture();
    const other = 'ORG_' + '7'.repeat(26);
    await expect(
      f.submit(undefined, {
        ...buyer,
        organizationId: other,
        organizationIds: [organizationId, other],
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.enqueueAudit).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'ambiguous live rows', rows: [live, { ...live, id: 'POA_' + '7'.repeat(26) }] },
    { reason: 'invalid approval ID', rows: [{ ...live, id: 'POA_' + '8'.repeat(26) }] },
    { reason: 'unconfirmed match', rows: [{ ...live, matches: null }] },
  ])('refuses a receipt for $reason', async ({ rows }) => {
    const f = fixture();
    f.read.mockResolvedValue(rows);
    await expect(f.submit()).rejects.toMatchObject(stale);
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.enqueueAudit).not.toHaveBeenCalled();
  });

  it('requires the replay target to identify the same live row as the stored receipt', async () => {
    const f = fixture();
    f.read.mockResolvedValue([live]);
    const stored = { approvalId: live.id };
    await expect(f.submit({ stored, targetId: 'POA_' + '7'.repeat(26) })).rejects.toMatchObject(
      stale,
    );
    await expect(f.submit({ stored, targetId: live.id })).resolves.toStrictEqual(stored);
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.enqueueAudit).not.toHaveBeenCalled();
  });

  it.each([0, 2])('withholds the receipt and audit for an insert count of %i', async (count) => {
    const f = fixture();
    f.insert.mockResolvedValue(count);
    await expect(f.submit()).rejects.toMatchObject(stale);
    expect(f.enqueueAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['read', 'Could not read purchase order approval'],
    ['insert', 'Could not store purchase order approval'],
  ] as const)('keeps database details private on %s failure', async (action, message) => {
    const f = fixture();
    const { unitPriceMinor, amountMinor, quotationId } = preview.terms;
    const sensitive = [unitPriceMinor, amountMinor, quotationId];
    f[action].mockRejectedValue(new Error(sensitive.join(' ')));
    const result = f.submit();
    await expect(result).rejects.toMatchObject({ status: 500, message });
    await result.catch((error: unknown) => expectNotDisclosed(error, sensitive));
    expect(f.enqueueAudit).not.toHaveBeenCalled();
    if (action === 'read') expect(f.insert).not.toHaveBeenCalled();
  });
});
