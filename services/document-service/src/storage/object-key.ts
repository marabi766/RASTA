import { ulid } from 'ulid';
import type { DocumentClass } from '../content/policy';

/**
 * Server-owned object keys.
 *
 * ADR-014 is explicit: "کلید شیء از ULID سرور تولید می‌شود، نه از نام فایل
 * کاربر — دفاع Path Traversal". Nothing a client sends contributes a single
 * character to the key, which is what makes traversal impossible by
 * construction rather than by filtering: there is no user input in the path to
 * sanitise, so there is no sanitiser to get wrong.
 *
 * The organization prefix is deliberate and does two things. It makes a key
 * self-describing for an operator reading a bucket listing, and it gives
 * {@link matchesStagingObjectKey} a way to check the stored key against
 * the authorized upload intent before finalization touches storage.
 */

/** The prefix under which every object this service owns is written. */
export const KEY_ROOT = 'documents';

export function buildObjectKey(organizationId: string, documentClass: DocumentClass): string {
  // ULID rather than UUID for the same reason the rest of the platform uses
  // it: the leading 48 bits are a millisecond timestamp, so a lexicographic
  // bucket listing comes out in time order without an index. Within a single
  // millisecond the suffix is random and the order among those is arbitrary —
  // which is irrelevant for browsing and is *why* it is safe as a key: the
  // random part is what makes a key unguessable.
  return `${KEY_ROOT}/${organizationId}/${documentClass}/${ulid()}`;
}

/**
 * The prefix a sealed object lives under.
 *
 * Distinct from {@link KEY_ROOT} in the one way that matters: no upload
 * credential this service issues is ever signed for a key under this prefix
 * — `createUploadUrl` is called in exactly one place (`requestUploadUrl`),
 * always with a key from {@link buildObjectKey}. A signed PUT URL authorizes
 * writes to the one key it was signed for, so a key nothing was ever signed
 * for cannot be overwritten by any credential a client can hold, however
 * long that credential's TTL runs.
 */
export const KEY_ROOT_SEALED = 'documents-sealed';
const MAX_KEY_LENGTH = 512;
// A 128-bit ULID has only three significant bits in its first base32 digit.
const ULID_SUFFIX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ORGANIZATION_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * A fresh, unguessable key for the bytes `finalize` just inspected.
 *
 * Called once per document, after the uploaded object has been read back and
 * validated — never before, and never reused. The document row's `objectKey`
 * becomes this key, not the one the upload credential could write to, which
 * is what makes the served bytes and the scanned bytes provably the same
 * object rather than merely the same object *key*.
 */
export function buildSealedObjectKey(organizationId: string, documentClass: DocumentClass): string {
  return `${KEY_ROOT_SEALED}/${organizationId}/${documentClass}/${ulid()}`;
}

function matchesObjectKey(
  root: typeof KEY_ROOT | typeof KEY_ROOT_SEALED,
  objectKey: string,
  organizationId: string,
  documentClass: DocumentClass,
): boolean {
  if (objectKey.length > MAX_KEY_LENGTH) return false;
  const segments = objectKey.split('/');
  return (
    segments.length === 4 &&
    segments[0] === root &&
    segments[1] === organizationId &&
    ORGANIZATION_SEGMENT.test(organizationId) &&
    segments[2] === documentClass &&
    ULID_SUFFIX.test(segments[3] ?? '')
  );
}

/** Only an upload key for the authorized intent can be sealed. */
export function matchesStagingObjectKey(
  objectKey: string,
  organizationId: string,
  documentClass: DocumentClass,
): boolean {
  return matchesObjectKey(KEY_ROOT, objectKey, organizationId, documentClass);
}

/** Bind storage access to the authorized row, including for platform operators. */
export function matchesSealedObjectKey(
  objectKey: string,
  organizationId: string,
  documentClass: DocumentClass,
): boolean {
  return matchesObjectKey(KEY_ROOT_SEALED, objectKey, organizationId, documentClass);
}

/**
 * Whether a key was issued for this organization.
 *
 * Compared against the whole segment rather than with `startsWith`, so
 * `ORG-A` cannot match a key belonging to `ORG-ABC`.
 */
export function keyBelongsTo(objectKey: string, organizationId: string): boolean {
  const segments = objectKey.split('/');
  return segments.length === 4 && segments[0] === KEY_ROOT && segments[1] === organizationId;
}

/**
 * Checks staging path shape only. Use {@link matchesStagingObjectKey} to
 * validate a key against an authorized intent before storage access.
 */
export function isWellFormedKey(objectKey: string): boolean {
  if (objectKey.length === 0 || objectKey.length > MAX_KEY_LENGTH) return false;
  if (objectKey.includes('..') || objectKey.includes('\\')) return false;
  if (objectKey.startsWith('/') || objectKey.endsWith('/')) return false;

  const segments = objectKey.split('/');
  if (segments.length !== 4) return false;
  if (segments.some((segment) => segment.length === 0)) return false;
  return segments[0] === KEY_ROOT;
}
