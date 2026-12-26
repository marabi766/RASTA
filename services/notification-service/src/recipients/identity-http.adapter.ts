import {
  InternalHttpClient,
  exchangeWithDeadline,
  readBoundedText,
  type InternalSender,
} from '@rasta/nest-common';
import { z } from 'zod';
import { readUrl } from '@rasta/config';
import type { InternalTokenService } from '@rasta/nest-common';
import { IDENTITY_SERVICE, SERVICE_NAME } from '../config/env';
import { RESOLUTION_FAILURE_REASONS } from '../observability/metrics';
import {
  RecipientResolutionError,
  type RecipientCandidate,
  type RecipientPort,
  type RecipientQuery,
  type RecipientResolution,
} from './recipient.port';

/** Byte ceiling of the peer's answer, decoded (PR #722 r1 F1). */
const MAX_ANSWER_BYTES = 1024 * 1024;

/**
 * Recipient resolution over identity-service's REST API (ADR-054 § 1).
 *
 * ```
 * GET /v1/users?role=FLEET_MANAGER&status=ACTIVE&limit=200
 * X-Internal-Token: <SERVICE token, aud=identity-service, signed org_id>
 * ```
 *
 * ## Authentication
 *
 * Each call carries an internal token minted for exactly this target and
 * exactly one organization, with the tenant **inside the signature**
 * (ADR-035). identity-service's `AuthGuard` scopes the membership query from
 * that claim, so this adapter cannot ask about an organization the token was
 * not minted for. `X-Organization-Id` is deliberately not sent: it would add
 * no authority and one more way for two values to disagree.
 *
 * Calls do not go through the gateway, which mints `RELAY` tokens and never
 * `SERVICE` ones — precisely so the component exposed to outside traffic
 * cannot forge a service identity (D-007).
 *
 * ## What is kept from the response, and what is not
 *
 * identity's user view carries `email`, `phone` and names. The response schema
 * below is a non-strict Zod object and Zod **strips** keys it does not
 * declare, so the declared list is the whole of what enters this process.
 *
 * That list used to be `id`, `status` and `roles`, and this comment used to
 * say no address enters the data model at all. NTF-004 is the story it named:
 * an email channel has to know where to write, so `email` is declared now and
 * nothing else is. `phone` stays undeclared — Q-15 has no answer and there is
 * no SMS adapter, so a number kept "for later" would be personal data this
 * service holds for a purpose it cannot name.
 *
 * The address is used for exactly two things: `email_snapshot` on the
 * recipient resolution, and addressing the message. It is never logged. The
 * platform redactor does not cover `email` (ADR-054 § 10.6), so this service
 * scrubs it in its own logger, and `scrub.spec.ts` is what holds that to
 * account.
 */

const userPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().min(1),
      status: z.string(),
      roles: z.array(z.string()).prefault([]),
      // Optional rather than required: an identity deployment that stops
      // returning addresses has to degrade to "nobody is emailable", not to a
      // malformed-response failure that stops the in-app half working too.
      email: z.string().email().optional(),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
  hasMore: z.boolean().prefault(false),
});

/** identity caps a page at `MAX_PAGE_SIZE` (200); asking for more is a 400. */
const PAGE_SIZE = 200;

/** A bound on pages per role, so a pathological cursor cannot loop forever. */
const MAX_PAGES_PER_ROLE = 50;

export interface IdentityHttpOptions {
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

export class IdentityHttpRecipientAdapter implements RecipientPort {
  constructor(
    private readonly options: IdentityHttpOptions,
    private readonly tokens: InternalTokenService,
    // Absent: internalFetch's own fetch, the only raw one (Q-155 boundary).
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async resolve(query: RecipientQuery): Promise<RecipientResolution> {
    const merged = new Map<string, RecipientCandidate>();
    const excludedUsers = new Set<string>();

    // Minted once per resolution and reused across roles and pages: the same
    // target, the same organization, and a TTL far longer than the call. The
    // sender holds it; this adapter never sees the token itself.
    const sender = await new InternalHttpClient(this.tokens, this.fetchImpl).authorize({
      from: SERVICE_NAME,
      to: IDENTITY_SERVICE,
      purpose: 'SERVICE',
      organizationId: query.organizationId,
    });

    for (const role of query.roles) {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES_PER_ROLE; page += 1) {
        const result = await this.fetchPage(sender, role, cursor, query.correlationId);
        const nextCursor = result.hasMore ? result.nextCursor : undefined;
        if (result.hasMore && (!nextCursor?.trim() || seenCursors.has(nextCursor))) {
          throw new RecipientResolutionError(
            RESOLUTION_FAILURE_REASONS.MALFORMED_RESPONSE,
            'identity-service returned a missing or repeated continuation cursor',
          );
        }

        // A denial on any fetched page overrides earlier and later grants.
        // Check the whole page before a full list can short-circuit the scan.
        if (query.excludedRoles?.length) {
          for (const user of result.items) {
            if (
              user.status !== 'ACTIVE' ||
              query.excludedRoles.some((excluded) => user.roles.includes(excluded))
            ) {
              excludedUsers.add(user.id);
              merged.delete(user.id);
            }
          }
        }

        for (const user of result.items) {
          // Verify both filters before a row can claim a user's address or
          // count toward the limit, even if identity ignored the query.
          if (user.status !== 'ACTIVE' || !user.roles.includes(role)) continue;
          if (excludedUsers.has(user.id)) continue;
          if (query.matchesUser) {
            if (!query.matchesUser(user.id, user.roles)) continue;
            return { recipients: [{ userId: user.id, role, email: null }], truncated: false };
          }
          if (merged.has(user.id)) continue;
          if (merged.size >= query.limit)
            return { recipients: [...merged.values()], truncated: true };
          merged.set(user.id, { userId: user.id, role, email: user.email ?? null });
        }

        if (!nextCursor) break;
        // Only an extra eligible user proves truncation. An unfinished scan must retry.
        if (page + 1 === MAX_PAGES_PER_ROLE) {
          throw new RecipientResolutionError(
            RESOLUTION_FAILURE_REASONS.MALFORMED_RESPONSE,
            'identity-service still indicated more users at the page limit',
          );
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    return { recipients: [...merged.values()], truncated: false };
  }

  private async fetchPage(
    sender: InternalSender,
    role: string,
    cursor: string | undefined,
    correlationId: string,
  ): Promise<z.infer<typeof userPageSchema>> {
    // Against a base read by the shared reader: `new URL`'s own error keeps the
    // base on `.base`, and an uncaught throw prints it (#385 r5).
    const url = readUrl('/v1/users', {
      base: this.options.baseUrl,
      refusal: 'IDENTITY_SERVICE_URL cannot be read as a URL; its value is not repeated',
    });
    url.searchParams.set('role', role);
    url.searchParams.set('status', 'ACTIVE');
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (cursor) url.searchParams.set('cursor', cursor);

    // One deadline for the whole exchange, body included: identity answering
    // `200` and then stalling would otherwise hold this batch — and, with it,
    // every later tick of the worker, which skips while a batch is in flight.
    // Parsed inside the exchange, so its deadline check before it returns
    // covers parsing too (PR #722 r2 F2).
    let answer: { ok: boolean; status: number; json: { readonly value: unknown } | undefined };
    try {
      answer = await exchangeWithDeadline(
        this.options.timeoutMs,
        (signal) =>
          sender.send(url, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'x-correlation-id': correlationId,
            },
            signal,
          }),
        // A refusal's body is not read: the status is the only detail kept, and
        // the boundary cancels the body it finds unread.
        async (response) => ({
          ok: response.ok,
          status: response.status,
          json: response.ok
            ? parseJson(await readBoundedText(response, MAX_ANSWER_BYTES))
            : undefined,
        }),
      );
    } catch (error) {
      // The error object is not forwarded: depending on the runtime it can
      // carry the request URL and headers, and the header is the token.
      const reason =
        error instanceof Error && error.name === 'AbortError'
          ? RESOLUTION_FAILURE_REASONS.TIMEOUT
          : RESOLUTION_FAILURE_REASONS.UNREACHABLE;
      throw new RecipientResolutionError(reason, `identity-service GET /v1/users did not complete`);
    }

    if (!answer.ok) {
      // 401/403 (the token or the allowlist), 404 (a route that moved), 5xx
      // — all retryable from this side, all the same class: identity refused
      // to answer. The status is the only detail kept; the body is not read.
      throw new RecipientResolutionError(
        RESOLUTION_FAILURE_REASONS.REFUSED,
        `identity-service answered ${answer.status}`,
      );
    }

    const parsed = answer.json?.value;
    if (answer.json === undefined) {
      throw new RecipientResolutionError(
        RESOLUTION_FAILURE_REASONS.MALFORMED_RESPONSE,
        'identity-service answered with a body that is not JSON',
      );
    }

    const page = userPageSchema.safeParse(parsed);
    if (!page.success) {
      throw new RecipientResolutionError(
        RESOLUTION_FAILURE_REASONS.MALFORMED_RESPONSE,
        'identity-service answered with a shape this adapter does not recognise',
      );
    }
    return page.data;
  }
}

/** The parsed body, or `undefined` when it is not JSON. */
function parseJson(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}
