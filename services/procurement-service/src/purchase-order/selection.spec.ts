import { randomBytes, randomUUID } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RastaError,
  RequestContextMiddleware,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import http from 'supertest';
import { BUYER_APPROVAL_DEPENDENCIES, PurchaseOrderController } from './purchase-order.controller';
import { Test } from '@nestjs/testing';
import { expectNotDisclosed } from '@rasta/testing';
import { PolicyRepository } from '../policy/policy.repository';
import { PurchaseOrderPolicies } from '../policy/policy.service';
import { OpeningMemberships } from '../rfq/opening-memberships.client';
import { RfqQualificationService } from '../rfq/qualification.service';
import { RfqEvidenceClient } from '../rfq/rfq-evidence.client';
import { RfqRepository } from '../rfq/rfq.repository';
import { DatabaseClock } from '../shared/clock';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import { approvalPreviewSchema } from './approval-preview';
import { ProcurementAccess } from '../access/access';
import { loadProcurementEnv } from '../config/env';
import type { IdempotencyKey, Rfq } from '../generated/prisma';
import {
  completedTargetToken,
  hashRequest,
  IdempotencyStore,
  idempotentRequest,
} from '../shared/idempotency';
import { type ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { criteriaDigest, type Criterion } from '../rfq/dto';
import { readQualification, recordQualification } from '../rfq/qualification-record';
import { initializeScoring, inspectEvaluation, recordScoring } from '../rfq/scoring-record';
import { freezeEvaluation } from '../rfq/evaluation-record';
import { EnvKekProvider } from '../rfq/key-provider';
import { type openingBids, writeOpeningProof } from '../rfq/opening-proof';
import { SUPPLIER_SERVICE, type StandingOfOrganization } from '../rfq/supplier-standing.client';
import { bindSelection, type SelectionBinding, type SelectionEvidence } from './selection';
import { EventPublisher } from '../events/publisher';
import type * as QuotationOpening from '../quotation/opening';
import { lockOpeningRows, openingSnapshot, verifyEnvelopes } from '../quotation/opening';
import { checkReceipts, assertLocalReceipts } from '../quotation/receipt-check';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ApprovalTerms } from './approval-terms';
import {
  requestBuyerApproval,
  withBuyerApprovalRequestPreview,
  type ApprovalRequestPreview,
  withBuyerApprovalTerms,
  withBuyerSelection,
} from './selection-command';

jest.mock('../quotation/opening', () => ({
  ...jest.requireActual<typeof QuotationOpening>('../quotation/opening'),
  lockOpeningRows: jest.fn(),
  openingSnapshot: jest.fn(),
  verifyEnvelopes: jest.fn(),
}));
jest.mock('../quotation/receipt-check', () => ({
  checkReceipts: jest.fn(),
  assertLocalReceipts: jest.fn(),
}));

const organizationId = 'ORG_' + '1'.repeat(26);
const rfqId = 'RFQ_' + '2'.repeat(26);
const openedAt = new Date('2031-02-01T12:00:00Z');
const criteria: Criterion[] = [
  { code: 'fit', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 10000, maxScore: 10 },
];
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
  criteriaDigest: criteriaDigest(criteria),
  criteriaCount: criteria.length,
} as Rfq;
function bid(digit: string): Awaited<ReturnType<typeof openingBids>>[number] {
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
const qualifier = { userId: 'USR_QUALIFIER', subject: 'qualifier' };
const disqualifier = { userId: 'USR_REJECT', subject: 'reject' };
const recused = { userId: 'USR_RECUSED', subject: 'recused' };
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

type Filter = string | { in: string[] };
type Query = { where: { organizationId: string; endpoint: Filter; key?: Filter } };

function matches(filter: Filter, value: string): boolean {
  return typeof filter === 'string' ? filter === value : filter.in.includes(value);
}

// Keep the signed evidence produced by the real writers. Matrix reads get no write methods.
function evidenceStore() {
  const rows: IdempotencyKey[] = [];
  const findMany = jest.fn(async ({ where }: Query): Promise<IdempotencyKey[]> => {
    expect(where.organizationId).toBe(rfq.organizationId);
    return rows.filter(
      (row) =>
        row.organizationId === where.organizationId &&
        matches(where.endpoint, row.endpoint) &&
        (where.key === undefined || matches(where.key, row.key)),
    );
  });
  const reader = {
    quotation: { findMany: jest.fn().mockResolvedValue(bids) },
    rfqCriterion: {
      findMany: async ({ where }: { where: unknown }) => {
        expect(where).toEqual({ organizationId: rfq.organizationId, rfqId: rfq.id });
        return criteria;
      },
    },
    idempotencyKey: { findMany },
  };
  const writer = {
    ...reader,
    idempotencyKey: {
      findMany,
      findFirst: async (query: Query) => (await findMany(query))[0] ?? null,
      createMany: async ({ data }: { data: IdempotencyKey[] }) => {
        rows.push(...data);
        return { count: data.length };
      },
      create: jest.fn(
        async ({ data }: { data: IdempotencyKey }): Promise<IdempotencyKey | null> => {
          rows.push(data);
          return { ...data };
        },
      ),
      updateMany: async ({
        where,
        data,
      }: {
        where: Pick<
          IdempotencyKey,
          'organizationId' | 'endpoint' | 'key' | 'requestHash' | 'state'
        >;
        data: Pick<IdempotencyKey, 'requestHash' | 'responseBody'>;
      }) => {
        const heads = (await findMany({ where })).filter(
          (row) => row.requestHash === where.requestHash && row.state === where.state,
        );
        for (const head of heads) Object.assign(head, data);
        return { count: heads.length };
      },
    },
  };
  return {
    records: rows,
    writer: writer as unknown as ExtendedPrismaClient,
    findMany,
    readBids: reader.quotation.findMany,
  };
}
async function fixture(tied = false) {
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const { records, writer, findMany, readBids } = evidenceStore();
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
  const opening = { ...rfq, version: 3, status: 'EVALUATING', updatedAt: openedAt };
  const standing = [first, second, rejected];
  for (const item of standing) {
    const state = await readQualification(writer, keys, opening, item);
    if (state.decision) throw Error('Expected pending bid');
    const quotationId = item.id;
    const actor = item === rejected ? disqualifier : qualifier;
    const actorId = actor.userId;
    await runWithContext({ ...buyer, ...actor }, () =>
      recordQualification(
        writer,
        keys,
        opening,
        item,
        {
          actorId,
          command:
            item === rejected
              ? { kind: 'QUALIFICATION', quotationId, qualified: false, reasonCode: 'OTHER' }
              : { kind: 'QUALIFICATION', quotationId, qualified: true },
          eligibleAsOf: item === rejected ? null : openedAt.toISOString(),
        },
        openedAt,
        state.pendingHash,
      ),
    );
    if (item === rejected) continue;
    await initializeScoring(writer, keys, opening, item, { actorId, at: openedAt });
    await runWithContext({ ...buyer, ...scorer }, () =>
      recordScoring(
        writer,
        keys,
        opening,
        item,
        {
          kind: 'SCORE',
          quotationId,
          criterionCode: 'fit',
          scoreScaled: item === first || tied ? 100 : 90,
        },
        async () => openedAt,
      ),
    );
  }
  const priorHead = {
    ...records.find((r) => r.key === second.id && r.endpoint.includes('scoring-head'))!,
  };
  await runWithContext({ ...buyer, ...recused }, () =>
    recordScoring(
      writer,
      keys,
      opening,
      second,
      { kind: 'RECUSAL', quotationId: second.id, reasonCode: 'OTHER' },
      async () => openedAt,
    ),
  );
  const recusal = records.at(-1)!;
  const matrixDigest = await runWithContext({ ...buyer, ...freezer }, async () => {
    const { matrix, evidenceDigest } = await inspectEvaluation(writer, keys, opening, standing);
    return freezeEvaluation(
      writer,
      keys,
      rfq,
      openedAt,
      freezer.userId,
      matrix.rows,
      evidenceDigest,
    );
  });
  findMany.mockClear();
  const evidence: SelectionEvidence = { live };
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
      bids?: typeof bids;
      rfq?: Partial<Rfq>;
    } = {},
  ): Promise<SelectionBinding> {
    readBids.mockResolvedValue(options.bids ?? bids);
    return runWithContext({ ...buyer, ...options.context }, () =>
      bindSelection(
        writer,
        {
          keys,
          env,
          access,
          clock,
          repository: {
            lockRfq: async (tx, org, id) => {
              expect(tx).toBe(writer);
              expect(id).toBe(rfqId);
              return org === organizationId ? { ...rfq, ...options.rfq } : null;
            },
          },
        },
        rfqId,
        { ...evidence, ...options.evidence },
        command,
      ),
    );
  }
  return {
    select,
    writer,
    keys,
    access,
    clock,
    env,
    matrixDigest,
    findMany,
    receipt: records.at(-1)!,
    records,
    priorHead,
    recusal,
  };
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
    { evaluators: [] },
    { evaluatorIds: [] },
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
      await expect(f.select(choice, { bids: [{ ...first, ...foreign }] })).rejects.toMatchObject({
        status: 404,
      });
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
    for (const context of [
      freezer,
      scorer,
      qualifier,
      disqualifier,
      recused,
      { subject: scorer.subject },
      { subject: recused.subject },
      { subject: freezer.userId },
      { userId: qualifier.subject },
      { issuer: 'other' },
      { subject: '' },
    ])
      await expect(select(choice, { context })).rejects.toMatchObject(conflict);
    env.PROCUREMENT_COI_RULES = [];
    await expect(select(choice, { context: freezer })).resolves.toMatchObject({
      quotationId: first.id,
    });
  });

  it.each(['qualification:v1', 'evaluation:v1'])(
    'rejects an altered signed identity on %s',
    async (endpoint) => {
      const { select, records } = await fixture();
      const record = records.find(
        (r) =>
          r.endpoint.includes(endpoint) && (endpoint === 'evaluation:v1' || r.key === rejected.id),
      )!;
      const body = record.responseBody as { identity: { subject: string } };
      body.identity.subject = '0'.repeat(64);
      await expect(select(choice)).rejects.toThrow(
        /Invalid (qualification record|frozen evaluation)/,
      );
    },
  );

  it('rejects missing evidence and a rollback to a valid pre-recusal head with identical ranks', async () => {
    const { select, records, priorHead, recusal } = await fixture();
    records.splice(records.indexOf(recusal), 1);
    await expect(select(choice)).rejects.toThrow('Invalid scoring history');
    Object.assign(
      records.find((r) => r.endpoint === priorHead.endpoint && r.key === priorHead.key)!,
      priorHead,
    );
    await expect(select(choice)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects a missing qualification even on a different disqualified quotation', async () => {
    const { select, records } = await fixture();
    records.splice(
      records.findIndex((r) => r.key === rejected.id && r.endpoint.includes('qualification:v1')),
      1,
    );
    await expect(select(choice)).rejects.toThrow();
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
      await expect(select(choice, { bids: changed })).rejects.toMatchObject({
        status: 409,
      });
    receipt.requestHash = 'tampered';
    await expect(select(choice)).rejects.toThrow('Invalid frozen evaluation');
  });
});

function eligible(supplier: string): StandingOfOrganization {
  return {
    organizationId: supplier,
    asOf: live.asOf,
    goodsSupplyApprovedAt: openedAt.toISOString(),
    contractingApprovedAt: null,
    suspensions: [],
  };
}

async function commandFixture() {
  const { writer, keys, env, access, clock, findMany, matrixDigest } = await fixture();
  const read = jest.fn(async (_userId: string): Promise<SelectionEvidence['live']> => live);
  const findRfq = jest.fn(async (_id: string): Promise<Rfq | null> => rfq);
  const lockRfq = jest.fn(
    async (tx: ExtendedPrismaClient, org: string, id: string): Promise<Rfq | null> => {
      expect(tx).toBe(writer);
      expect([org, id]).toEqual([organizationId, rfqId]);
      return rfq;
    },
  );
  let active = false;
  const fetchStanding = jest.fn(async (supplier: string) => {
    expect(active).toBe(false);
    return eligible(supplier);
  });
  const lookup = jest.fn(
    async ({ where }: { where: { id: string; organizationId: string; rfqId: string } }) =>
      bids.find(
        (bid) =>
          bid.id === where.id &&
          bid.organizationId === where.organizationId &&
          bid.rfqId === where.rfqId &&
          !bid.withdrawnAt,
      ) ?? null,
  );
  const receipt = jest.fn(async (): Promise<{ receipt: string } | null> => ({
    receipt: 'a'.repeat(64),
  }));
  const lockedReceipt = jest.fn(async (): Promise<{ receipt: string } | null> => {
    expect(active).toBe(true);
    return { receipt: 'a'.repeat(64) };
  });
  Object.assign(writer, { quotationReceipt: { findFirst: lockedReceipt } });
  const prisma = {
    client: {
      quotation: { findFirst: lookup },
      quotationReceipt: { findFirst: receipt },
    } as unknown as ExtendedPrismaClient,
    async transaction<T>(work: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> {
      active = true;
      try {
        return await work(writer);
      } finally {
        active = false;
      }
    },
  };
  const consume = jest.fn(async (tx: ExtendedPrismaClient, binding: SelectionBinding) => {
    expect(active).toBe(true);
    expect(tx).toBe(writer);
    return binding;
  });
  const deps = {
    prisma,
    keys,
    env,
    access,
    clock,
    memberships: { read },
    standing: { fetchStanding },
    repository: { findRfq, lockRfq },
  };
  function execute(
    command: unknown = choice,
    context: Partial<typeof buyer> = {},
    id = rfqId,
  ): Promise<SelectionBinding> {
    return runWithContext({ ...buyer, ...context }, () =>
      withBuyerSelection(deps, id, command, consume),
    );
  }
  return {
    deps,
    writer,
    execute,
    consume,
    read,
    findRfq,
    lockRfq,
    findMany,
    env,
    matrixDigest,
    clock,
    fetchStanding,
    lookup,
    receipt,
    lockedReceipt,
  };
}

describe('buyer selection command', () => {
  const reader = ['PROCUREMENT_USER'];
  const otherOrg = 'ORG_' + '7'.repeat(26);
  const forbidden = { status: 403 };

  it('uses the signed actor, passes only the locked binding and rechecks revocation on retry', async () => {
    const f = await commandFixture();
    const selected = await f.execute();
    expect(selected).toMatchObject({
      organizationId,
      rfqId,
      quotationId: first.id,
      matrixDigest: f.matrixDigest,
      rank: 1,
    });
    expect(selected).not.toHaveProperty('unitPriceMinor');
    expect(selected).not.toHaveProperty('amountMinor');
    expect(selected).not.toHaveProperty('standing');
    expect(selected).not.toHaveProperty('receipt');
    expect(f.lookup).toHaveBeenCalledWith({
      where: { organizationId, rfqId, id: first.id, status: 'SUBMITTED', withdrawnAt: null },
      select: { supplierOrganizationId: true, revision: true, contentCommitment: true },
    });
    for (const read of [f.receipt, f.lockedReceipt])
      expect(read).toHaveBeenCalledWith({
        where: {
          organizationId,
          rfqId,
          quotationId: first.id,
          revision: first.revision,
          contentCommitment: first.contentCommitment,
        },
        select: { receipt: true },
      });
    expect(f.fetchStanding).toHaveBeenCalledWith(first.supplierOrganizationId);
    expect(f.fetchStanding.mock.invocationCallOrder[0]).toBeLessThan(
      f.lockRfq.mock.invocationCallOrder[0]!,
    );
    expect(f.read).toHaveBeenCalledWith(buyer.userId);
    f.read.mockResolvedValueOnce({
      ...live,
      memberships: [
        { organizationId: otherOrg, roles: buyer.roles },
        { organizationId, roles: reader },
      ],
    });
    await expect(f.execute()).rejects.toMatchObject(forbidden);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.fetchStanding).toHaveBeenCalledTimes(1);
    expect(f.lockRfq).toHaveBeenCalledTimes(1);
    expect(f.consume).toHaveBeenCalledTimes(1);
  });

  it('refuses suspension or lost goods approval on retry without disclosing the reason', async () => {
    const f = await commandFixture();
    const approved = eligible(first.supplierOrganizationId);
    f.fetchStanding
      .mockResolvedValueOnce({
        ...approved,
        suspensions: [{ suspensionId: 'hold', suspendedAt: live.asOf, reinstatedAt: null }],
      })
      .mockResolvedValueOnce({ ...approved, goodsSupplyApprovedAt: null });
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(f.execute()).rejects.toMatchObject({
        status: 422,
        code: 'BUSINESS_RULE_VIOLATION',
        details: [
          { path: 'purchaseOrder', code: 'WINNER_NOT_ELIGIBLE', message: 'Winner is not eligible' },
        ],
      });
    expect(f.fetchStanding).toHaveBeenCalledTimes(2);
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('fails closed on supplier outages, timeouts, mismatched and incoherent evidence', async () => {
    const f = await commandFixture();
    f.fetchStanding
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(RastaError.upstreamTimeout(SUPPLIER_SERVICE, 1000))
      .mockResolvedValueOnce(eligible(otherOrg))
      .mockResolvedValueOnce({ ...eligible(first.supplierOrganizationId), asOf: 'invalid' });
    await expect(f.execute()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    await expect(f.execute()).rejects.toMatchObject({ status: 504, code: 'UPSTREAM_TIMEOUT' });
    await expect(f.execute()).rejects.toMatchObject({ status: 503 });
    await expect(f.execute()).rejects.toMatchObject({ status: 503 });
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('does not disclose a standing failure to a conflicted evaluator', async () => {
    const f = await commandFixture();
    f.fetchStanding.mockRejectedValueOnce(new Error('offline'));
    await expect(f.execute(choice, scorer)).rejects.toMatchObject(conflict);
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('rejects standing that expires while waiting for the RFQ lock', async () => {
    const f = await commandFixture();
    const asOf = new Date(rfq.updatedAt.getTime() - f.env.PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS);
    f.fetchStanding.mockResolvedValueOnce({
      ...eligible(first.supplierOrganizationId),
      asOf: asOf.toISOString(),
    });
    f.lockRfq.mockImplementationOnce(async () => {
      jest.spyOn(f.clock, 'now').mockResolvedValue(new Date(rfq.updatedAt.getTime() + 1));
      return rfq;
    });
    await expect(f.execute()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('skips the supplier read for an unknown quotation or missing local evidence', async () => {
    const f = await commandFixture();
    await expect(f.execute({ ...choice, quotationId: bid('9').id })).rejects.toMatchObject({
      status: 404,
    });
    f.receipt.mockResolvedValueOnce(null);
    await expect(f.execute()).rejects.toMatchObject({
      status: 409,
      details: [{ code: 'PURCHASE_ORDER_INPUT_CHANGED' }],
    });
    expect(f.fetchStanding).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('never hands changed selection evidence to the consumer', async () => {
    const f = await commandFixture();
    const changed = { status: 409, details: [{ code: 'PURCHASE_ORDER_INPUT_CHANGED' }] };
    f.lockRfq.mockResolvedValueOnce({ ...rfq, version: rfq.version + 1 });
    await expect(f.execute()).rejects.toMatchObject(changed);
    f.lookup.mockResolvedValueOnce({
      ...first,
      supplierOrganizationId: second.supplierOrganizationId,
    });
    await expect(f.execute()).rejects.toMatchObject(changed);
    f.lookup.mockResolvedValueOnce({ ...first, revision: first.revision - 1 });
    await expect(f.execute()).rejects.toMatchObject(changed);
    f.lockedReceipt.mockResolvedValueOnce({ receipt: 'b'.repeat(64) }).mockResolvedValueOnce(null);
    await expect(f.execute()).rejects.toMatchObject(changed);
    await expect(f.execute()).rejects.toMatchObject(changed);
    expect(f.fetchStanding).toHaveBeenCalledTimes(5);
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('denies a reader, mixed supplier and unverified user before resolving memberships', async () => {
    const f = await commandFixture();
    for (const context of [
      { roles: reader },
      { roles: [...buyer.roles, 'SUPPLIER'] },
      { platformUserId: false },
    ])
      await expect(f.execute(choice, context)).rejects.toMatchObject(forbidden);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.fetchStanding).not.toHaveBeenCalled();
    expect(f.lockRfq).not.toHaveBeenCalled();
  });

  it('hides foreign RFQs before checking roles and rechecks ownership under lock', async () => {
    const f = await commandFixture();
    await expect(
      f.execute(choice, { organizationId: otherOrg, organizationIds: [otherOrg], roles: reader }),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.lookup).not.toHaveBeenCalled();
    f.lockRfq.mockResolvedValueOnce({ ...rfq, organizationId: otherOrg });
    await expect(f.execute()).rejects.toMatchObject({ status: 404 });
    expect(f.findMany).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('fails closed on absent, mixed, unavailable or expired live authority', async () => {
    const f = await commandFixture();
    for (const memberships of [
      [],
      [{ organizationId: otherOrg, roles: buyer.roles }],
      [{ organizationId, roles: [...buyer.roles, 'SUPPLIER'] }],
    ]) {
      f.read.mockResolvedValueOnce({ ...live, memberships });
      await expect(f.execute()).rejects.toMatchObject(forbidden);
    }
    f.read.mockRejectedValueOnce(new Error('offline'));
    await expect(f.execute()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.lockRfq).not.toHaveBeenCalled();
    expect(f.fetchStanding).not.toHaveBeenCalled();
    f.lockRfq.mockImplementationOnce(async () => {
      jest
        .spyOn(f.clock, 'now')
        .mockResolvedValueOnce(rfq.updatedAt)
        .mockResolvedValueOnce(
          new Date(rfq.updatedAt.getTime() + f.env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1),
        );
      return rfq;
    });
    await expect(f.execute()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.findMany).toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('rejects forged evidence, evaluator identities, and supplier memberships', async () => {
    const f = await commandFixture();
    await expect(f.execute({ ...choice, live, userId: buyer.userId })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(f.execute(choice, scorer)).rejects.toMatchObject(conflict);
    f.read.mockResolvedValueOnce({
      ...live,
      memberships: [
        membership,
        { organizationId: withdrawn.supplierOrganizationId, roles: reader },
      ],
    });
    await expect(f.execute()).rejects.toMatchObject(conflict);
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('requires justification for the non-leading choice and preserves that choice', async () => {
    const f = await commandFixture();
    const lower = { ...choice, quotationId: second.id };
    await expect(f.execute(lower)).rejects.toMatchObject(reasonRequired);
    expect(f.consume).not.toHaveBeenCalled();
    const justification = 'زمان تحویل کوتاه‌تر';
    await expect(f.execute({ ...lower, justification })).resolves.toMatchObject({
      quotationId: second.id,
      rank: 2,
      justification,
    });
    expect(f.fetchStanding).toHaveBeenLastCalledWith(second.supplierOrganizationId);
  });

  it('blocks invalid ids and a disabled RFQ profile before any lookup', async () => {
    const f = await commandFixture();
    await expect(f.execute(choice, {}, 'invalid')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    f.env.RASTA_PROVINCE_PROFILE = { provinceId: 'test', modules: ['procurement'] };
    await expect(f.execute()).rejects.toMatchObject(forbidden);
    expect(f.findRfq).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
  });
});

describe('internal buyer approval terms', () => {
  const unitPriceMinor = '9007199254740993';
  const amountMinor = '333266372425416741';
  const opened = {
    quotationId: first.id,
    supplierOrganizationId: first.supplierOrganizationId,
    status: 'SUBMITTED' as const,
    receivedAt: openedAt.toISOString(),
    content: { unitPriceMinor, answers: [{ criterionCode: 'fit', answer: 'پاسخ محرمانه' }] },
  };

  async function setup() {
    const f = await commandFixture();
    const publisher = new EventPublisher(f.env);
    const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
    const deps = { ...f.deps, publisher, evidence: { fetchChain: jest.fn() } };
    const audit = {
      rfqId,
      genesis: '0'.repeat(64),
      head: 'a'.repeat(64),
      links: [
        {
          seq: 1,
          quotationId: first.id,
          revision: first.revision,
          receivedAt: openedAt.toISOString(),
          contentCommitment: first.contentCommitment,
          ciphertextSha256: 'c'.repeat(64),
          previousReceipt: '0'.repeat(64),
          receipt: 'a'.repeat(64),
        },
      ],
    };
    jest.mocked(checkReceipts).mockResolvedValue(audit);
    jest.mocked(openingSnapshot).mockResolvedValue('snapshot');
    jest.mocked(verifyEnvelopes).mockImplementation((_keys, locked, rows, _audit, items) => {
      expect(locked).toBe(rfq);
      expect(rows).toEqual([first]);
      items?.push(opened);
    });
    const consume = jest.fn(async (tx: ExtendedPrismaClient, terms: ApprovalTerms) => {
      expect(tx).toBe(f.writer);
      expect(Object.isFrozen(terms)).toBe(true);
      expect(terms).toMatchObject({
        organizationId,
        rfqId,
        quotationId: first.id,
        revision: first.revision,
        quantity: 37,
        unitPriceMinor,
        amountMinor,
      });
      expect(terms).not.toHaveProperty('content');
    });
    function execute(
      command: unknown = choice,
      context: Partial<typeof buyer> = {},
    ): Promise<void> {
      return runWithContext({ ...buyer, ...context }, () =>
        withBuyerApprovalTerms(deps, rfqId, command, consume),
      );
    }
    return { ...f, deps, execute, consume, enqueue, audit };
  }

  async function previewFixture() {
    const f = await setup();
    const policyId = 'POP_01J00000000000000000000001';
    const policyVersion = 2;
    const step = {
      authorityOrganizationId: organizationId,
      role: 'ORGANIZATION_ADMIN',
      label: 'بررسی سفارش',
    };
    const above = String(BigInt(amountMinor) + 1n);
    const policy = Object.freeze({
      organizationId,
      workflowKey: WORKFLOW,
      policyId,
      policyVersion,
      hierarchyVersion: 1,
      steps: [
        { ...step, stepOrder: 1, maxAmountMinor: amountMinor },
        { ...step, stepOrder: 2, minAmountMinor: amountMinor },
        { ...step, stepOrder: 3, minAmountMinor: above },
        { ...step, stepOrder: 4, maxAmountMinor: above },
      ],
    });
    const active = jest.fn().mockResolvedValue({ view: { id: policyId }, policyVersion });
    const lock = jest.fn().mockResolvedValue(undefined);
    const snapshot = jest.fn().mockResolvedValue(policy);
    const inspect = jest.fn(async (_preview: ApprovalRequestPreview): Promise<void> => {});
    const preview = (command: unknown = choice, context: Partial<typeof buyer> = {}) =>
      runWithContext({ ...buyer, ...context }, () =>
        withBuyerApprovalRequestPreview(
          { ...f.deps, policyRepository: { active, lock }, policies: { snapshot } },
          rfqId,
          command,
          inspect,
        ),
      );
    return { ...f, preview, inspect, policy, active, snapshot, lock };
  }

  async function buyerPreviewFixture() {
    const f = await previewFixture();
    // Qualification and scoring have already written their own receipts.
    jest.mocked(f.writer.idempotencyKey.create).mockClear();
    const { deps, active, lock, snapshot } = f;
    const policies = new PurchaseOrderPolicies(deps.access, { withinVersion: jest.fn() }, deps.env);
    const insert = jest.fn();
    Object.assign(f.writer, { $executeRaw: insert });
    const module = await Test.createTestingModule({
      providers: [
        RfqQualificationService,
        { provide: ProcurementAccess, useValue: deps.access },
        { provide: RfqRepository, useValue: deps.repository },
        { provide: PrismaService, useValue: deps.prisma },
        { provide: OpeningMemberships, useValue: deps.memberships },
        { provide: SUPPLIER_STANDING, useValue: deps.standing },
        { provide: RFQ_KEY_PROVIDER, useValue: deps.keys },
        { provide: DatabaseClock, useValue: deps.clock },
        { provide: EventPublisher, useValue: deps.publisher },
        { provide: IdempotencyStore, useValue: {} },
        { provide: ENV, useValue: deps.env },
        { provide: RfqEvidenceClient, useValue: deps.evidence },
        { provide: PolicyRepository, useValue: { active, lock } },
        {
          provide: PurchaseOrderPolicies,
          useValue: {
            snapshot: (record: unknown) =>
              record === null ? policies.snapshot(null) : snapshot(record),
          },
        },
      ],
    }).compile();
    const service = module.get(RfqQualificationService);
    const readPreview = (context: Partial<typeof buyer> = {}) =>
      runWithContext({ ...buyer, ...context }, () => service.previewApproval(rfqId, choice));
    return { ...f, readPreview, insert };
  }

  it('discloses only immutable reviewed terms and applicable authorities, with a read audit only', async () => {
    const f = await buyerPreviewFixture();
    const view = await f.readPreview();
    expect(view).toEqual({
      rfqId,
      rfqVersion: rfq.version,
      quotationId: first.id,
      revision: first.revision,
      supplierOrganizationId: first.supplierOrganizationId,
      quantity: 37,
      unitPriceMinor,
      amountMinor,
      steps: [2, 4].map((stepOrder) => ({
        stepOrder,
        authorityOrganizationId: organizationId,
        role: 'ORGANIZATION_ADMIN',
        label: 'بررسی سفارش',
      })),
    });
    expect(approvalPreviewSchema.parse(view)).toEqual(view);
    expect([view, view.steps, ...view.steps].every(Object.isFrozen)).toBe(true);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const audit = f.enqueue.mock.calls[0]![1].payload;
    expect(audit).toMatchObject({ outcome: 'READ' });
    expectNotDisclosed(audit, [unitPriceMinor, amountMinor, 'پاسخ محرمانه']);
    expect(f.insert).not.toHaveBeenCalled();
    const writes = jest.mocked(f.writer.idempotencyKey.create).mock.calls;
    expect(writes).toHaveLength(1);
    expect(writes[0]![0].data).toMatchObject({
      organizationId,
      endpoint: `internal:quotation_access_log:v1:${rfqId}`,
      responseBody: { action: 'READ_BUYER_QUOTATIONS', outcome: 'READ' },
    });
    expectNotDisclosed(writes, [unitPriceMinor, amountMinor, 'پاسخ محرمانه']);

    f.lockRfq.mockResolvedValueOnce({ ...rfq, version: rfq.version + 1 });
    await expect(f.readPreview()).rejects.toMatchObject({
      status: 409,
      details: [{ code: 'PURCHASE_ORDER_INPUT_CHANGED' }],
    });
    expect(f.insert).not.toHaveBeenCalled();
  });

  it('hides foreign selections and refuses mixed supplier authority before any price read', async () => {
    const f = await buyerPreviewFixture();
    const foreign = first.supplierOrganizationId;
    await expect(
      f.readPreview({ organizationId: foreign, organizationIds: [foreign] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.readPreview({ roles: [...buyer.roles, 'SUPPLIER'] })).rejects.toMatchObject({
      status: 403,
    });
    expect(f.active).not.toHaveBeenCalled();
    expect(verifyEnvelopes).not.toHaveBeenCalled();
    expect(f.insert).not.toHaveBeenCalled();
  });

  it('withholds the preview when the active policy disappears under lock', async () => {
    const f = await buyerPreviewFixture();
    f.active
      .mockResolvedValueOnce({
        view: { id: f.policy.policyId },
        policyVersion: f.policy.policyVersion,
      })
      .mockResolvedValueOnce(null);
    await expect(f.readPreview()).rejects.toMatchObject({
      status: 422,
      details: [{ code: 'APPROVAL_POLICY_REQUIRED' }],
    });
    expect(f.lock).toHaveBeenCalledWith(f.writer, organizationId, null);
    expect(f.insert).not.toHaveBeenCalled();
  });

  const approvalChoice = { ...choice, expectedRevision: first.revision };

  async function openingFixture() {
    const f = await previewFixture();
    const store = new IdempotencyStore(f.deps.prisma as PrismaService, f.env, f.clock);
    const claim = jest
      .spyOn(store, 'claim')
      .mockResolvedValue({ kind: 'PROCEED', token: randomUUID(), claimedAt: openedAt });
    const complete = jest.spyOn(store, 'storeResponse').mockResolvedValue(undefined);
    const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ held: 1 }])
      .mockResolvedValue([]);
    const insert = jest.fn().mockResolvedValue(1);
    Object.assign(f.writer, { $queryRaw: query, $executeRaw: insert });
    const enqueueAudit = jest.fn().mockResolvedValue(undefined);
    const requestDeps = {
      ...f.deps,
      policyRepository: { active: f.active, lock: f.lock },
      policies: { snapshot: f.snapshot },
      store,
      enqueueAudit,
    };
    const request = (command: unknown = approvalChoice, context: Partial<typeof buyer> = {}) =>
      runWithContext({ ...buyer, ...context }, () =>
        requestBuyerApproval(
          requestDeps,
          rfqId,
          command,
          idempotentRequest({ 'idempotency-key': 'approval-request' }),
        ),
      );
    return { ...f, requestDeps, request, query, insert, claim, complete, release, enqueueAudit };
  }

  describe('POST /v1/rfqs/:id/purchase-order', () => {
    const path = '/v1/rfqs/' + rfqId + '/purchase-order';
    const key = 'approval-request';
    const confidential = [unitPriceMinor, amountMinor, 'پاسخ محرمانه'];
    let app: INestApplication;
    let f: Awaited<ReturnType<typeof openingFixture>>;

    beforeEach(async () => {
      f = await openingFixture();
      const tokenVerifier = {
        verifyUserToken: async (token: string) => {
          const org = token === 'foreign' ? first.supplierOrganizationId : organizationId;
          const roles = token === 'reader' ? ['PROCUREMENT_USER'] : buyer.roles;
          return {
            sub: token === 'other-subject' ? 'other' : buyer.subject,
            issuer: token === 'no-issuer' ? undefined : buyer.issuer,
            rastaUserId:
              token === 'unlinked' ? undefined : token === 'peer' ? 'USR_PEER' : buyer.userId,
            organizationId: org,
            organizationIds: [org],
            organizationRoles: roles.map((role) => org + ':' + role),
            roles,
            username: 'test',
            expiresAt: Date.now() + 60_000,
          };
        },
      };
      const module = await Test.createTestingModule({
        controllers: [PurchaseOrderController],
        providers: [
          AllExceptionsFilter,
          { provide: ENV, useValue: f.env },
          { provide: BUYER_APPROVAL_DEPENDENCIES, useValue: f.requestDeps },
          {
            provide: AUTH_OPTIONS,
            useValue: { serviceName: 'procurement-service', tokenVerifier },
          },
          { provide: APP_GUARD, useClass: AuthGuard },
          { provide: APP_GUARD, useClass: RolesGuard },
          {
            provide: EXCEPTION_FILTER_LOGGER,
            useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
          },
        ],
      }).compile();
      app = module.createNestApplication({ logger: false });
      app.enableVersioning({ type: VersioningType.URI });
      app.useGlobalFilters(module.get(AllExceptionsFilter));
      const context = new RequestContextMiddleware();
      app.use(context.use.bind(context));
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    const post = (token = 'buyer', route = path) =>
      http(app.getHttpServer())
        .post(route)
        .set('Authorization', 'Bearer ' + token)
        .set('Idempotency-Key', key);

    describe('receipt recovery', () => {
      const recover = (token = 'buyer', id = rfqId) =>
        post(token, '/v1/rfqs/' + id + '/purchase-order/receipt');
      const lookup = jest.fn();

      beforeEach(() => {
        lookup.mockReset().mockResolvedValue([]);
        Object.assign(f.deps.prisma.client, { $queryRaw: lookup });
      });

      it.each([undefined, null, 0, -1, 1.5, '2'])(
        'requires a positive integer revision before submission or lookup (case %#)',
        async (expectedRevision) => {
          const invalid = { ...approvalChoice, expectedRevision };
          await post().send(invalid).expect(400);
          await recover().send(invalid).expect(400);
          expect(f.findRfq).not.toHaveBeenCalled();
          expect(f.claim).not.toHaveBeenCalled();
          expect(lookup).not.toHaveBeenCalled();
        },
      );

      // Discard the HTTP response. Seed the read double only from the actual writes.
      async function submit(
        command: typeof approvalChoice & { justification?: string } = approvalChoice,
      ): Promise<{ id: string; token: string; expiresAt: Date }> {
        await post().send(command).expect(202);
        const [, org, id, parent, quote, , requester] = f.insert.mock.calls[0]!;
        const [, endpoint, storedKey, , status, body, , targetId] = f.complete.mock.calls[0]!;
        expect(body).toStrictEqual({ approvalId: id });
        expect(targetId).toBe(id);
        const digest = hashRequest({ caller: buyer.userId, body: f.claim.mock.calls[0]![2] });
        const row = {
          id,
          token: completedTargetToken(org, endpoint, storedKey, id),
          expiresAt: new Date(rfq.updatedAt.getTime() + 60_000),
        };
        const expected = [org, endpoint, storedKey, digest, status, org, parent, quote, requester];
        lookup.mockImplementation(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
          const organizations = values.at(-1);
          return expected.every((value, i) => value === values[i]) &&
            Array.isArray(organizations) &&
            !organizations.includes(first.supplierOrganizationId)
            ? [row]
            : [];
        });
        return row;
      }

      it('recovers the same receipt for a canonically equivalent justification', async () => {
        const { id } = await submit({
          ...approvalChoice,
          justification: '  ا\u0653ماده\r\nتحویل  ',
        });
        await recover()
          .send({ ...approvalChoice, justification: 'آماده\nتحویل' })
          .expect(200, { approvalId: id });
      });

      it('recovers the exact receipt repeatedly without a new claim, audit, bid read or write', async () => {
        const { id } = await submit();
        const effects = [
          f.claim,
          f.complete,
          f.release,
          f.lockRfq,
          f.query,
          f.insert,
          f.enqueue,
          f.enqueueAudit,
          f.fetchStanding,
          f.lookup,
          f.receipt,
          verifyEnvelopes,
        ];
        const counts = () => effects.map((fn) => jest.mocked(fn).mock.calls.length);
        const before = counts();
        for (let attempt = 0; attempt < 2; attempt++) {
          await recover()
            .send(approvalChoice)
            .expect(200, { approvalId: id })
            .expect('Cache-Control', 'private, no-store');
        }
        expect(counts()).toEqual(before);
        expect(lookup).toHaveBeenCalledTimes(2);
        const [parts, ...values] = lookup.mock.calls[0]!;
        const sql = parts.join('?').replace(/\s+/g, ' ');
        expect(sql).toContain("k.response_body = jsonb_build_object('approvalId', a.id)");
        expect(sql).toContain("k.state = 'COMPLETED' AND k.response_status = ?");
        expect(sql).toContain(
          'k.organization_id = ? AND k.endpoint = ? AND k.key = ? AND k.request_hash = ?',
        );
        expect(sql).toContain(
          'a.organization_id = ? AND a.rfq_id = ? AND a.quotation_id = ? AND a.requester = ?::jsonb',
        );
        expect(sql).toContain('q.organization_id = a.organization_id AND q.rfq_id = a.rfq_id');
        expect(sql).toContain('q.supplier_organization_id = ANY(?::text[])');
        expect(values.at(-1)).toEqual([organizationId]);
        expect(sql).not.toMatch(/UPDATE|INSERT|DELETE|terms|policy_snapshot/i);
      });

      it('hides another requester, RFQ, selection, key and supplier conflict like a missing receipt', async () => {
        const { id } = await submit();
        const other = 'RFQ_' + '8'.repeat(26);
        f.findRfq.mockResolvedValueOnce({ ...rfq, id: other });
        const responses = [
          await recover('buyer', other).send(approvalChoice).expect(404),
          await recover('peer').send(approvalChoice).expect(404),
          await recover('other-subject').send(approvalChoice).expect(404),
          await recover()
            .set('Idempotency-Key', 'missing-receipt')
            .send(approvalChoice)
            .expect(404),
          await recover()
            .send({ ...approvalChoice, quotationId: second.id })
            .expect(404),
          await recover()
            .send({ ...approvalChoice, expectedRevision: first.revision - 1 })
            .expect(404),
          await recover()
            .send({ ...approvalChoice, expectedVersion: rfq.version + 1 })
            .expect(404),
          await recover()
            .send({ ...approvalChoice, justification: confidential[2] })
            .expect(404),
        ];
        f.read.mockResolvedValueOnce({
          ...live,
          memberships: [membership, { organizationId: first.supplierOrganizationId, roles: [] }],
        });
        responses.push(await recover().send(approvalChoice).expect(404));
        expectNotDisclosed(
          responses.map((response) => response.body),
          [...confidential, id, key],
        );
        expect(f.claim).toHaveBeenCalledTimes(1);
        expect(f.insert).toHaveBeenCalledTimes(1);
      });

      it('rejects foreign, revoked and unauthenticated callers before looking up any key', async () => {
        const { id } = await submit();
        f.read
          .mockResolvedValueOnce({ ...live, memberships: [] })
          .mockResolvedValueOnce({
            ...live,
            memberships: [{ organizationId, roles: ['PROCUREMENT_USER'] }],
          })
          .mockResolvedValueOnce({
            ...live,
            memberships: [{ organizationId, roles: [...buyer.roles, 'UNION_ADMIN'] }],
          })
          .mockRejectedValueOnce(new Error(id));
        const denied = [
          await recover('foreign').send(approvalChoice).expect(404),
          await recover('reader').send(approvalChoice).expect(403),
          await recover('unlinked').send(approvalChoice).expect(403),
          await recover().unset('Authorization').send(approvalChoice).expect(401),
          await recover().send(approvalChoice).expect(403),
          await recover().send(approvalChoice).expect(403),
          await recover().send(approvalChoice).expect(403),
          await recover().send(approvalChoice).expect(503),
        ];
        f.env.RASTA_PROVINCE_PROFILE = { provinceId: 'test', modules: ['procurement'] };
        denied.push(await recover().send(approvalChoice).expect(403));
        expectNotDisclosed(
          denied.map((response) => response.body),
          [...confidential, id, key],
        );
        expect(lookup).not.toHaveBeenCalled();
        expect(f.claim).toHaveBeenCalledTimes(1);
      });

      it('never creates a missing receipt or accepts an invalid request', async () => {
        await recover().unset('Idempotency-Key').send(approvalChoice).expect(400);
        await recover()
          .send({ ...approvalChoice, amountMinor })
          .expect(400);
        await recover().set('Idempotency-Replay-Deadline', '1').send(approvalChoice).expect(409);
        expect(lookup).not.toHaveBeenCalled();
        await recover().send(approvalChoice).expect(404);
        expect(f.claim).not.toHaveBeenCalled();
        expect(f.insert).not.toHaveBeenCalled();
        expect(f.enqueueAudit).not.toHaveBeenCalled();
        expect(f.enqueue).not.toHaveBeenCalled();
      });

      it('honors the original replay deadline even if it passes during the lookup', async () => {
        const row = await submit();
        const deadline = rfq.updatedAt.getTime();
        jest
          .spyOn(f.clock, 'now')
          .mockResolvedValueOnce(rfq.updatedAt)
          .mockResolvedValueOnce(new Date(deadline + 1));
        const expired = await recover()
          .set('Idempotency-Replay-Deadline', String(deadline))
          .send(approvalChoice)
          .expect(409);
        expect(lookup).toHaveBeenCalledTimes(1);
        expectNotDisclosed(expired.body, [...confidential, row.id]);
      });

      it('fails closed on expired, inconsistent or unavailable storage and stale membership after the read', async () => {
        const row = await submit();
        lookup
          .mockResolvedValueOnce([{ ...row, expiresAt: rfq.updatedAt }])
          .mockResolvedValueOnce([{ ...row, token: randomUUID() }])
          .mockResolvedValueOnce([row, row])
          .mockRejectedValueOnce(new Error(row.id));
        for (const status of [404, 404, 404, 500]) {
          const response = await recover().send(approvalChoice).expect(status);
          expectNotDisclosed(response.body, [...confidential, row.id, row.token]);
        }
        const stale = new Date(
          rfq.updatedAt.getTime() + f.env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1,
        );
        jest
          .spyOn(f.clock, 'now')
          .mockResolvedValueOnce(rfq.updatedAt)
          .mockResolvedValueOnce(stale);
        const denied = await recover().send(approvalChoice).expect(503);
        expectNotDisclosed(denied.body, [...confidential, row.id]);
        expect(f.claim).toHaveBeenCalledTimes(1);
      });
    });

    it('returns one pending receipt on replay, rechecks the round and never issues an order', async () => {
      const accepted = await post()
        .send(approvalChoice)
        .expect(202)
        .expect('Cache-Control', 'private, no-store');
      expect(accepted.body).toStrictEqual({
        approvalId: expect.stringMatching(/^POA_[0-9A-Z]{26}$/),
      });
      const [, endpoint, storedKey, , status, body, , targetId] = f.complete.mock.calls[0]!;
      expect([endpoint, storedKey, status, body, targetId]).toEqual([
        'POST /v1/rfqs/{id}/purchase-order',
        key,
        202,
        accepted.body,
        accepted.body.approvalId,
      ]);
      f.claim.mockResolvedValue({ kind: 'REPLAY', status, body, targetId });
      f.query.mockResolvedValue([{ id: targetId, matches: true }]);
      await post()
        .send(approvalChoice)
        .expect(202, accepted.body)
        .expect('Cache-Control', 'private, no-store');
      expect(f.claim.mock.calls[1]!.slice(0, 3)).toEqual(f.claim.mock.calls[0]!.slice(0, 3));
      expect(f.lockRfq).toHaveBeenCalledTimes(2);

      const hidden = [...confidential, accepted.body.approvalId];
      f.read.mockResolvedValueOnce({ ...live, memberships: [] });
      const revoked = await post().send(approvalChoice).expect(403);
      const foreign = await post('foreign').send(approvalChoice).expect(404);
      expectNotDisclosed([revoked.body, foreign.body], hidden);
      expect(f.claim).toHaveBeenCalledTimes(2);

      f.query.mockResolvedValueOnce([{ id: targetId, matches: false }]);
      const stale = await post().send(approvalChoice).expect(409);
      expect(stale.body.details).toMatchObject([{ code: 'APPROVAL_STALE' }]);
      expectNotDisclosed(stale.body, hidden);
      expect(f.insert).toHaveBeenCalledTimes(1);
      expect(f.insert.mock.calls[0]![0].join(' ')).toMatch(
        /INSERT INTO purchase_order_approval_request\s+.*'PENDING'/s,
      );
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.enqueueAudit).toHaveBeenCalledTimes(1);
      expect(f.enqueueAudit).toHaveBeenCalledWith(
        f.writer,
        expect.objectContaining({
          action: 'REQUESTED',
          organizationId,
          rfqId,
          actorId: buyer.userId,
          approvalId: targetId,
        }),
      );
      expectNotDisclosed(f.enqueueAudit.mock.calls[0]![1], confidential);
      expect(f.enqueue).toHaveBeenCalled();
      for (const [, event] of f.enqueue.mock.calls) {
        expect(event.eventName).toBe('QUOTATION_ACCESSED');
        expectNotDisclosed(event.payload, confidential);
      }
    });

    it('enforces authentication, command authority and the provincial feature gate before claiming', async () => {
      await http(app.getHttpServer())
        .post(path)
        .set('Idempotency-Key', key)
        .send(approvalChoice)
        .expect(401);
      await post('unlinked').send(approvalChoice).expect(403);
      await post('reader').send(approvalChoice).expect(403);
      await post('foreign').send(approvalChoice).expect(404);
      f.env.RASTA_PROVINCE_PROFILE = { provinceId: 'test', modules: ['procurement'] };
      await post().send(approvalChoice).expect(403);
      expect(f.read).not.toHaveBeenCalled();
      expect(f.claim).not.toHaveBeenCalled();
      expect(f.insert).not.toHaveBeenCalled();
    });

    it('rejects missing keys, client pricing and issuance fields before selection', async () => {
      await post().unset('Idempotency-Key').send(approvalChoice).expect(400);
      for (const extra of [
        { amountMinor },
        { approvalRequestId: 'POA_' + '1'.repeat(26) },
        { organizationId },
      ]) {
        const response = await post()
          .send({ ...approvalChoice, ...extra })
          .expect(400);
        expectNotDisclosed(response.body, confidential);
      }
      expect(f.findRfq).not.toHaveBeenCalled();
      expect(f.claim).not.toHaveBeenCalled();
      expect(f.insert).not.toHaveBeenCalled();
    });

    it('refuses selection when the issuer is missing for conflict checks', async () => {
      await post('no-issuer').send(approvalChoice).expect(403);
      expect(f.insert).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
    });

    it.each(['new', 'replay'])(
      'rejects a stale reviewed revision under lock on %s',
      async (mode) => {
        const targetId = 'POA_01J00000000000000000000001';
        if (mode === 'replay') {
          f.claim.mockResolvedValueOnce({
            kind: 'REPLAY',
            status: 202,
            targetId,
            body: { approvalId: targetId },
          });
        }
        const stale = await post()
          .send({ ...approvalChoice, expectedRevision: first.revision - 1 })
          .expect(409);
        expect(stale.body.details).toMatchObject([{ code: 'PURCHASE_ORDER_INPUT_CHANGED' }]);
        expectNotDisclosed(stale.body, [...confidential, targetId]);
        expect(f.lockRfq).toHaveBeenCalledTimes(1);
        expect(f.insert).not.toHaveBeenCalled();
        expect(f.enqueueAudit).not.toHaveBeenCalled();
        expect(f.complete).not.toHaveBeenCalled();
      },
    );

    it('rejects stale versions and quotations outside this RFQ without opening a round', async () => {
      const stale = await post()
        .send({ ...approvalChoice, expectedVersion: rfq.version - 1 })
        .expect(409);
      const foreign = await post()
        .send({ ...approvalChoice, quotationId: bid('9').id })
        .expect(404);
      expectNotDisclosed([stale.body, foreign.body], confidential);
      expect(f.fetchStanding).not.toHaveBeenCalled();
      expect(f.insert).not.toHaveBeenCalled();
      expect(f.enqueueAudit).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
    });

    it('never issues directly when no approval step covers the sealed amount', async () => {
      f.snapshot.mockResolvedValueOnce({ ...f.policy, steps: f.policy.steps.slice(0, 1) });
      const response = await post().send(approvalChoice).expect(422);
      expect(response.body.details).toMatchObject([{ code: 'APPROVAL_POLICY_REQUIRED' }]);
      expectNotDisclosed(response.body, confidential);
      expect(f.insert).not.toHaveBeenCalled();
      expect(f.enqueueAudit).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.release).toHaveBeenCalledTimes(1);
    });

    it('fails closed without completing the key when the audit cannot be enqueued', async () => {
      f.enqueueAudit.mockRejectedValueOnce(new Error('audit unavailable'));
      const response = await post().send(approvalChoice).expect(500);
      expectNotDisclosed(response.body, [...confidential, 'audit unavailable']);
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.release).toHaveBeenCalledTimes(1);
    });
  });

  it('holds the claim before selection and freezes the exact terms and only applicable steps before completing it', async () => {
    const f = await openingFixture();
    const receipt = await f.request();
    expect(receipt).toEqual({ approvalId: expect.stringMatching(/^POA_[0-9A-Z]{26}$/) });
    const calls = [f.query, f.lockRfq, f.lock, f.insert, f.enqueueAudit, f.complete].map(
      (fn) => fn.mock.invocationCallOrder[0],
    );
    expect(calls).toEqual([...calls].sort((a, b) => a! - b!));
    expect(f.insert).toHaveBeenCalledTimes(1);
    const [, org, id, parent, quote, order, requester, terms, policy, steps] =
      f.insert.mock.calls[0]!;
    expect([org, id, parent, quote, order]).toEqual([
      organizationId,
      receipt.approvalId,
      rfqId,
      first.id,
      2,
    ]);
    expect(JSON.parse(requester)).toMatchObject({ userId: buyer.userId });
    expect(JSON.parse(terms)).toMatchObject({
      organizationId,
      rfqId,
      quotationId: first.id,
      quantity: 37,
      unitPriceMinor,
      amountMinor,
    });
    expect(JSON.parse(policy)).toEqual(f.policy);
    expect(JSON.parse(steps)).toEqual([f.policy.steps[1], f.policy.steps[3]]);
    expect(f.enqueueAudit).toHaveBeenCalledWith(f.writer, {
      action: 'REQUESTED',
      organizationId,
      rfqId,
      ...receipt,
      actorId: buyer.userId,
      requestedAt: expect.any(String),
      requestId: buyer.requestId,
      correlationId: buyer.correlationId,
    });
    expect(f.complete.mock.calls[0]!.slice(4)).toEqual([
      202,
      receipt,
      undefined,
      receipt.approvalId,
    ]);
  });

  it('rechecks selection on replay, never trusting a cached body or reopening a missing round', async () => {
    const f = await openingFixture();
    const canonical = { ...approvalChoice, justification: 'آماده\nتحویل' };
    const body = await f.request({ ...approvalChoice, justification: '  ا\u0653ماده\r\nتحویل  ' });
    expect(f.claim.mock.calls[0]![2]).toMatchObject({ command: canonical });
    const replay = { kind: 'REPLAY' as const, targetId: body.approvalId, body, status: 202 };
    f.claim.mockResolvedValue(replay);
    f.query.mockResolvedValue([{ id: body.approvalId, matches: true }]);
    await expect(f.request(canonical)).resolves.toEqual(body);
    expect(f.claim.mock.calls[1]![2]).toStrictEqual(f.claim.mock.calls[0]![2]);
    expect(f.lockRfq).toHaveBeenCalledTimes(2);
    f.claim.mockResolvedValueOnce({ ...replay, body: { ...body, amountMinor } });
    await expect(f.request(canonical)).rejects.toMatchObject({ status: 409 });
    f.query.mockResolvedValue([]);
    await expect(f.request(canonical)).rejects.toMatchObject({ status: 409 });
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(f.enqueueAudit).toHaveBeenCalledTimes(1);
    expect(f.complete).toHaveBeenCalledTimes(1);
  });

  it('returns an identical pending round for a fresh claim and refuses conflicting snapshots', async () => {
    const f = await openingFixture();
    const id = 'POA_01J00000000000000000000001';
    f.query
      .mockResolvedValueOnce([{ id, matches: true }])
      .mockResolvedValueOnce([{ held: 1 }])
      .mockResolvedValueOnce([{ id, matches: false }]);
    await expect(f.request()).resolves.toEqual({ approvalId: id });
    await expect(f.request()).rejects.toMatchObject({ status: 409 });
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.enqueueAudit).not.toHaveBeenCalled();
    expect(f.complete).toHaveBeenCalledTimes(1);
  });

  it('refuses another tenant, a reader or client pricing before claiming a request', async () => {
    const f = await openingFixture();
    const foreign = first.supplierOrganizationId;
    await expect(
      f.request(approvalChoice, { organizationId: foreign, organizationIds: [foreign] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.request(approvalChoice, { roles: ['PROCUREMENT_USER'] })).rejects.toMatchObject({
      status: 403,
    });
    await expect(f.request({ ...approvalChoice, amountMinor: '1' })).rejects.toMatchObject({
      status: 400,
    });
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.insert).not.toHaveBeenCalled();
  });

  it('releases the claim and preserves the price read when the request audit fails', async () => {
    const f = await openingFixture();
    f.enqueueAudit.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(f.request()).rejects.toThrow('audit unavailable');
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it('abandons the claim when live authority expires during request audit', async () => {
    const f = await openingFixture();
    f.enqueueAudit.mockImplementationOnce(async () => {
      jest
        .spyOn(f.clock, 'now')
        .mockResolvedValueOnce(
          new Date(rfq.updatedAt.getTime() + f.env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1),
        );
    });
    await expect(f.request()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it('keeps database diagnostics containing prices private', async () => {
    const f = await openingFixture();
    f.insert.mockRejectedValueOnce(new Error(amountMinor));
    await expect(f.request()).rejects.toMatchObject({
      status: 500,
      message: 'Could not store purchase order approval',
    });
    expect(f.enqueueAudit).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('previews the exact winning total against the locked policy, preserving step numbers', async () => {
    const f = await previewFixture();
    await expect(f.preview()).resolves.toBeUndefined();
    expect(f.active.mock.calls).toEqual([
      [f.deps.prisma.client, organizationId],
      [f.writer, organizationId],
    ]);
    expect(f.lock).toHaveBeenCalledWith(f.writer, organizationId, null);
    expect(f.inspect).toHaveBeenCalledTimes(1);
    const [preview] = f.inspect.mock.calls[0]!;
    expect(preview.policy).toBe(f.policy);
    expect(preview.terms).toMatchObject({ organizationId, quotationId: first.id, amountMinor });
    expect(preview.steps.map((step) => step.stepOrder)).toEqual([2, 4]);
    expect([preview, preview.terms, preview.steps].every(Object.isFrozen)).toBe(true);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.enqueue.mock.calls[0]![1].payload).toMatchObject({ outcome: 'READ' });
  });

  it('rejects foreign RFQs and injected prices before reading policy or opening the bid', async () => {
    const f = await previewFixture();
    const foreign = first.supplierOrganizationId;
    await expect(
      f.preview(choice, { organizationId: foreign, organizationIds: [foreign] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.preview({ ...choice, amountMinor: '1' })).rejects.toMatchObject({ status: 400 });
    expect(f.active).not.toHaveBeenCalled();
    expect(verifyEnvelopes).not.toHaveBeenCalled();
    expect(f.inspect).not.toHaveBeenCalled();
  });

  it('refuses a replacement under lock and retains the price access audit', async () => {
    const f = await previewFixture();
    f.active.mockResolvedValueOnce({ view: { id: f.policy.policyId }, policyVersion: 1 });
    await expect(f.preview()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.enqueue.mock.calls[1]![1].payload).toMatchObject({ outcome: 'READ' });
  });

  it('fails closed when no step covers the winning amount', async () => {
    const f = await previewFixture();
    f.snapshot.mockResolvedValueOnce({ ...f.policy, steps: f.policy.steps.slice(0, 1) });
    await expect(f.preview()).rejects.toMatchObject({
      status: 422,
      details: [{ path: 'purchaseOrder', code: 'APPROVAL_POLICY_REQUIRED' }],
    });
    expect(f.inspect).not.toHaveBeenCalled();
  });

  it('withholds the preview when buyer authority expires during the policy lock', async () => {
    const f = await previewFixture();
    f.lock.mockImplementationOnce(async () => {
      jest
        .spyOn(f.clock, 'now')
        .mockResolvedValueOnce(
          new Date(rfq.updatedAt.getTime() + f.env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1),
        );
    });
    await expect(f.preview()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.inspect).not.toHaveBeenCalled();
  });

  it('rechecks the complete opening under lock, decrypts only the winner and records a price-free read', async () => {
    const f = await setup();
    await expect(f.execute()).resolves.toBeUndefined();
    expect(lockOpeningRows).toHaveBeenCalledWith(f.writer, rfq);
    expect(assertLocalReceipts).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId, id: rfqId, status: 'CLOSED' }),
      f.writer.quotationReceipt,
      f.audit,
    );
    expect(openingSnapshot).toHaveBeenCalledWith(
      f.writer,
      expect.anything(),
      bids,
      f.audit,
      f.deps.keys,
    );
    expect(verifyEnvelopes).toHaveBeenCalledTimes(1);
    expect(f.consume).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledWith(
      f.writer,
      expect.objectContaining({
        eventName: 'QUOTATION_ACCESSED',
        payload: expect.objectContaining({ outcome: 'READ' }),
      }),
    );
    expect(f.enqueue.mock.calls[0]![1].payload).toStrictEqual({
      organizationId,
      rfqId,
      action: 'READ_BUYER_QUOTATIONS',
      outcome: 'READ',
      accessedAt: rfq.updatedAt.toISOString(),
    });
  });

  it('rejects injected money, foreign tenants and unauthorized token or live roles before audit lookup', async () => {
    const f = await setup();
    const roles = [...buyer.roles, 'UNION_ADMIN'];
    await expect(f.execute({ ...choice, amountMinor })).rejects.toMatchObject({ status: 400 });
    await expect(
      f.execute(choice, {
        organizationId: first.supplierOrganizationId,
        organizationIds: [first.supplierOrganizationId],
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.execute(choice, { roles })).rejects.toMatchObject({ status: 403 });
    f.read.mockResolvedValueOnce({ ...live, memberships: [{ organizationId, roles }] });
    await expect(f.execute()).rejects.toMatchObject({ status: 403 });
    expect(f.fetchStanding).not.toHaveBeenCalled();
    expect(checkReceipts).not.toHaveBeenCalled();
    expect(verifyEnvelopes).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('withholds terms if live authority expires while staging the audit', async () => {
    const f = await setup();
    f.enqueue.mockImplementationOnce(async () => {
      jest
        .spyOn(f.clock, 'now')
        .mockResolvedValueOnce(
          new Date(rfq.updatedAt.getTime() + f.env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1),
        );
    });
    await expect(f.execute()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.enqueue.mock.calls[1]![1].payload).toMatchObject({ outcome: 'DENIED' });
  });
  it('rejects a stale signed snapshot or wrong revision receipt before decryption', async () => {
    const f = await setup();
    jest.mocked(openingSnapshot).mockResolvedValueOnce('other');
    await expect(f.execute()).rejects.toMatchObject({ status: 422 });
    f.audit.links[0]!.revision--;
    await expect(f.execute()).rejects.toMatchObject({ status: 409 });
    expect(verifyEnvelopes).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('rejects substitution of a different opened quotation before consumption', async () => {
    const f = await setup();
    jest.mocked(verifyEnvelopes).mockImplementationOnce((_keys, _locked, _rows, _audit, items) => {
      items?.push({
        ...opened,
        quotationId: second.id,
        supplierOrganizationId: second.supplierOrganizationId,
      });
    });
    await expect(f.execute()).rejects.toMatchObject({ status: 404 });
    expect(f.consume).not.toHaveBeenCalled();
  });

  it('retains the read audit after the consumer transaction fails without retrying consumption', async () => {
    const f = await setup();
    const failure = RastaError.internal('Consumer failed');
    f.consume.mockRejectedValueOnce(failure);
    await expect(f.execute()).rejects.toBe(failure);
    expect(f.consume).toHaveBeenCalledTimes(1);
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload)).toMatchObject([
      { outcome: 'READ' },
      { outcome: 'READ' },
    ]);
  });
});
