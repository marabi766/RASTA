import { randomUUID } from 'node:crypto';
import { isoDateTime } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { z } from 'zod';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from './key-provider';
import { evaluationMatrixSchema, type EvaluationMatrix } from './qualification.dto';

const permanent = new Date('9999-12-31T23:59:59.999Z');
const snapshot = z.strictObject({
  openedAt: z.string().check(isoDateTime()),
  actorId: z.string().min(1),
  rows: evaluationMatrixSchema.shape.rows.min(1),
  matrixDigest: z.string().regex(/^[0-9a-f]{64}$/),
});
type Snapshot = z.infer<typeof snapshot>;

function scope(rfq: Rfq): { organizationId: string; endpoint: string; key: string } {
  return {
    organizationId: rfq.organizationId,
    endpoint: 'internal:rfq-evaluation:v1',
    key: rfq.id,
  };
}

// Bind the whole receipt, including the evaluator, independently of the public matrix digest.
function binding(rfq: Rfq, body: Snapshot): string {
  return canonicalize({
    ...scope(rfq),
    version: rfq.version,
    criteriaDigest: rfq.criteriaDigest,
    evaluatedAt: rfq.updatedAt.toISOString(),
    body,
  });
}

function digest(keys: RfqKeyProvider, rfq: Rfq, rows: EvaluationMatrix['rows']): string {
  // Scores have a small search space. Use the RFQ's pinned KEK and a separate domain.
  return keys.matrixDigest(
    rfq,
    canonicalize({ version: rfq.version, criteriaDigest: rfq.criteriaDigest, rows }),
  );
}

/** One permanent internal completion per RFQ, independent of HTTP replay retention. */
export async function freezeEvaluation(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  openedAt: Date,
  actorId: string,
  rows: EvaluationMatrix['rows'],
): Promise<string> {
  try {
    const matrixDigest = digest(keys, rfq, rows);
    const body = { actorId, openedAt: openedAt.toISOString(), rows, matrixDigest };
    const requestHash = keys.requestDigest(
      { organizationId: rfq.organizationId, userId: rfq.id },
      binding(rfq, body),
    );
    await tx.idempotencyKey.create({
      data: {
        ...scope(rfq),
        claimToken: randomUUID(),
        requestHash,
        state: 'COMPLETED',
        responseStatus: 200,
        responseBody: body,
        createdAt: rfq.updatedAt,
        expiresAt: permanent,
      },
    });
    return matrixDigest;
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
}

export async function frozenEvaluation(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
): Promise<Snapshot> {
  const where = scope(rfq);
  const record = await db.idempotencyKey.findFirst({ where });
  const body = snapshot.safeParse(record?.responseBody);
  if (
    !record ||
    !body.success ||
    record.organizationId !== where.organizationId ||
    record.endpoint !== where.endpoint ||
    record.key !== where.key ||
    record.state !== 'COMPLETED' ||
    record.responseStatus !== 200 ||
    record.expiresAt.getTime() !== permanent.getTime() ||
    record.createdAt.getTime() !== rfq.updatedAt.getTime() ||
    !keys.matchesRequestDigest(
      record.requestHash,
      { organizationId: rfq.organizationId, userId: rfq.id },
      binding(rfq, body.data),
    ) ||
    body.data.matrixDigest !== digest(keys, rfq, body.data.rows)
  )
    throw RastaError.internal('Invalid frozen evaluation');
  return body.data;
}
