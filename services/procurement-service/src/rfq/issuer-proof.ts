import { randomUUID } from 'node:crypto';
import { compareActors, currentActor, RastaError, type ActorComparison } from '@rasta/nest-common';
import { canonicalize } from '@rasta/sealing';
import { z } from 'zod';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from './key-provider';

type Issuance = Pick<Rfq, 'id' | 'organizationId' | 'issuedBy' | 'issuedAt' | 'kekId'>;
const permanent = new Date('9999-12-31T23:59:59.999Z');
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const proof = z.strictObject({ issuer: digest, subject: digest });

function scope(rfq: Issuance): { organizationId: string; endpoint: string; key: string } {
  return { organizationId: rfq.organizationId, endpoint: 'internal:rfq-issuer:v1', key: rfq.id };
}

function binding(rfq: Issuance, body: z.infer<typeof proof>): string {
  return canonicalize({
    ...scope(rfq),
    kekId: rfq.kekId,
    issuedAt: rfq.issuedAt.toISOString(),
    body,
  });
}

// Insert once with issuance, even if separation of duties is enabled only later.
// Never reconstruct evidence from a retry or from the current user directory.
export async function recordIssuer(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Issuance,
): Promise<void> {
  const { userId, issuer, subject } = currentActor({ requirePlatformUserId: true });
  if (!userId.trim() || userId !== rfq.issuedBy || !issuer || !subject)
    throw RastaError.forbidden('RFQ issuer identity required');
  const body = {
    issuer: keys.actorFingerprint(rfq, issuer),
    subject: keys.actorFingerprint(rfq, subject),
  };
  await tx.idempotencyKey.create({
    data: {
      ...scope(rfq),
      claimToken: randomUUID(),
      requestHash: keys.requestDigest(
        { organizationId: rfq.organizationId, userId },
        binding(rfq, body),
      ),
      state: 'COMPLETED',
      responseStatus: 201,
      responseBody: { ...body },
      createdAt: rfq.issuedAt,
      expiresAt: permanent,
    },
  });

  // A shared user ID can establish a conflict, but cannot prove both issuing credentials.
  const stored = await authenticatedIssuer(tx, keys, rfq);
  if (!stored || stored.issuer !== body.issuer || stored.subject !== body.subject)
    throw RastaError.internal('RFQ issuer proof is inconsistent');
}

async function authenticatedIssuer(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Issuance,
): Promise<z.infer<typeof proof> | null> {
  const where = scope(rfq);
  const row = await db.idempotencyKey.findFirst({ where });
  if (
    !row ||
    row.organizationId !== where.organizationId ||
    row.endpoint !== where.endpoint ||
    row.key !== where.key ||
    row.state !== 'COMPLETED' ||
    row.responseStatus !== 201 ||
    row.createdAt.getTime() !== rfq.issuedAt.getTime() ||
    row.expiresAt.getTime() !== permanent.getTime()
  )
    return null;
  const body = proof.safeParse(row.responseBody);
  if (
    !body.success ||
    !keys.matchesRequestDigest(
      row.requestHash,
      { organizationId: rfq.organizationId, userId: rfq.issuedBy },
      binding(rfq, body.data),
    )
  )
    return null;
  return body.data;
}

export async function compareRfqIssuer(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Issuance,
): Promise<ActorComparison> {
  const { userId, issuer, subject } = currentActor({ requirePlatformUserId: true });
  if (!userId.trim() || !issuer || !subject || !rfq.issuedBy.trim()) return 'UNKNOWN';
  const stored = await authenticatedIssuer(db, keys, rfq);
  if (!stored) return 'UNKNOWN';
  return compareActors(
    { userId: keys.actorFingerprint(rfq, rfq.issuedBy), ...stored },
    {
      userId: keys.actorFingerprint(rfq, userId),
      issuer: keys.actorFingerprint(rfq, issuer),
      subject: keys.actorFingerprint(rfq, subject),
    },
  );
}
