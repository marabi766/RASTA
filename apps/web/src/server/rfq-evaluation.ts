import { createHash, createHmac } from 'node:crypto';
import { ID_PREFIXES, isoDateTime, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import {
  DISQUALIFICATION_REASONS,
  RECUSAL_REASONS,
  parseRfqScore,
  parseScoreRevision,
} from '@/lib/rfq-evaluation';
import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { tokenPerson } from './realm-roles';
import { rfqIdSchema } from './rfq-links';
import {
  MAX_CRITERIA,
  canRequestEvaluation,
  canRequestReview,
  fetchBuyerEvaluation,
  fetchOwnDisqualification,
  fetchRfq,
  rfqDetailSchema,
  type BuyerEvaluation,
  type BuyerReview,
  type RfqDetail,
} from './rfqs';
import type { WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-evaluation';
function evaluationPurpose(actorId: string): string {
  return `${PURPOSE}:${actorId}`;
}

const RELOAD = { kind: 'RELOAD' } as const;
const baselineSchema = z.object({
  organizationId: z.string().min(1),
  id: rfqIdSchema,
  quotationId: seedIdSchema(ID_PREFIXES.quotation),
  version: z.number().int().positive(),
  revisions: z.array(z.number().int().nonnegative()).min(1).max(MAX_CRITERIA),
  criteriaDigest: z.string(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export interface EvaluationFields {
  csrfToken: string;
  baseline: string;
  revisions: number[];
}

// The audited matrix read checks live evaluator permissions and conflicts.
// Only an opened review supplies the quotation IDs, never a browser parameter.
export async function prepareEvaluations(
  session: WebSession,
  rfq: RfqDetail,
  review: BuyerReview,
): Promise<ReadonlyMap<string, EvaluationFields | null> | null> {
  if (!review.opened || review.rfqId !== rfq.id || !canRequestEvaluation(session, rfq)) return null;
  const evaluator = tokenPerson(session.accessToken);
  if (!evaluator?.platformUser || !evaluator.actorId) return null;
  const matrix = await fetchBuyerEvaluation(session, rfq);
  if (matrix.kind !== 'OK') return null;
  const ids = new Set(review.items.map((item) => item.quotationId));
  const unranked = new Set(ids);
  for (const row of matrix.data.rows) if (!unranked.delete(row.quotationId)) return null;
  const own = new Map(
    matrix.data.ownScoring.map(({ quotationId, revisions }) => [quotationId, revisions]),
  );
  for (const id of own.keys()) if (!ids.has(id)) return null;
  // Only qualified bids can have scoring history, including a recusal.
  if (
    matrix.data.readinessBlockedBy === 'PENDING_QUALIFICATION' &&
    !Array.from(unranked).some((id) => !own.has(id))
  )
    return null;
  if (matrix.data.readinessBlockedBy === 'INCOMPLETE_SCORING' && !unranked.size) return null;
  const forms = new Map<string, EvaluationFields | null>();
  for (const id of ids) {
    const cells = own.get(id);
    if (cells === null) {
      forms.set(id, null);
      continue;
    }
    const byCode = new Map(cells?.map(({ criterionCode, revision }) => [criterionCode, revision]));
    const revisions = rfq.criteria.map(({ code }) => byCode.get(code) ?? 0);
    forms.set(id, mintEvaluation(session, evaluator.actorId, rfq, id, revisions));
  }
  return forms;
}

// Keep the signed payload bounded even with 50 long codes. Pin their order to the revision vector.
function criteriaDigest(rfq: RfqDetail): string {
  return createHash('sha256')
    .update(JSON.stringify(rfq.criteria.map(({ code }) => code)))
    .digest('base64url');
}

function mintEvaluation(
  session: WebSession,
  actorId: string,
  rfq: RfqDetail,
  quotationId: string,
  revisions: number[],
): EvaluationFields {
  const now = Date.now();
  const ttl = demandReplayWindowSeconds();
  return {
    csrfToken: session.csrfToken,
    revisions,
    baseline: signPayload(
      session,
      evaluationPurpose(actorId),
      {
        organizationId: rfq.organizationId,
        id: rfq.id,
        quotationId,
        version: rfq.version,
        criteriaDigest: criteriaDigest(rfq),
        revisions,
        submissionId: mintSubmissionId(session),
        issuedAt: now,
        deadline: now + ttl * 1000,
      },
      ttl,
      now,
    ),
  };
}

const inputSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('QUALIFIED') }),
  z.strictObject({
    decision: z.literal('DISQUALIFIED'),
    reasonCode: z.enum(Object.keys(DISQUALIFICATION_REASONS)),
  }),
  z.strictObject({
    decision: z.literal('RECUSED'),
    reasonCode: z.enum(Object.keys(RECUSAL_REASONS)),
  }),
  z.strictObject({
    decision: z.literal('SCORED'),
    criterionCode: z.string().min(1).max(50),
    score: z.string().max(32),
    expectedRevision: z.string().max(16),
  }),
]);
type Input = z.infer<typeof inputSchema>;
type Command =
  | { kind: 'QUALIFICATION'; qualified: true }
  | { kind: 'QUALIFICATION'; qualified: false; reasonCode: string }
  | { kind: 'RECUSAL'; reasonCode: string }
  | { kind: 'SCORE'; criterionCode: string; scoreScaled: number; expectedRevision: number };

function command(input: Input, rfq: RfqDetail, revisions: readonly number[]): Command | null {
  switch (input.decision) {
    case 'QUALIFIED':
      return { kind: 'QUALIFICATION', qualified: true };
    case 'DISQUALIFIED':
      return { kind: 'QUALIFICATION', qualified: false, reasonCode: input.reasonCode };
    case 'RECUSED':
      return { kind: 'RECUSAL', reasonCode: input.reasonCode };
    case 'SCORED': {
      const index = rfq.criteria.findIndex((c) => c.code === input.criterionCode);
      const criterion = rfq.criteria[index];
      if (!criterion) return null;
      const scoreScaled = parseRfqScore(input.score, criterion);
      const expectedRevision = revisions[index];
      if (
        scoreScaled === null ||
        expectedRevision === undefined ||
        parseScoreRevision(input.expectedRevision) !== expectedRevision
      )
        return null;
      return { kind: 'SCORE', criterionCode: criterion.code, scoreScaled, expectedRevision };
    }
  }
}

// The signed form's random submission ID is sent as Idempotency-Key. A receipt alone
// must not allow enumeration of low-entropy scores or link repeated scores across forms.
function scoreCommandTag(
  stamp: z.infer<typeof baselineSchema>,
  operation: Extract<Command, { kind: 'SCORE' }>,
): string {
  return createHmac('sha256', stamp.submissionId)
    .update(
      JSON.stringify([
        'rfq-score:v1',
        stamp.organizationId,
        stamp.id,
        stamp.quotationId,
        operation.criterionCode,
        operation.scoreScaled,
        operation.expectedRevision,
      ]),
    )
    .digest('hex');
}

function decisionCommandTag(
  stamp: z.infer<typeof baselineSchema>,
  actorId: string,
  input: Input,
): string {
  return createHmac('sha256', stamp.submissionId)
    .update(
      JSON.stringify([
        'rfq-decision:v1',
        stamp.organizationId,
        actorId,
        stamp.id,
        stamp.quotationId,
        input.decision,
        'reasonCode' in input ? input.reasonCode : null,
      ]),
    )
    .digest('hex');
}

export type EvaluationResult =
  | typeof RELOAD
  | { kind: 'UNCONFIRMED'; correlationId: string; evaluationCheck?: string }
  | { kind: 'RECORDED'; decision: Input['decision']; scoreRevision: number | null };

const checkSchema = baselineSchema.extend({
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('SCORE'), criterionCode: z.string().min(1).max(50) }),
    z.strictObject({ kind: z.literal('RECUSAL') }),
    z.strictObject({ kind: z.literal('DISQUALIFICATION') }),
  ]),
});
const checkPurpose = (actorId: string): string => `rfq-evaluation-check:${actorId}`;
export type EvaluationCheck =
  | { status: 'UNAVAILABLE' }
  | { status: 'RECUSED' | 'DISQUALIFIED' | 'NOT_SEEN' }
  | { status: 'UNCHANGED' | 'ADVANCED'; revision: number };

async function loadEvaluation(
  session: WebSession,
  stamp: z.infer<typeof baselineSchema>,
): Promise<{ rfq: RfqDetail; replayDeadline: number } | null> {
  if (!canRequestReview(session, stamp) || !isBoundSubmissionId(stamp.submissionId, session))
    return null;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (Date.now() >= replayDeadline) return null;
  const current = await fetchRfq(session, stamp.id, 'BUYER');
  if (
    current.kind !== 'OK' ||
    current.data.version !== stamp.version ||
    criteriaDigest(current.data) !== stamp.criteriaDigest ||
    !canRequestEvaluation(session, current.data) ||
    Date.now() >= replayDeadline
  )
    return null;
  return { rfq: current.data, replayDeadline };
}

export async function readEvaluationStatus(
  session: WebSession,
  form: FormData,
): Promise<EvaluationCheck> {
  const unavailable = { status: 'UNAVAILABLE' } as const;
  if (Array.from(form.keys()).length !== 2 || !verifyCsrf(session, form).ok) return unavailable;
  const evaluator = tokenPerson(session.accessToken);
  if (!evaluator?.platformUser || !evaluator.actorId) return unavailable;
  const stamp = verifyPayload(
    session,
    checkPurpose(evaluator.actorId),
    form.get(BASELINE_FIELD),
    checkSchema,
  );
  if (!stamp) return unavailable;
  const current = await loadEvaluation(session, stamp);
  if (!current) return unavailable;
  // Only the audited read can establish live access. Ranks can come from other evaluators.
  if (stamp.target.kind === 'DISQUALIFICATION') {
    const check = await fetchOwnDisqualification(
      session,
      current.rfq,
      evaluator.actorId,
      stamp.quotationId,
    );
    if (check.kind !== 'OK' || Date.now() >= current.replayDeadline) return unavailable;
    return { status: check.data ? 'DISQUALIFIED' : 'NOT_SEEN' };
  }
  const matrix = await fetchBuyerEvaluation(session, current.rfq);
  if (matrix.kind !== 'OK' || Date.now() >= current.replayDeadline) return unavailable;
  const own = matrix.data.ownScoring.find((row) => row.quotationId === stamp.quotationId);
  if (stamp.target.kind === 'RECUSAL')
    return { status: own?.revisions === null ? 'RECUSED' : 'NOT_SEEN' };
  const { criterionCode } = stamp.target;
  const index = current.rfq.criteria.findIndex(({ code }) => code === criterionCode);
  const before = stamp.revisions[index];
  if (before === undefined) return unavailable;
  if (own?.revisions === null) return unavailable;
  const revision =
    own?.revisions.find((cell) => cell.criterionCode === criterionCode)?.revision ?? 0;
  if (revision < before) return unavailable;
  return { status: revision === before ? 'UNCHANGED' : 'ADVANCED', revision };
}

export async function evaluateQuotation(
  session: WebSession,
  form: FormData,
): Promise<EvaluationResult> {
  if (new Set(form.keys()).size !== Array.from(form.keys()).length || !verifyCsrf(session, form).ok)
    return RELOAD;
  const now = Date.now();
  const evaluator = tokenPerson(session.accessToken);
  if (!evaluator?.platformUser || !evaluator.actorId) return RELOAD;
  const { actorId } = evaluator;
  const stamp = verifyPayload(
    session,
    evaluationPurpose(actorId),
    form.get(BASELINE_FIELD),
    baselineSchema,
    now,
  );
  if (!stamp) return RELOAD;
  const fields = Object.fromEntries(
    Array.from(form).filter(([key]) => key !== BASELINE_FIELD && key !== CSRF_FIELD),
  );
  const parsed = inputSchema.safeParse(fields);
  if (!parsed.success) return RELOAD;

  const { id, quotationId, submissionId } = stamp;
  const current = await loadEvaluation(session, stamp);
  if (!current) return RELOAD;
  const { replayDeadline } = current;
  const operation = command(parsed.data, current.rfq, stamp.revisions);
  if (!operation || Date.now() >= replayDeadline) return RELOAD;

  const receipt = z.strictObject({
    rfqId: z.literal(id),
    quotationId: z.literal(quotationId),
    revision: z.number().int().positive(),
    decidedAt: z.string().check(isoDateTime()),
    decision: z.literal(parsed.data.decision),
  });
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(id)}/evaluations`,
    body: { ...operation, quotationId },
    submissionId,
    replayDeadline,
    schema:
      operation.kind === 'SCORE'
        ? receipt.extend({
            scoreRevision: z.literal(operation.expectedRevision + 1),
            scoreCommandTag: z
              .string()
              .refine((value) => value === scoreCommandTag(stamp, operation)),
          })
        : receipt.extend({
            decisionCommandTag: z
              .string()
              .refine((value) => value === decisionCommandTag(stamp, actorId, parsed.data)),
          }),
    mapping: { paths: {}, fallback: 'وضعیت ارزیابی را دوباره بررسی کنید.' },
  });
  switch (result.kind) {
    case 'CREATED':
      return {
        kind: 'RECORDED',
        decision: parsed.data.decision,
        scoreRevision: operation.kind === 'SCORE' ? operation.expectedRevision + 1 : null,
      };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      if (operation.kind !== 'QUALIFICATION' || !operation.qualified) {
        // Bind the read after dispatch, omitting scores and reasons and preserving the deadline.
        const target =
          operation.kind === 'SCORE'
            ? { kind: operation.kind, criterionCode: operation.criterionCode }
            : { kind: operation.kind === 'QUALIFICATION' ? 'DISQUALIFICATION' : operation.kind };
        const evaluationCheck = signPayload(
          session,
          checkPurpose(actorId),
          { ...stamp, target },
          (stamp.deadline - stamp.issuedAt) / 1000,
          stamp.issuedAt,
        );
        return { kind: 'UNCONFIRMED', correlationId: result.correlationId, evaluationCheck };
      }
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    default:
      return RELOAD;
  }
}

const FINALIZE = 'rfq-finalize';
const finalizeSchema = baselineSchema.pick({
  organizationId: true,
  id: true,
  version: true,
  submissionId: true,
  issuedAt: true,
  deadline: true,
});

export function mintFinalization(
  session: WebSession,
  rfq: RfqDetail,
  matrix: BuyerEvaluation,
): Pick<EvaluationFields, 'csrfToken' | 'baseline'> | null {
  if (!canRequestEvaluation(session, rfq) || matrix.rfqId !== rfq.id || !matrix.ready) return null;
  const now = Date.now();
  const ttl = demandReplayWindowSeconds();
  return {
    csrfToken: session.csrfToken,
    baseline: signPayload(
      session,
      FINALIZE,
      {
        organizationId: rfq.organizationId,
        id: rfq.id,
        version: rfq.version,
        submissionId: mintSubmissionId(session),
        issuedAt: now,
        deadline: now + ttl * 1000,
      },
      ttl,
      now,
    ),
  };
}

export async function finalizeEvaluation(
  session: WebSession,
  form: FormData,
): Promise<
  typeof RELOAD | { kind: 'EVALUATED'; id: string } | { kind: 'UNCONFIRMED'; correlationId: string }
> {
  if (
    Array.from(form.keys()).length !== 3 ||
    form.get('confirm') !== 'freeze' ||
    !verifyCsrf(session, form).ok
  )
    return RELOAD;
  const now = Date.now();
  const stamp = verifyPayload(session, FINALIZE, form.get(BASELINE_FIELD), finalizeSchema, now);
  if (
    !stamp ||
    !canRequestReview(session, stamp) ||
    !isBoundSubmissionId(stamp.submissionId, session)
  )
    return RELOAD;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return RELOAD;
  // A prior attempt may have frozen the matrix already. Let the owner authorize and replay the key.
  const result = await writeThroughGateway(session, {
    path: '/v1/rfqs/' + encodeURIComponent(stamp.id) + '/evaluate',
    body: { expectedVersion: stamp.version },
    submissionId: stamp.submissionId,
    replayDeadline,
    schema: rfqDetailSchema.safeExtend({
      id: z.literal(stamp.id),
      organizationId: z.literal(stamp.organizationId),
      version: z.literal(stamp.version + 1),
      status: z.literal('EVALUATED'),
    }),
    mapping: { paths: {}, fallback: 'وضعیت ارزیابی را دوباره بررسی کنید.' },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'EVALUATED', id: stamp.id };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    default:
      return RELOAD;
  }
}
