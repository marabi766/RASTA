import { createHmac } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import {
  amountMinorSchema,
  cursorPaginationSchema,
  DEFAULT_PAGE_SIZE,
  organizationIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { CSRF_FIELD, verifyCsrf } from './csrf';
import { webServerEnv } from './env';
import { callGateway } from './gateway';
import { pageContext } from './page-context';
import { isTenantRole, tokenPerson } from './realm-roles';
import { rfqEnabled } from './rfq-capability';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const POLICIES = '/v1/purchase-order-policies';
const PENDING = POLICIES + '/pending-platform-approval';
const OK = 200;
const CONFIRMATION_SECONDS = 5 * 60;
const FIRST_PENDING_VERSION = 2;
const MAX_STEPS = 20;
const MAX_LABEL = 200;
const MIN_REASON = 8;
const MAX_REASON = 500;
const unavailable = { kind: 'UNAVAILABLE' } as const;
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME' } as const;

const amount = amountMinorSchema.regex(/^[1-9][0-9]*$/);
const step = z
  .strictObject({
    stepOrder: z.int().positive(),
    authorityOrganizationId: organizationIdSchema,
    role: z.string().refine((role) => isTenantRole(role) && role !== 'AUDITOR'),
    label: z
      .string()
      .min(1)
      .max(MAX_LABEL)
      .refine((value) => value === value.trim()),
    minAmountMinor: amount.optional(),
    maxAmountMinor: amount.optional(),
  })
  .refine(
    ({ minAmountMinor: min, maxAmountMinor: max }) =>
      min === undefined ||
      max === undefined ||
      (amount.safeParse(min).success && amount.safeParse(max).success && BigInt(min) < BigInt(max)),
  );
const policyId = z.string().regex(/^POP_[0-9A-HJKMNP-TV-Z]{26}$/);
const receipt = z.strictObject({ id: policyId, version: z.int32().min(FIRST_PENDING_VERSION) });
const termsFields = {
  ...receipt.shape,
  organizationId: organizationIdSchema,
  authorOrganizationId: organizationIdSchema,
  workflowKey: z.literal('procurement.purchase_order'),
  steps: z
    .array(step)
    .min(1)
    .max(MAX_STEPS)
    .refine((rows) => rows.every((row, index) => row.stepOrder === index + 1)),
  createdAt: z.iso.datetime(),
  submittedAt: z.iso.datetime(),
};
const pending = z.strictObject({
  ...termsFields,
  status: z.literal('PENDING_PLATFORM_APPROVAL'),
  decidedAt: z.null(),
  rejectionReason: z.null(),
});
const reason = z.string().min(MIN_REASON).max(MAX_REASON);
const decided = z.strictObject({
  ...termsFields,
  status: z.enum(['ACTIVE', 'REJECTED']),
  decidedAt: z.iso.datetime(),
  rejectionReason: reason.nullable(),
});
const cursor = cursorPaginationSchema.shape.cursor
  .unwrap()
  .refine((value) => z.tuple([policyId, organizationIdSchema]).safeParse(value.split('.')).success);
const page = z
  .strictObject({
    items: z.array(pending).max(DEFAULT_PAGE_SIZE),
    nextCursor: cursor.nullable(),
  })
  .refine(({ items, nextCursor }) => {
    const keys = items.map((item) => item.id + '.' + item.organizationId);
    return (
      new Set(keys).size === keys.length && (nextCursor === null || nextCursor === keys.at(-1))
    );
  });

const pin = z.strictObject({ ...receipt.shape, terms: z.string(), submissionId: z.string() });
const fields = {
  [CSRF_FIELD]: z.string(),
  context: z.string(),
  confirmation: z.string(),
  confirmed: z.literal('yes'),
};
const decision = z.discriminatedUnion('action', [
  z.strictObject({ ...fields, action: z.literal('approve') }),
  z.strictObject({
    ...fields,
    action: z.literal('reject'),
    reason: z.string().trim().pipe(reason),
  }),
]);

type Pending = z.infer<typeof pending>;
type Decided = z.infer<typeof decided>;
type Queue = {
  kind: 'PENDING';
  items: (Pending & { confirmation: string })[];
  nextCursor: string | null;
};
type Outcome = { kind: Decided['status']; id: string; version: number };
interface PolicyReviewer {
  pending(session: WebSession, cursor?: string): Promise<Queue | typeof unavailable>;
  decide(
    session: WebSession,
    form: FormData,
  ): Promise<Outcome | typeof unavailable | typeof unknownOutcome>;
}

function active(session: WebSession): boolean {
  return (
    process.env.NODE_ENV === 'test' &&
    rfqEnabled() &&
    Number.isSafeInteger(session.accessTokenExpiresAt) &&
    session.accessTokenExpiresAt * 1000 > Date.now()
  );
}

function scope(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  const person = tokenPerson(session.accessToken);
  if (
    !active(session) ||
    !authority?.organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    !authority.roles.includes('SYSTEM_ADMIN') ||
    authority.roles.includes('AUDITOR')
  )
    return null;
  return 'rfq-policy-reviewer/' + person.actorId;
}

// A readable confirmation must not repeat amounts or labels. Bind both organizations
// as detail is addressed by ID alone and an ID can occur for more than one buyer.
function terms(view: Pending | Decided): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        POLICIES,
        view.id,
        view.organizationId,
        view.authorOrganizationId,
        view.workflowKey,
        view.steps,
        view.createdAt,
        view.submittedAt,
      ]),
    )
    .digest('base64url');
}

async function read<T>(
  session: WebSession,
  transport: typeof fetch,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  try {
    if (!active(session)) return null;
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
      fetchImpl: async (url, init) => {
        if (
          process.env.NODE_ENV !== 'test' ||
          init?.method !== 'GET' ||
          init.body !== undefined ||
          init.redirect !== 'manual'
        ) {
          throw new Error('Policy read unavailable');
        }
        refuseAlteredEnvironment(transport);
        const result = await transport(url, init);
        if (result.status !== OK) throw new Error('Policy read unavailable');
        return result;
      },
    });
    return active(session) ? (schema.safeParse(response.data).data ?? null) : null;
  } catch {
    return null;
  }
}

// ADR-070 §6 keeps these controllers isolated. There is no default or live transport.
// Only procurement holds the actor evidence needed to enforce independent review.
export function policyReviewer(command: typeof fetch | null = null): PolicyReviewer {
  const transport =
    process.env.NODE_ENV === 'test' && typeof command === 'function' ? command : null;
  return {
    async pending(current, after) {
      const session = { ...current };
      const purpose = transport && scope(session);
      if (!transport || !purpose || !cursor.optional().safeParse(after).success) return unavailable;
      const path = after === undefined ? PENDING : PENDING + '?cursor=' + encodeURIComponent(after);
      const queue = await read(session, transport, path, page);
      if (!queue || queue.nextCursor === after) return unavailable;
      const items = queue.items.map((row) => ({
        ...row,
        confirmation: signPayload(
          session,
          purpose,
          {
            id: row.id,
            version: row.version,
            terms: terms(row),
            submissionId: mintSubmissionId(session),
          },
          CONFIRMATION_SECONDS,
        ),
      }));
      return { kind: 'PENDING', items, nextCursor: queue.nextCursor };
    },

    async decide(current, form) {
      const session = { ...current };
      const purpose = transport && scope(session);
      if (
        !transport ||
        !purpose ||
        !verifyCsrf(session, form).ok ||
        form.get('context') !== pageContext(session) ||
        new Set(form.keys()).size !== Array.from(form.keys()).length
      )
        return unavailable;
      const input = decision.safeParse(Object.fromEntries(form)).data;
      if (!input) return unavailable;
      const proof = verifyPayload(session, purpose, input.confirmation, pin);
      if (!proof || !isBoundSubmissionId(proof.submissionId, session)) return unavailable;

      const detail = POLICIES + '/' + proof.id;
      const before = await read(session, transport, detail, pending);
      if (
        !before ||
        before.id !== proof.id ||
        before.version !== proof.version ||
        terms(before) !== proof.terms ||
        !verifyPayload(session, purpose, input.confirmation, pin)
      )
        return unavailable;

      const rejection = input.action === 'reject' ? input.reason : null;
      let accepted = false;
      const result = await writeThroughGateway(session, {
        path: detail + '/' + input.action,
        body: {
          expectedVersion: proof.version,
          ...(rejection === null ? {} : { reason: rejection }),
        },
        submissionId: proof.submissionId,
        schema: receipt,
        mapping: { paths: {} },
        fetchImpl: async (url, init) => {
          refuseAlteredEnvironment(transport);
          const response = await transport(url, init);
          accepted = response.status === OK;
          return response;
        },
      });
      if (result.kind !== 'CREATED') {
        return result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS'
          ? unknownOutcome
          : unavailable;
      }
      const { id, version } = result.data;
      if (!accepted || id !== proof.id || version !== proof.version + 1) return unknownOutcome;

      const after = await read(session, transport, detail, decided);
      if (
        !after ||
        after.id !== id ||
        after.version !== version ||
        terms(after) !== proof.terms ||
        after.status !== (rejection === null ? 'ACTIVE' : 'REJECTED') ||
        after.rejectionReason !== rejection
      )
        return unknownOutcome;
      return { kind: after.status, id, version };
    },
  };
}
