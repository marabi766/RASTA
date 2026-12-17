import { randomBytes, randomUUID } from 'node:crypto';
import { runWithContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import { loadProcurementEnv } from '../config/env';
import type { IdempotencyKey, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { freezeEvaluation } from '../rfq/evaluation-record';
import { EnvKekProvider } from '../rfq/key-provider';
import { writeOpeningProof } from '../rfq/opening-proof';
import { bindSelection, type SelectionBinding, type SelectionEvidence } from './selection';

const organizationId = 'ORG_' + '1'.repeat(26);
const rfqId = 'RFQ_' + '2'.repeat(26);
const openedAt = new Date('2031-02-01T12:00:00Z');
const rfq = {
  organizationId,
  id: rfqId,
  version: 4,
  status: 'EVALUATED',
  totalQuantity: 37,
  closedAt: openedAt,
  cancelledAt: null,
  updatedAt: new Date('2031-02-02T12:00:00Z'),
  kekId: 'v1',
  criteriaDigest: 'a'.repeat(64),
} as Rfq;
function bid(digit: string): SelectionEvidence['bids'][number] {
  return {
    organizationId,
    rfqId,
    id: 'QOT_' + digit.repeat(26),
    supplierOrganizationId: 'ORG_' + digit.repeat(26),
    revision: 2,
    contentCommitment: digit.repeat(64),
    status: 'SUBMITTED',
    withdrawnAt: null,
  };
}
const first = bid('3');
const second = bid('4');
const rejected = bid('5');
const withdrawn = { ...bid('6'), status: 'WITHDRAWN', withdrawnAt: openedAt };
const bids = [first, second, rejected, withdrawn];
const freezer = { userId: 'USR_FREEZER', issuer: 'issuer', subject: 'freezer' };
const scorer = { userId: 'USR_SCORER', issuer: 'issuer', subject: 'scorer' };
const buyer = {
  requestId: 'request',
  correlationId: 'correlation',
  startedAt: 0,
  authType: 'USER' as const,
  organizationId,
  organizationIds: [organizationId],
  roles: ['ORGANIZATION_ADMIN'],
  platformUserId: true,
  userId: 'USR_SELECTOR',
  issuer: 'issuer',
  subject: 'selector',
};
const choice = { expectedVersion: rfq.version, quotationId: first.id };
const membership = { organizationId, roles: buyer.roles };
const live = { asOf: rfq.updatedAt.toISOString(), memberships: [membership] };
const conflict = { status: 403, details: [{ code: 'CONFLICT_OF_INTEREST' }] };
const reasonRequired = { status: 422, details: [{ code: 'JUSTIFICATION_REQUIRED' }] };

async function fixture(tied = false) {
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const records: IdempotencyKey[] = [];
  const writer = {
    idempotencyKey: {
      create: async ({ data }: { data: IdempotencyKey }) => {
        records.push(data);
        return data;
      },
      createMany: async ({ data }: { data: IdempotencyKey[] }) => ({ count: data.length }),
    },
  } as unknown as ExtendedPrismaClient;
  const proposal = {
    rfqId,
    version: 2,
    proposedAt: openedAt.toISOString(),
    proposedBy: 'USR_PROPOSER',
    salt: randomUUID(),
    issuerHash: 'a'.repeat(64),
    subjectHash: 'b'.repeat(64),
    digest: 'proposal',
  };
  const fact = { eventId: randomUUID(), at: openedAt, sequence: 1n };
  await writeOpeningProof(
    writer,
    keys,
    {
      organizationId,
      rfqId,
      rfqVersion: 2,
      actorId: proposal.proposedBy,
      outcome: 'PROPOSED',
    },
    proposal,
    fact,
  );
  await writeOpeningProof(
    writer,
    keys,
    {
      organizationId,
      rfqId,
      rfqVersion: 3,
      actorId: 'USR_CONFIRMER',
      outcome: 'OPENED',
      proposedBy: proposal.proposedBy,
      quotationCount: 3,
    },
    proposal,
    { ...fact, eventId: randomUUID(), sequence: 2n },
    {
      snapshot: 'snapshot',
      proposed: { ...fact, requestHash: records[0]!.requestHash },
      closedAt: openedAt,
      bids,
    },
  );
  const matrixDigest = await freezeEvaluation(writer, keys, rfq, openedAt, freezer.userId, [
    { quotationId: first.id, totalScaled: '100', rank: 1, tied },
    { quotationId: second.id, totalScaled: tied ? '100' : '90', rank: tied ? 1 : 2, tied },
  ]);

  type Scope = Pick<IdempotencyKey, 'organizationId' | 'endpoint' | 'key'>;
  const findMany = jest.fn(({ where }: { where: Scope }) =>
    records.filter(
      (row) =>
        row.organizationId === where.organizationId &&
        row.endpoint === where.endpoint &&
        row.key === where.key,
    ),
  );
  const reader = {
    idempotencyKey: { findMany, findFirst: (query: { where: Scope }) => findMany(query)[0] },
  } as unknown as ExtendedPrismaClient;
  const evidence: SelectionEvidence = {
    bids,
    evaluators: [freezer, scorer],
    live,
  };
  const env = loadProcurementEnv({
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    DATABASE_URL: 'postgresql://u:p@localhost:5433/test',
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['procurement', 'rfq'] }),
  });
  const access = new ProcurementAccess(env);
  const clock = { now: async (): Promise<Date> => rfq.updatedAt };
  function select(
    command: unknown,
    options: {
      context?: Partial<typeof buyer>;
      evidence?: Partial<SelectionEvidence>;
      rfq?: Partial<Rfq>;
    } = {},
  ): Promise<SelectionBinding> {
    return runWithContext({ ...buyer, ...options.context }, () =>
      bindSelection(
        reader,
        { keys, env, access, clock },
        { ...rfq, ...options.rfq },
        { ...evidence, ...options.evidence },
        command,
      ),
    );
  }
  return { select, env, matrixDigest, findMany, receipt: records[2]! };
}

describe('ADR-070 selection', () => {
  it('binds only the chosen standing revision and whole RFQ quantity to the signed matrix', async () => {
    const f = await fixture();
    const result = await f.select(choice);
    expect(result).toStrictEqual({
      organizationId,
      rfqId,
      rfqVersion: rfq.version,
      matrixDigest: f.matrixDigest,
      quotationId: first.id,
      supplierOrganizationId: first.supplierOrganizationId,
      revision: first.revision,
      quantity: 37,
      rank: 1,
      tied: false,
      justification: null,
    });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it.each([true, false])(
    'requires a meaningful reason for a tied first or lower choice (tie=%s)',
    async (tied) => {
      const { select } = await fixture(tied);
      const command = { ...choice, quotationId: second.id };
      await expect(select(command)).rejects.toMatchObject(reasonRequired);
      for (const justification of [' \n\u200c ', '\u064e'])
        await expect(select({ ...command, justification })).rejects.toMatchObject(reasonRequired);
      await expect(
        select({ ...command, justification: '  زمان تحویل کوتاه‌تر  ' }),
      ).resolves.toMatchObject({
        quotationId: second.id,
        quantity: 37,
        rank: tied ? 1 : 2,
        tied,
        justification: 'زمان تحویل کوتاه‌تر',
      });
    },
  );

  it.each([
    { quantity: 1 },
    { quotations: [first.id, second.id] },
    { quotationId: [first.id, second.id] },
    { rank: 1 },
    { unitPriceMinor: '1' },
    { justification: 'الف'.repeat(1000) },
  ])('refuses split or invalid input %# before any receipt read', async (fields) => {
    const f = await fixture();
    await expect(f.select({ ...choice, ...fields })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(f.findMany).not.toHaveBeenCalled();
  });

  it('hides foreign RFQs and foreign quotation evidence before any receipt read', async () => {
    const f = await fixture();
    await expect(
      f.select({}, { context: { organizationId: first.supplierOrganizationId } }),
    ).rejects.toMatchObject({ status: 404 });
    for (const foreign of [
      { organizationId: second.supplierOrganizationId },
      { rfqId: 'RFQ_' + '8'.repeat(26) },
    ]) {
      await expect(
        f.select(choice, { evidence: { bids: [{ ...first, ...foreign }] } }),
      ).rejects.toMatchObject({ status: 404 });
    }
    expect(f.findMany).not.toHaveBeenCalled();
    await expect(f.select({ ...choice, quotationId: bid('9').id })).rejects.toMatchObject({
      status: 404,
    });
  });

  it.each([rejected, withdrawn])('rejects an unranked bid even with reasons %#', async (bid) => {
    const { select } = await fixture();
    await expect(
      select({ ...choice, quotationId: bid.id, justification: 'دلیل' }),
    ).rejects.toMatchObject({
      status: 422,
      details: [{ code: 'QUOTATION_NOT_QUALIFIED' }],
    });
  });

  it('rejects the freezer, scorer aliases and missing or ambiguous evaluator evidence', async () => {
    const { select, env } = await fixture();
    for (const context of [freezer, scorer, { subject: scorer.subject }])
      await expect(select(choice, { context })).rejects.toMatchObject(conflict);
    for (const evaluators of [[], [scorer], [freezer, { ...scorer, issuer: null }]])
      await expect(select(choice, { evidence: { evaluators } })).rejects.toMatchObject(conflict);
    env.PROCUREMENT_COI_RULES = [];
    await expect(select(choice, { context: freezer })).resolves.toMatchObject({
      quotationId: first.id,
    });
  });

  it('blocks token and live bidder conflicts including withdrawals regardless of evaluator policy', async () => {
    const { select, env } = await fixture();
    env.PROCUREMENT_COI_RULES = [];
    await expect(
      select(choice, {
        context: { organizationIds: [organizationId, rejected.supplierOrganizationId] },
      }),
    ).rejects.toMatchObject(conflict);
    await expect(
      select(choice, {
        evidence: {
          live: {
            ...live,
            memberships: [
              membership,
              { organizationId: withdrawn.supplierOrganizationId, roles: [] },
            ],
          },
        },
      }),
    ).rejects.toMatchObject(conflict);
  });

  it('checks both token and fresh buyer roles before reading receipts', async () => {
    const { select, findMany } = await fixture();
    for (const roles of [
      [],
      ...['SYSTEM_ADMIN', 'AUDITOR', 'SUPPLIER'].map((role) => [...buyer.roles, role]),
    ]) {
      await expect(select(choice, { context: { roles } })).rejects.toMatchObject({ status: 403 });
      await expect(
        select(choice, {
          evidence: { live: { ...live, memberships: [{ organizationId, roles }] } },
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      select(choice, { evidence: { live: { ...live, memberships: [] } } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      select(choice, { evidence: { live: { ...live, asOf: openedAt.toISOString() } } }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses stale, cancelled or unfinished RFQs and non-platform callers', async () => {
    const { select } = await fixture();
    await expect(select({ ...choice, expectedVersion: 3 })).rejects.toMatchObject({
      code: 'OPTIMISTIC_LOCK_FAILED',
    });
    for (const change of [
      { status: 'EVALUATING' },
      { cancelledAt: openedAt },
      { totalQuantity: 0 },
    ])
      await expect(select(choice, { rfq: change })).rejects.toMatchObject({ status: 409 });
    await expect(select(choice, { context: { platformUserId: false } })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('refuses changed revisions, missing withdrawals and tampered evaluation receipts', async () => {
    const { select, receipt } = await fixture();
    for (const changed of [
      [{ ...first, revision: 3 }, second, rejected, withdrawn],
      bids.slice(0, -1),
    ])
      await expect(select(choice, { evidence: { bids: changed } })).rejects.toMatchObject({
        status: 409,
      });
    receipt.requestHash = 'tampered';
    await expect(select(choice)).rejects.toThrow('Invalid frozen evaluation');
  });
});
