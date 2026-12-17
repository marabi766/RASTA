import { compareActors, currentActor } from '@rasta/nest-common';
import { z } from 'zod';
import type { Rfq } from '../generated/prisma';
import { ruleRefusal } from '../shared/refusal';
import type { RfqKeyProvider } from './key-provider';

const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
export const evaluatorIdentitySchema = z.strictObject({
  issuer: fingerprint,
  subject: fingerprint,
});
type Identity = z.infer<typeof evaluatorIdentitySchema>;

// Keep raw OIDC claims out of permanent receipts. Use the same domain for all three
// claims so compareActors can detect a subject equal to the other actor's user ID.
export function evaluatorIdentity(keys: RfqKeyProvider, rfq: Rfq, actorId: string): Identity {
  const { userId, issuer, subject } = currentActor({ requirePlatformUserId: true });
  if (userId !== actorId || !issuer?.trim() || !subject?.trim())
    throw ruleRefusal('Unknown evaluator identity', 'qualification', ['ACTOR_IDENTITY_UNKNOWN']);
  return {
    issuer: keys.actorFingerprint(rfq, issuer),
    subject: keys.actorFingerprint(rfq, subject),
  };
}

export function distinctFromSelector(
  keys: RfqKeyProvider,
  rfq: Rfq,
  record: { actorId: string; identity?: Identity | undefined },
): boolean {
  if (!record.identity) return false;
  const { userId } = currentActor({ requirePlatformUserId: true });
  return (
    compareActors(
      { userId: keys.actorFingerprint(rfq, userId), ...evaluatorIdentity(keys, rfq, userId) },
      { userId: keys.actorFingerprint(rfq, record.actorId), ...record.identity },
    ) === 'DISTINCT'
  );
}
