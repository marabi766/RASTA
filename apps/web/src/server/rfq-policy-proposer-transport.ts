import { createHmac } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import { amountMinorSchema, organizationIdSchema } from '@rasta/contracts';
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
import { isBoundSubmissionId, mintSubmissionId, SUBMISSION_FIELD } from './submission';
import { writeThroughGateway } from './write';

const POLICIES = '/v1/purchase-order-policies';
const CREATED = 201;
const OK = 200;
const DRAFT_VERSION = 1;
const SUBMITTED_VERSION = 2;
const CONFIRMATION_SECONDS = 5 * 60;
const MAX_STEPS = 20;
const MAX_LABEL = 200;
const MAX_STEPS_JSON = 64 * 1024;
const EXCLUDED = new Set(['SYSTEM_ADMIN', 'AUDITOR', 'SUPPLIER']);
const unavailable = { kind: 'UNAVAILABLE' } as const;
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME' } as const;

const amount = amountMinorSchema.regex(/^[1-9][0-9]*$/);
const step = z.strictObject({
  authorityOrganizationId: organizationIdSchema,
  role: z.string().refine((role) => isTenantRole(role) && role !== 'AUDITOR'),
  label: z.string().min(1).max(MAX_LABEL),
  minAmountMinor: amount.optional(),
  maxAmountMinor: amount.optional(),
});
const draftSteps = z
  .array(
    step
      .extend({ label: z.string().trim().pipe(step.shape.label) })
      .refine(
        ({ minAmountMinor: min, maxAmountMinor: max }) =>
          min === undefined ||
          max === undefined ||
          (amount.safeParse(min).success &&
            amount.safeParse(max).success &&
            BigInt(min) < BigInt(max)),
      ),
  )
  .min(1)
  .max(MAX_STEPS);
const fields = { [CSRF_FIELD]: z.string(), context: z.string() };
const createForm = z.strictObject({
  ...fields,
  [SUBMISSION_FIELD]: z.string(),
  organizationId: organizationIdSchema,
  steps: z.string().max(MAX_STEPS_JSON),
});
const submitForm = z.strictObject({
  ...fields,
  confirmation: z.string(),
  confirmed: z.literal('yes'),
});
const policyId = z.string().regex(/^POP_[0-9A-HJKMNP-TV-Z]{26}$/);
const receipt = z.strictObject({
  id: policyId,
  version: z.literal([DRAFT_VERSION, SUBMITTED_VERSION]),
});
const pin = z.strictObject({
  id: policyId,
  version: z.literal(DRAFT_VERSION),
  terms: z.string(),
  createdAt: z.iso.datetime(),
  submissionId: z.string(),
});
const detail = z.strictObject({
  ...receipt.shape,
  organizationId: organizationIdSchema,
  authorOrganizationId: organizationIdSchema,
  workflowKey: z.literal('procurement.purchase_order'),
  steps: z
    .array(step.extend({ stepOrder: z.int().positive() }))
    .min(1)
    .max(MAX_STEPS),
  status: z.enum(['DRAFT', 'PENDING_PLATFORM_APPROVAL']),
  createdAt: z.iso.datetime(),
  submittedAt: z.iso.datetime().nullable(),
  decidedAt: z.null(),
  rejectionReason: z.null(),
});

type Refusal = typeof unavailable | typeof unknownOutcome;
type Receipt = z.infer<typeof receipt>;
type Draft = { kind: 'DRAFT'; id: string; version: typeof DRAFT_VERSION; confirmation: string };
type Submitted = {
  kind: 'PENDING_PLATFORM_APPROVAL';
  id: string;
  version: typeof SUBMITTED_VERSION;
};
interface PolicyProposer {
  create(session: WebSession, form: FormData): Promise<Draft | Refusal>;
  submit(session: WebSession, form: FormData): Promise<Submitted | Refusal>;
}

function active(session: WebSession): boolean {
  return (
    process.env.NODE_ENV === 'test' &&
    rfqEnabled() &&
    Number.isSafeInteger(session.accessTokenExpiresAt) &&
    session.accessTokenExpiresAt * 1000 > Date.now()
  );
}

function scope(session: WebSession, form: FormData): string | null {
  const authority = sessionAuthority(session);
  const person = tokenPerson(session.accessToken);
  if (
    !active(session) ||
    !authority?.organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    !authority.roles.includes('UNION_ADMIN') ||
    authority.roles.some((role) => EXCLUDED.has(role)) ||
    !verifyCsrf(session, form).ok ||
    form.get('context') !== pageContext(session) ||
    new Set(form.keys()).size !== Array.from(form.keys()).length
  )
    return null;
  return `rfq-policy-proposer/${person.actorId}`;
}

// The signed confirmation is readable. Bind the digest to one policy so it also
// conceals whether two drafts have the same buyer, labels and thresholds.
function terms(id: string, organizationId: string, steps: z.infer<typeof detail>['steps']): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify([POLICIES, id, organizationId, steps]))
    .digest('base64url');
}

async function write(
  session: WebSession,
  transport: typeof fetch,
  path: string,
  body: object,
  submissionId: string,
  expectedStatus: number,
): Promise<Receipt | Refusal> {
  let accepted = false;
  const result = await writeThroughGateway(session, {
    path,
    body,
    submissionId,
    schema: receipt,
    mapping: { paths: {} },
    fetchImpl: async (url, init) => {
      refuseAlteredEnvironment(transport);
      const response = await transport(url, init);
      accepted = response.status === expectedStatus;
      return response;
    },
  });
  if (result.kind === 'CREATED') return accepted ? result.data : unknownOutcome;
  return result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS'
    ? unknownOutcome
    : unavailable;
}

// Read access alone is insufficient. Buyers can also see policies authored by another union.
async function verifiedCreationTime(
  session: WebSession,
  transport: typeof fetch,
  expected: Receipt,
  expectedTerms: string,
): Promise<string | null> {
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `${POLICIES}/${expected.id}`,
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
    const view = detail.safeParse(response.data).data;
    if (
      !view ||
      view.id !== expected.id ||
      view.version !== expected.version ||
      view.authorOrganizationId !== sessionAuthority(session)?.organizationId ||
      terms(view.id, view.organizationId, view.steps) !== expectedTerms
    )
      return null;
    const draft = expected.version === DRAFT_VERSION;
    if (
      view.status !== (draft ? 'DRAFT' : 'PENDING_PLATFORM_APPROVAL') ||
      (view.submittedAt === null) !== draft
    )
      return null;
    return view.createdAt;
  } catch {
    return null;
  }
}

// ADR-070 §6. No production binding, fallback fetch or platform decision.
export function policyProposer(command: typeof fetch | null = null): PolicyProposer {
  const transport =
    process.env.NODE_ENV === 'test' && typeof command === 'function' ? command : null;
  return {
    async create(current, form) {
      const session = { ...current };
      const purpose = transport && scope(session, form);
      if (!transport || !purpose) return unavailable;
      const input = createForm.safeParse(Object.fromEntries(form)).data;
      if (!input || !isBoundSubmissionId(input[SUBMISSION_FIELD], session)) return unavailable;
      let steps: z.infer<typeof draftSteps>;
      try {
        steps = draftSteps.parse(JSON.parse(input.steps));
      } catch {
        return unavailable;
      }
      const body = { organizationId: input.organizationId, steps };
      const row = await write(session, transport, POLICIES, body, input[SUBMISSION_FIELD], CREATED);
      if ('kind' in row) return row;
      if (row.version !== DRAFT_VERSION) return unknownOutcome;
      const digest = terms(
        row.id,
        body.organizationId,
        steps.map((s, i) => ({ ...s, stepOrder: i + 1 })),
      );
      const createdAt = await verifiedCreationTime(session, transport, row, digest);
      if (!createdAt) return unknownOutcome;
      const confirmation = signPayload(
        session,
        purpose,
        {
          ...row,
          terms: digest,
          createdAt,
          submissionId: mintSubmissionId(session),
        },
        CONFIRMATION_SECONDS,
      );
      return { kind: 'DRAFT', id: row.id, version: row.version, confirmation };
    },
    async submit(current, form) {
      const session = { ...current };
      const purpose = transport && scope(session, form);
      if (!transport || !purpose) return unavailable;
      const input = submitForm.safeParse(Object.fromEntries(form)).data;
      if (!input) return unavailable;
      const proof = verifyPayload(session, purpose, input.confirmation, pin);
      if (!proof || !isBoundSubmissionId(proof.submissionId, session)) return unavailable;
      // Recheck the confirmed draft. Only its signed version can be sent, even
      // if another writer advances the policy between this read and the POST.
      const before = await verifiedCreationTime(session, transport, proof, proof.terms);
      if (
        before !== proof.createdAt ||
        !active(session) ||
        !verifyPayload(session, purpose, input.confirmation, pin)
      )
        return unavailable;
      const row = await write(
        session,
        transport,
        `${POLICIES}/${proof.id}/submit`,
        { expectedVersion: proof.version },
        proof.submissionId,
        OK,
      );
      if ('kind' in row) return row;
      if (row.id !== proof.id || row.version !== SUBMITTED_VERSION) return unknownOutcome;
      const after = await verifiedCreationTime(session, transport, row, proof.terms);
      if (after !== proof.createdAt) return unknownOutcome;
      return { kind: 'PENDING_PLATFORM_APPROVAL', id: row.id, version: row.version };
    },
  };
}
