import { z } from 'zod';

import { open, seal, type WebSession } from './session';
import { submissionBinding } from './submission';
import { lookupStore } from './supplier-submission-recovery';
import { requestDigest } from './unresolved-request';

const KEY_PREFIX = 'rasta:web:supplier-registration-lookup:v1:';
const RECORD_PURPOSE = 'supplier-registration-lookup-record';
const MAX_RECORD_LENGTH = 512;

// The purpose identifies the platform actor. The login also binds the subject,
// pinned organization and CSRF nonce. Keep all of them out of Redis keys.
function lookupKey(session: WebSession, purpose: string, holdId: string): string {
  const login = submissionBinding(session).session;
  return KEY_PREFIX + requestDigest(session, KEY_PREFIX, { login, purpose, holdId });
}

/** Keep only the original signed reference, encrypted separately for each hold. */
export async function rememberRegistrationLookup(
  session: WebSession,
  purpose: string,
  holdId: string,
  token: string,
  expiresAt: number,
): Promise<void> {
  try {
    if (expiresAt <= Date.now()) return;
    const key = lookupKey(session, purpose, holdId);
    const value = seal(token, requestDigest(session, RECORD_PURPOSE, { key }));
    await lookupStore()?.putOnce(key, value, expiresAt);
  } catch {
    // Losing the index must not turn an ambiguous write into a retry or lose its signed fallback.
  }
}

/** The caller must still verify the signature, deadline, authority and current hold. */
export async function readRegistrationLookup(
  session: WebSession,
  purpose: string,
  holdId: string,
): Promise<string | null> {
  try {
    const key = lookupKey(session, purpose, holdId);
    const raw = await lookupStore()?.get(key);
    if (!raw || raw.length > MAX_RECORD_LENGTH) return null;
    // Reject damaged records even when the decoder would ignore stray bytes.
    if (Buffer.from(raw, 'base64url').toString('base64url') !== raw) return null;
    return open(raw, requestDigest(session, RECORD_PURPOSE, { key }), z.string());
  } catch {
    return null;
  }
}
