import { createHmac, timingSafeEqual } from 'node:crypto';

import { notFound } from 'next/navigation';

import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { RELEASE_QUERY } from '@/lib/release-messages';

import { contextTagFor } from './context-tag';
import { webServerEnv } from './env';
import { tokenPerson } from './realm-roles';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';

/**
 * The one boundary between a page and its URL's query (PR 405 review 2, F2).
 *
 * Every page reads its query through `pageParams` or `pageParamsWithContext`.
 * A guard spec rejects direct reads of `searchParams` (`page-context.spec.ts`).
 * Only a matching `ctx` preserves filters, cursors, selections and confirmations.
 * Other links yield empty params. Pages can still distinguish a bare path
 * from a rejected link before fetching a record by its path ID.
 *
 * Every URL the portal draws with a query carries the tag (`pageHref`, or
 * `contextHref` with the `context` a page hands its screen), so navigation
 * within one organization works as before and nothing drawn for another does.
 * Confirmations are signed with the organization too (`signed-payload.ts`), so
 * one cannot be carried across even with a tag that matches.
 *
 * The tag is a keyed digest of the organization alone: it reveals nothing,
 * cannot be made without the server's secret, and is the same for every
 * person of that organization — a link shared within it keeps its filters.
 */

type Params = Record<string, string | string[] | undefined>;

/** What `pageParams` hands a page: the query without the context tag and without the release outcome. */
export type PageParams = Readonly<Params>;

/** Only a valid tag carries query state. A bare link has no tag at all. */
export type PageParamsResult = Readonly<{
  kind: 'bare' | 'valid' | 'rejected';
  params: PageParams;
  /** Only a refusal hint; never forward an unbound payment selection. */
  rejectedRefundCase?: true;
}>;

/** The `release` token of each handed-over query, reachable by `releaseTokenOf` and nothing else. */
const RELEASE_TOKENS = new WeakMap<object, unknown>();

/** `release-feedback.ts`'s door to the signed outcome; a query it did not hand over has none. */
export function releaseTokenOf(params: PageParams): unknown {
  return RELEASE_TOKENS.get(params);
}

/** The tag of the organization this session acts for. Throws for one that cannot be told. */
export function pageContext(session: WebSession): string {
  return contextTagFor(webServerEnv().WEB_SESSION_SECRET, actingOrganizationId(session));
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const NOTICE_OWNER = 'noticeOwner';

function noticeOwnerTag(session: WebSession): string | undefined {
  const actor = tokenPerson(session.accessToken)?.actorId;
  const organization = actingOrganizationId(session);
  if (!actor || !organization) return undefined;
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify(['rasta-web/notice-owner/v1', organization, session.subject, actor]))
    .digest('base64url');
}

/** Personal notices must stop before a page falls back to another owner's default view. */
export function personalNoticeHref(
  session: WebSession,
  path: string,
  params: Readonly<Record<string, string | null | undefined>> = {},
): string | undefined {
  const owner = noticeOwnerTag(session);
  return owner ? pageHref(session, path, { ...params, [NOTICE_OWNER]: owner }) : undefined;
}

/**
 * Whether `received` is the tag `expected`. Anything that is not a canonical
 * base64url text of the tag's length in BYTES is no tag — a malformed one
 * resets the page like an unknown one (PR 405 review 3, R3: `é` sixteen times
 * has the tag's length in characters and twice it in bytes, and
 * `timingSafeEqual` throws on buffers of different lengths). Only two buffers
 * of the same length are compared, in constant time.
 */
function sameTag(received: unknown, expected: string): boolean {
  if (typeof received !== 'string' || received.length !== expected.length) return false;
  if (!BASE64URL.test(received)) return false;
  const bytes = Buffer.from(received, 'base64url');
  const want = Buffer.from(expected, 'base64url');
  // Spare bits let several texts decode to the same bytes; only the canonical one was drawn.
  if (bytes.toString('base64url') !== received) return false;
  return bytes.length === want.length && timingSafeEqual(bytes, want);
}

/**
 * The page's query, when it was drawn for the organization this session acts
 * for — without the tag itself; nothing at all otherwise.
 */
export async function pageParams(
  session: WebSession,
  searchParams: Promise<Params> | Params,
): Promise<PageParams> {
  return handOver(session, await searchParams);
}

/**
 * For routes that also read a record named in the path. Check for `rejected`
 * before fetching it, even when the sanitized query would be empty either way.
 */
export async function pageParamsWithContext(
  session: WebSession,
  searchParams: Promise<Params> | Params,
): Promise<PageParamsResult> {
  const query = await searchParams;
  const result = validateQuery(session, query);
  // A wallet deep link must not silently open the actionable queue when its
  // context was lost. Preserve only the refusal, never the untrusted fields.
  if (result.kind !== 'valid' && query.refundCase !== undefined) {
    return { kind: 'rejected', params: {}, rejectedRefundCase: true };
  }
  return result;
}

/** `pageParams` for a query already awaited. */
export function handOver(session: WebSession, query: Params): PageParams {
  return validateQuery(session, query).params;
}

function validateQuery(session: WebSession, query: Params): PageParamsResult {
  // Resolve the session's pinned organization even for a bare link.
  const expected = pageContext(session);
  const tag = query[CONTEXT_PARAM];
  const valid = sameTag(tag, expected);
  if (query[NOTICE_OWNER] !== undefined) {
    const owner = noticeOwnerTag(session);
    if (!valid || !owner || !sameTag(query[NOTICE_OWNER], owner)) notFound();
  }
  if (tag === undefined) return { kind: 'bare', params: {} };
  if (!valid) return { kind: 'rejected', params: {} };
  const params: PageParams = Object.fromEntries(
    Object.entries(query).filter(
      ([name]) => name !== CONTEXT_PARAM && name !== RELEASE_QUERY && name !== NOTICE_OWNER,
    ),
  );
  // The release outcome is signed and read by one function; to a page the key does not exist.
  const token = query[RELEASE_QUERY];
  RELEASE_TOKENS.set(params, Array.isArray(token) ? token[0] : token);
  return { kind: 'valid', params };
}

/** `path` with `params`, bound to the organization this session acts for. */
export function pageHref(
  session: WebSession,
  path: string,
  params: Readonly<Record<string, string | null | undefined>> = {},
): string {
  return contextHref(pageContext(session), path, params);
}
