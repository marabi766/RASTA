import { randomBytes } from 'node:crypto';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { canonicalize } from '@rasta/sealing';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { IdempotencyKey, Rfq, RfqCriterion, RfqInvitation } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { EnvKekProvider } from './key-provider';
import { RfqRepository } from './rfq.repository';
import { RfqService } from './rfq.service';
import type { RfqView } from './dto';

const organizationId = 'ORG-BUYER';
const userId = 'USR_ISSUER';
const supplier = 'ORG-SUPPLIER';
const roles = ['ORGANIZATION_ADMIN'];
const at = new Date('2026-10-22T08:00:00.000Z');
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: roles,
  PROCUREMENT_RFQ_MAX_INVITEES: 2,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30_000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 0,
  PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 1000,
  PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 0,
} as ProcurementEnv;

type Stored = Omit<IdempotencyKey, 'responseBody'> & {
  responseBody: { issuer: string; subject: string };
};
type Readback = (row: Stored, rfq: Rfq, keys: EnvKekProvider) => IdempotencyKey | null;

// Authenticate a different pair for this very RFQ so digest verification alone cannot pass.
function substitute(field: 'issuer' | 'subject'): Readback {
  return (row, rfq, keys) => {
    const body = { ...row.responseBody, [field]: keys.actorFingerprint(rfq, 'other') };
    const binding = canonicalize({
      organizationId,
      endpoint: row.endpoint,
      key: rfq.id,
      kekId: rfq.kekId,
      issuedAt: at.toISOString(),
      body,
    });
    const requestHash = keys.requestDigest({ organizationId, userId }, binding);
    return { ...row, responseBody: body, requestHash };
  };
}

function children<T>() {
  let rows: T[];
  return {
    createMany: ({ data }: { data: T[] }) => {
      rows = data;
    },
    findMany: () => rows,
  };
}

function fixture(readback: Readback) {
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const authenticate = jest.spyOn(keys, 'matchesRequestDigest');
  const window = {
    id: 'AGG_01J00000000000000000000001',
    organizationId,
    version: 1,
    status: 'READY',
    productId: 'PRD_01J00000000000000000000002',
    totalQuantity: 9n,
    demandIdsSha256: 'a'.repeat(64),
  };
  let rfq: Rfq;
  let stored: Stored;
  const create = jest.fn(({ data }: { data: Stored }) => {
    stored = structuredClone(data);
  });
  const findFirst = jest.fn(() => readback(stored, rfq, keys));
  const tx = {
    idempotencyKey: { create, findFirst },
    rfq: {
      create: ({ data }: { data: Rfq }) => {
        rfq = {
          ...data,
          version: 1,
          closedAt: null,
          closedBy: null,
          cancelledAt: null,
          cancelledBy: null,
          cancelReason: null,
          cancelReasonCode: null,
        };
      },
      findFirst: () => rfq,
    },
    rfqCriterion: children<RfqCriterion>(),
    rfqInvitation: children<RfqInvitation>(),
  };
  const prisma = {
    client: {},
    transaction: (work: (client: typeof tx) => Promise<RfqView>) => work(tx),
  };
  const issueRfq = jest.fn();
  const enqueue = jest.fn();
  const fence = { hold: jest.fn(), complete: jest.fn(async (_tx: unknown, view: RfqView) => view) };
  const asOf = at.toISOString();
  const service = new RfqService(
    ...([
      prisma,
      new RfqRepository(prisma as unknown as PrismaService),
      { findAggregation: () => window, lockWindow: () => window, issueRfq },
      new ProcurementAccess(env),
      { enqueue },
      { now: () => at },
      {},
      {
        fetchStanding: async () => ({
          organizationId: supplier,
          asOf,
          goodsSupplyApprovedAt: asOf,
          contractingApprovedAt: null,
          suspensions: [],
        }),
      },
      keys,
      env,
      { read: async () => ({ asOf, memberships: [{ organizationId, roles }] }) },
    ] as unknown as ConstructorParameters<typeof RfqService>),
  );
  const issue = (): Promise<RfqView> =>
    runWithContext(
      {
        requestId: 'req-test',
        correlationId: 'req-test-issue',
        startedAt: 0,
        authType: 'USER',
        userId,
        issuer: 'issuer',
        subject: 'subject',
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
      } as RequestContext,
      () =>
        service.issue(
          window.id,
          {
            expectedVersion: window.version,
            procurementNature: 'INQUIRY',
            quotationClosingAt: '2026-10-23T08:00:00.000Z',
            criteria: [
              {
                code: 'PRICE',
                label: 'Price',
                weightBp: 10000,
                scoringMethod: 'MANUAL_SCORE',
                maxScore: 100,
              },
            ],
            invitedSupplierOrganizationIds: [supplier],
          },
          fence,
        ),
    );
  return { issue, tx, create, findFirst, authenticate, issueRfq, enqueue, fence };
}

describe('RFQ issuer proof at issuance', () => {
  it.each<[string, Readback, boolean?]>([
    ['missing', () => null],
    ['foreign tenant', (row) => ({ ...row, organizationId: 'ORG-OTHER' })],
    ['foreign endpoint', (row) => ({ ...row, endpoint: 'internal:other' })],
    ['another RFQ', (row) => ({ ...row, key: 'RFQ_OTHER' })],
    ['incomplete', (row) => ({ ...row, state: 'IN_PROGRESS' })],
    ['wrong status', (row) => ({ ...row, responseStatus: 200 })],
    ['wrong issuance time', (row) => ({ ...row, createdAt: new Date(0) })],
    ['temporary', (row) => ({ ...row, expiresAt: at })],
    ['extra field', (row) => ({ ...row, responseBody: { ...row.responseBody, extra: true } })],
    ['altered digest', (row) => ({ ...row, requestHash: 'invalid' }), false],
    ['only subject matches', substitute('issuer'), true],
    ['only issuer matches', substitute('subject'), true],
  ])('aborts before transition or publication when %s', async (...[, readback, authentic]) => {
    const f = fixture(readback);
    await expect(f.issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.findFirst).toHaveBeenCalledTimes(1);
    if (authentic !== undefined) expect(f.authenticate).toHaveReturnedWith(authentic);
    expect(f.issueRfq).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  });

  it('authenticates the scoped proof before moving and publishing once', async () => {
    const f = fixture((row) => row);
    const receipt = await f.issue();
    expect(f.findFirst).toHaveBeenCalledWith({
      where: { organizationId, endpoint: 'internal:rfq-issuer:v1', key: receipt.id },
    });
    expect(f.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ eventName: 'RFQ_ISSUED', aggregateId: receipt.id, organizationId }),
    );
    const operations = [
      f.create,
      f.findFirst,
      f.authenticate,
      f.issueRfq,
      f.enqueue,
      f.fence.complete,
    ];
    for (const operation of operations) expect(operation).toHaveBeenCalledTimes(1);
    const order = operations.map((operation) => operation.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
