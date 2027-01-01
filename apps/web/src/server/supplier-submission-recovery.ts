import { timingSafeEqual } from 'node:crypto';

import { assertRedisDiagnosticsSafe, protectRedisReadyCheck } from '@rasta/config';
import Redis from 'ioredis';
import { z } from 'zod';

import { SUPPLIER_CAPABILITIES } from '@/lib/supplier-fields';

import { webServerEnv } from './env';
import { open, seal, type WebSession } from './session';
import { requestDigest } from './unresolved-request';

// A short-lived index for the case where even the browser's reply was lost.
// The supplier hold remains the authority on whether a lookup is still allowed.
export const qualificationLookupFields = z.strictObject({
  correlationId: z.union([z.guid(), z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)]),
  capability: z.enum(SUPPLIER_CAPABILITIES),
});
const metadata = qualificationLookupFields.extend({ expiresAt: z.number().int().positive() });
const stored = metadata.extend({ integrity: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const KEY_PREFIX = 'rasta:web:supplier-qualification-lookup:v1:';
const RECORD_PURPOSE = 'supplier-qualification-lookup-record';
const MAX_RECORD_LENGTH = 512;
const REDIS_TIMEOUT_MS = 2_000;
const MAX_LOCAL_RECORDS = 1_024;

interface LookupStore {
  putOnce(key: string, value: string, expiresAt: number): Promise<void>;
  get(key: string): Promise<string | null>;
}

function localStore(): LookupStore {
  const entries = new Map<string, string>();
  return {
    async putOnce(key, value, expiresAt) {
      if (entries.has(key) || entries.size >= MAX_LOCAL_RECORDS) return;
      entries.set(key, value);
      setTimeout(() => entries.delete(key), expiresAt - Date.now()).unref();
    },
    async get(key) {
      return entries.get(key) ?? null;
    },
  };
}

let store: LookupStore | undefined;

export function lookupStore(): LookupStore | undefined {
  if (store) return store;
  const { WEB_REDIS_URL } = webServerEnv();
  if (WEB_REDIS_URL) {
    assertRedisDiagnosticsSafe();
    const redis = new Redis(WEB_REDIS_URL, {
      enableOfflineQueue: true,
      maxRetriesPerRequest: 1,
      connectTimeout: REDIS_TIMEOUT_MS,
      commandTimeout: REDIS_TIMEOUT_MS,
    });
    protectRedisReadyCheck(redis);
    redis.on('error', () => undefined);
    store = {
      async putOnce(key, value, expiresAt) {
        await redis.set(key, value, 'PXAT', expiresAt, 'NX');
      },
      get: (key) => redis.get(key),
    };
  } else if (process.env.NODE_ENV !== 'production') {
    store = localStore();
  }
  return store;
}

interface Target {
  readonly supplierId: string;
  readonly holdId: string;
}

function lookupKey(
  session: WebSession,
  binding: string,
  { supplierId, holdId }: Target,
  prefix = KEY_PREFIX,
): string {
  return prefix + requestDigest(session, prefix, { binding, supplierId, holdId });
}

/** Never store the signed token, the form, the applicant or a supplier's status. */
export async function rememberQualificationLookup(
  session: WebSession,
  binding: string,
  reference: Target & z.infer<typeof qualificationLookupFields>,
  expiresAt: number,
): Promise<void> {
  try {
    if (expiresAt <= Date.now()) return;
    const key = lookupKey(session, binding, reference);
    const { correlationId, capability } = reference;
    const fields = metadata.parse({ correlationId, capability, expiresAt });
    const integrity = requestDigest(session, RECORD_PURPOSE, { key, ...fields });
    await lookupStore()?.putOnce(key, JSON.stringify({ ...fields, integrity }), expiresAt);
  } catch {
    // The write was already dispatched. Preserve its ambiguity and signed reply.
  }
}

export async function readQualificationLookup(
  session: WebSession,
  binding: string,
  target: Target,
): Promise<z.infer<typeof metadata> | null> {
  try {
    const key = lookupKey(session, binding, target);
    const raw = await lookupStore()?.get(key);
    if (!raw || raw.length > MAX_RECORD_LENGTH) return null;
    const { integrity, ...fields } = stored.parse(JSON.parse(raw));
    if (fields.expiresAt <= Date.now()) return null;
    // Even another well-formed record copied into this slot must fail closed.
    const expected = requestDigest(session, RECORD_PURPOSE, { key, ...fields });
    return timingSafeEqual(Buffer.from(integrity), Buffer.from(expected)) ? fields : null;
  } catch {
    return null;
  }
}

const DECISION_KEY_PREFIX = 'rasta:web:supplier-qualification-decision-lookup:v1:';
const DECISION_RECORD_PURPOSE = 'supplier-qualification-decision-lookup-record';
export const supplierLookupId = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const decisionLookupFields = z.strictObject({
  qualificationId: supplierLookupId,
  state: z.enum(['APPROVED', 'REJECTED']),
  correlationId: qualificationLookupFields.shape.correlationId,
});
const decisionMetadata = decisionLookupFields.extend({ expiresAt: metadata.shape.expiresAt });

// A reload knows the supplier and hold, but may have lost even the application
// ID. Seal that ID and the intended decision under a key unique to this slot.
// Neither the signed token nor any form fields or service response are stored.
export async function rememberDecisionLookup(
  session: WebSession,
  binding: string,
  reference: Target & z.infer<typeof decisionLookupFields>,
  expiresAt: number,
): Promise<void> {
  try {
    if (expiresAt <= Date.now()) return;
    const key = lookupKey(session, binding, reference, DECISION_KEY_PREFIX);
    const { qualificationId, state, correlationId } = reference;
    const fields = decisionMetadata.parse({ qualificationId, state, correlationId, expiresAt });
    const value = seal(fields, requestDigest(session, DECISION_RECORD_PURPOSE, { key }));
    await lookupStore()?.putOnce(key, value, expiresAt);
  } catch {
    // A lost index cannot change the outcome or prevent the signed fallback.
  }
}

export async function readDecisionLookup(
  session: WebSession,
  binding: string,
  target: Target,
): Promise<z.infer<typeof decisionMetadata> | null> {
  try {
    const key = lookupKey(session, binding, target, DECISION_KEY_PREFIX);
    const raw = await lookupStore()?.get(key);
    if (!raw || raw.length > MAX_RECORD_LENGTH) return null;
    const fields = open(
      raw,
      requestDigest(session, DECISION_RECORD_PURPOSE, { key }),
      decisionMetadata,
    );
    return fields && fields.expiresAt > Date.now() ? fields : null;
  } catch {
    return null;
  }
}

const SUSPENSION_KEY_PREFIX = 'rasta:web:supplier-suspension-lookup:v1:';
const SUSPENSION_RECORD_PURPOSE = 'supplier-suspension-lookup-record';
export const suspensionLookupFields = z.strictObject({
  correlationId: qualificationLookupFields.shape.correlationId,
  command: z.enum(['SUSPEND', 'REINSTATE']),
  // SUSPEND is based on the previous episode, REINSTATE on the open one.
  suspensionId: supplierLookupId.nullable(),
});
const suspensionMetadata = suspensionLookupFields.extend({ expiresAt: metadata.shape.expiresAt });

// Keep only the fields needed to recreate the original signed reference. Bind
// the ciphertext to this hold so even a copied record cannot follow a replacement.
export async function rememberSuspensionLookup(
  session: WebSession,
  binding: string,
  reference: Target & z.infer<typeof suspensionLookupFields>,
  expiresAt: number,
): Promise<void> {
  try {
    if (expiresAt <= Date.now()) return;
    const key = lookupKey(session, binding, reference, SUSPENSION_KEY_PREFIX);
    const { command, suspensionId, correlationId } = reference;
    const fields = suspensionMetadata.parse({ command, suspensionId, correlationId, expiresAt });
    const value = seal(fields, requestDigest(session, SUSPENSION_RECORD_PURPOSE, { key }));
    await lookupStore()?.putOnce(key, value, expiresAt);
  } catch {
    // The signed response remains usable if this optional index is unavailable.
  }
}

export async function readSuspensionLookup(
  session: WebSession,
  binding: string,
  target: Target,
): Promise<z.infer<typeof suspensionMetadata> | null> {
  try {
    const key = lookupKey(session, binding, target, SUSPENSION_KEY_PREFIX);
    const raw = await lookupStore()?.get(key);
    if (!raw || raw.length > MAX_RECORD_LENGTH) return null;
    const fields = open(
      raw,
      requestDigest(session, SUSPENSION_RECORD_PURPOSE, { key }),
      suspensionMetadata,
    );
    return fields && fields.expiresAt > Date.now() ? fields : null;
  } catch {
    return null;
  }
}
