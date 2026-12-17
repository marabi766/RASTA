import { randomBytes } from 'node:crypto';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { Rfq } from '../generated/prisma';
import { criteriaDigest, rfqViewSchema, type IssueRfqDto, type RfqView } from './dto';
import { EnvKekProvider } from './key-provider';
import { closeProof } from './replay';
import { RfqService } from './rfq.service';

const buyer = 'ORG_BUYER';
const issuer = 'USR_ISSUER';
const canceller = 'USR_CANCELLER';
const actors = { issue: issuer, cancel: canceller, close: 'USR_CLOSER' };
const roles = ['ORGANIZATION_ADMIN'];
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: roles,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30_000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 0,
} as ProcurementEnv;
const issue: IssueRfqDto = {
  expectedVersion: 4,
  procurementNature: 'INQUIRY',
  quotationClosingAt: '2030-01-02T00:00:00.000Z',
  criteria: [
    { code: 'PRICE', label: 'قیمت', weightBp: 10000, scoringMethod: 'MANUAL_SCORE', maxScore: 100 },
  ],
  invitedSupplierOrganizationIds: ['ORG_INVITED'],
};
const cancel = { expectedVersion: 2, reasonCode: 'BUYER_REQUEST', reason: 'private buyer note' };
const published = rfqViewSchema.parse({
  id: 'RFQ_TEST',
  organizationId: buyer,
  aggregationId: 'AGG_TEST',
  productId: 'PRD_TEST',
  totalQuantity: 12,
  procurementNature: issue.procurementNature,
  quotationClosingAt: issue.quotationClosingAt,
  criteria: issue.criteria,
  criteriaDigest: criteriaDigest(issue.criteria),
  invitedSupplierOrganizationIds: issue.invitedSupplierOrganizationIds,
  issuedAt: '2030-01-01T00:00:00.000Z',
  status: 'PUBLISHED',
  version: 1,
  closedAt: null,
  cancelledAt: null,
  cancelReasonCode: null,
  cancelReason: null,
});
const closed = rfqViewSchema.parse({
  ...published,
  status: 'CLOSED',
  version: 2,
  closedAt: issue.quotationClosingAt,
});
const cancelledAt = '2030-01-03T00:00:00.000Z';
const cancelled = rfqViewSchema.parse({
  ...closed,
  status: 'CANCELLED',
  version: 3,
  cancelledAt,
  cancelReasonCode: cancel.reasonCode,
  cancelReason: cancel.reason,
});

function fixture(cancelledBy: Rfq['cancelledBy'] = canceller) {
  const row = {
    ...cancelled,
    criteriaCount: issue.criteria.length,
    invitationCount: issue.invitedSupplierOrganizationIds.length,
    issuedAt: new Date(published.issuedAt),
    issuedBy: issuer,
    quotationClosingAt: new Date(issue.quotationClosingAt),
    closedAt: new Date(issue.quotationClosingAt),
    closedBy: null,
    cancelledAt: new Date(cancelledAt),
    cancelledBy: canceller,
  };
  const scope = { organizationId: buyer, rfqId: row.id };
  const locked = { ...row, cancelledBy };
  const write = jest.fn();
  const enqueue = jest.fn();
  const demands = {
    findAggregation: async () => ({
      id: published.aggregationId,
      organizationId: buyer,
      rfqId: row.id,
      status: 'RFQ_ISSUED',
      version: issue.expectedVersion + 1,
    }),
    issueRfq: write,
  };
  const repository = {
    findRfq: async () => row,
    lockRfq: async () => locked,
    bidderIds: jest.fn(async () => new Set<string>()),
    buyerRecord: async (rfq: Rfq) => ({
      rfq,
      criteria: issue.criteria.map((criterion, index) => ({
        ...scope,
        position: index + 1,
        ...criterion,
      })),
      invitations: issue.invitedSupplierOrganizationIds.map((supplierOrganizationId) => ({
        ...scope,
        supplierOrganizationId,
        invitedAt: row.issuedAt,
      })),
    }),
    insertRfq: write,
    moveRfq: write,
  };
  const memberships = {
    read: jest.fn(async () => ({
      asOf: cancelledAt,
      memberships: [{ organizationId: buyer, roles }],
    })),
  };
  const prisma = {
    client: {},
    transaction: async (work: (tx: object) => Promise<unknown>) => work({}),
  };
  const keys = new EnvKekProvider(`test:${randomBytes(32).toString('base64')}`, 'test');
  const service = new RfqService(
    ...([
      prisma,
      repository,
      demands,
      new ProcurementAccess(env),
      { enqueue },
      { now: async () => new Date(cancelledAt) },
      { close: write },
      {},
      keys,
      env,
      memberships,
    ] as unknown as ConstructorParameters<typeof RfqService>),
  );
  const replay = (
    command: 'issue' | 'cancel' | 'close',
    organizationId = buyer,
  ): Promise<RfqView> => {
    const userId = actors[command];
    return runWithContext(
      {
        requestId: 'req-test',
        correlationId: 'req-test-replay',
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
      async () => {
        if (command === 'issue') return service.replayIssue(row.aggregationId, issue, published);
        if (command === 'cancel')
          return service.replayCommand(row.id, { command, dto: cancel }, cancelled);
        const key = 'sample-close-retry';
        const proof = closeProof(keys, key, userId, closed);
        return service.replayCommand(row.id, { command, key, proof }, closed);
      },
    );
  };
  return { row, locked, memberships, enqueue, write, replay };
}

describe.each(['issue', 'cancel'] as const)('RFQ %s replay', (command) => {
  it('refuses substituted actor evidence with an otherwise exact receipt', async () => {
    const { row, locked, replay, memberships, write, enqueue } = fixture();
    // Keep the pre-lock read valid: only the locked cancellation is authoritative.
    if (command === 'issue') row.issuedBy = canceller;
    else locked.cancelledBy = issuer;
    await expect(replay(command)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'RFQ response is inconsistent',
      clientSafe: false,
    });
    expect(memberships.read).toHaveBeenCalledWith(actors[command]);
    expect(write).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('audits revoked live access before checking actor evidence', async () => {
    const { row, locked, replay, memberships, write, enqueue } = fixture();
    row.issuedBy = canceller;
    locked.cancelledBy = issuer;
    memberships.read.mockResolvedValue({ asOf: cancelledAt, memberships: [] });
    await expect(replay(command)).rejects.toMatchObject({ status: 403 });
    expect(write).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventName: command === 'issue' ? 'RFQ_BUYER_ACCESS_DENIED' : 'RFQ_CANCELLATION_DENIED',
      }),
    );
  });

  it('hides another organization’s RFQ before checking memberships', async () => {
    const { replay, memberships, write, enqueue } = fixture();
    await expect(replay(command, 'ORG_OTHER')).rejects.toMatchObject({ status: 404 });
    expect(memberships.read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

it('refuses a cancellation without a persisted actor even if the pre-lock actor matches', async () => {
  const { replay, write, enqueue } = fixture(null);
  await expect(replay('cancel')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(write).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

it('returns each original buyer receipt after cancellation without repeating effects', async () => {
  const { replay, write, enqueue } = fixture();
  await expect(replay('issue')).resolves.toStrictEqual(published);
  await expect(replay('close')).resolves.toStrictEqual(closed);
  await expect(replay('cancel')).resolves.toStrictEqual(cancelled);
  expect(write).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});
