import { randomBytes } from 'node:crypto';
import { runWithContext } from '@rasta/nest-common';
import type { IdempotencyKey, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { criteriaDigest, type Criterion } from './dto';
import { EnvKekProvider } from './key-provider';
import {
  initializeQualifications,
  readQualification,
  recordQualification,
  type OpenBid,
} from './qualification-record';
import { evaluationMatrixSchema, type Qualification, type Scoring } from './qualification.dto';
import { evaluationMatrix, initializeScoring, recordScoring } from './scoring-record';

const at = new Date('2031-02-01T12:00:00.000Z');
const criteria: Criterion[] = [
  { code: 'fit', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 8000, maxScore: 10 },
  { code: 'pass', label: 'پذیرش', scoringMethod: 'PASS_FAIL', weightBp: 2000, maxScore: 1 },
];
const rfq = Object.freeze({
  id: 'RFQ_' + '1'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  version: 3,
  status: 'EVALUATING',
  kekId: 'v1',
  updatedAt: at,
  criteriaCount: criteria.length,
  criteriaDigest: criteriaDigest(criteria),
} as Rfq);

function bid(digit: string): OpenBid {
  return {
    id: 'QOT_' + digit.repeat(26),
    supplierOrganizationId: 'ORG_' + digit.repeat(26),
    contentCommitment: digit.repeat(64),
    revision: 1,
  };
}

type Filter = string | { in: string[] };
type Query = { where: { organizationId: string; endpoint: Filter; key?: Filter } };

function matches(filter: Filter, value: string): boolean {
  return typeof filter === 'string' ? filter === value : filter.in.includes(value);
}

// Keep the signed evidence produced by the real writers. Matrix reads get no write methods.
function evidenceStore() {
  const rows: IdempotencyKey[] = [];
  const findMany = async ({ where }: Query): Promise<IdempotencyKey[]> => {
    expect(where.organizationId).toBe(rfq.organizationId);
    return rows.filter(
      (row) =>
        row.organizationId === where.organizationId &&
        matches(where.endpoint, row.endpoint) &&
        (where.key === undefined || matches(where.key, row.key)),
    );
  };
  const reader = {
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
    create: writer.idempotencyKey.create,
    reader: reader as unknown as ExtendedPrismaClient,
    writer: writer as unknown as ExtendedPrismaClient,
  };
}

async function matrixFixture() {
  const { reader, writer, create } = evidenceStore();
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const lower = bid('3');
  const first = bid('4');
  const rejected = bid('5');
  const second = bid('6');
  const opened = [lower, first, rejected, second];
  await initializeQualifications(writer, keys, rfq, opened);

  async function decide(quotation: OpenBid, qualified: boolean): Promise<void> {
    const state = await readQualification(reader, keys, rfq, quotation);
    if (state.decision) throw new Error('Already qualified');
    const actorId = 'USR_QUALIFIER';
    const quotationId = quotation.id;
    const command: Qualification = qualified
      ? { kind: 'QUALIFICATION', quotationId, qualified }
      : { kind: 'QUALIFICATION', quotationId, qualified, reasonCode: 'NOT_ELIGIBLE' };
    await runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        organizationId: rfq.organizationId,
        organizationIds: [rfq.organizationId],
        userId: actorId,
        platformUserId: true,
        roles: ['ORGANIZATION_ADMIN'],
        issuer: 'issuer',
        subject: 'qualifier',
      },
      () =>
        recordQualification(
          writer,
          keys,
          rfq,
          quotation,
          { actorId, command, eligibleAsOf: qualified ? at.toISOString() : null },
          at,
          state.pendingHash,
        ),
    );
    if (qualified) await initializeScoring(writer, keys, rfq, quotation, { actorId, at });
  }

  async function record(quotation: OpenBid, command: Scoring): Promise<void> {
    await runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        organizationId: rfq.organizationId,
        organizationIds: [rfq.organizationId],
        userId: 'USR_EVALUATOR',
        platformUserId: true,
        roles: ['ORGANIZATION_ADMIN'],
        issuer: 'issuer',
        subject: 'subject',
      },
      () => recordScoring(writer, keys, rfq, quotation, command, async () => at),
    );
  }
  const score = (quotation: OpenBid, criterionCode: string, scoreScaled: number): Promise<void> =>
    record(quotation, { kind: 'SCORE', quotationId: quotation.id, criterionCode, scoreScaled });
  const matrix = async () =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        organizationId: rfq.organizationId,
        organizationIds: [rfq.organizationId],
        userId: 'USR_ANOTHER',
        platformUserId: true,
        roles: ['ORGANIZATION_ADMIN'],
        issuer: 'issuer',
        subject: 'another-subject',
      },
      async () => evaluationMatrixSchema.parse(await evaluationMatrix(reader, keys, rfq, opened)),
    );

  return { create, lower, first, rejected, second, decide, record, score, matrix };
}

it.each(['missing result', 'sequence', 'tenant', 'evaluator', 'score', 'digest'])(
  'rejects a mismatched scoring result even when the write input is intact: %s',
  async (field) => {
    const { create, first, decide, score } = await matrixFixture();
    await decide(first, true);
    create.mockImplementationOnce(async ({ data }) => {
      if (field === 'missing result') return null;
      const input = data.responseBody as { actorId: string; command: { scoreScaled: number } };
      const body = { ...input, command: { ...input.command } };
      const row = { ...data, responseBody: body };
      if (field === 'sequence') row.key = '2'.padStart(row.key.length, '0');
      if (field === 'tenant') row.organizationId = first.supplierOrganizationId;
      if (field === 'evaluator') body.actorId = 'USR_ANOTHER';
      if (field === 'score') body.command.scoreScaled++;
      if (field === 'digest') row.requestHash += '1';
      return row;
    });
    await expect(score(first, 'fit', 750)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Persisted RFQ scoring entry is inconsistent',
    });
  },
);

it('ranks only complete qualified bids and recomputes provisional ranks after recusal', async () => {
  const { lower, first, rejected, second, decide, record, score, matrix } = await matrixFixture();
  await decide(lower, true);
  await decide(first, true);
  await decide(second, true);
  await score(lower, 'fit', 749);
  await score(lower, 'pass', 100);
  await score(first, 'fit', 750);
  await score(first, 'pass', 100);
  await score(second, 'fit', 775);
  const provisional = {
    rfqId: rfq.id,
    ready: false,
    ownScoring: [],
    rows: [
      { quotationId: first.id, totalScaled: '6200000', rank: 1, tied: false },
      { quotationId: lower.id, totalScaled: '6192000', rank: 2, tied: false },
    ],
  };
  await expect(matrix()).resolves.toStrictEqual({
    ...provisional,
    readinessBlockedBy: 'PENDING_QUALIFICATION',
  });
  await decide(rejected, false);
  const incomplete = { ...provisional, readinessBlockedBy: 'INCOMPLETE_SCORING' };
  await expect(matrix()).resolves.toStrictEqual(incomplete);

  // Different score pairs tie exactly. An explicit zero completes the second bid.
  await score(second, 'pass', 0);
  await expect(matrix()).resolves.toStrictEqual({
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: [
      { quotationId: first.id, totalScaled: '6200000', rank: 1, tied: true },
      { quotationId: second.id, totalScaled: '6200000', rank: 1, tied: true },
      { quotationId: lower.id, totalScaled: '6192000', rank: 3, tied: false },
    ],
  });

  await record(second, { kind: 'RECUSAL', quotationId: second.id, reasonCode: 'OTHER' });
  await expect(matrix()).resolves.toStrictEqual(incomplete);
  expect(rfq.status).toBe('EVALUATING');
});
