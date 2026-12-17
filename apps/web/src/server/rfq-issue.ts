import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { toLatinDigits } from '@/lib/format';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { readyAggregationSchema, type AggregationRecord } from './demands';
import { utcInstant } from './instant';
import { pageHref } from './page-context';
import { canReadSuppliers } from './portal-nav';
import { canIssueRfq, discoveryViews } from './rfq-capability';
import { compareRfqInstants, validRfqWindow } from './rfq-instant';
import { aggregationIdSchema } from './rfq-links';
import { MAX_CRITERIA, rfqDetailSchema } from './rfqs';
import type { WebSession } from './session';
import { actingOrganizationId, sessionRoles } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { localDateTimeToIso } from './usage';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-issue';
// Transport ceiling from procurement-service. The configured business limit may be lower.
const MAX_INVITEES = 500;
const RELOAD = 'صفحه را تازه کنید و وضعیت خرید تجمیعی را بررسی کنید.';
const baselineSchema = z.object({
  id: aggregationIdSchema,
  version: z.number().int().positive(),
  aggregationClosedAt: utcInstant,
  productId: z.string().min(1),
  totalQuantity: z.number().int().positive(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});
const invitations = z
  .array(organizationIdSchema)
  .min(1)
  .max(MAX_INVITEES)
  .refine((ids) => new Set(ids).size === ids.length);

export interface IssueFields {
  readonly csrfToken: string;
  readonly baseline: string;
  readonly canBrowseSuppliers?: boolean;
}

export type IssueResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'INVALID' | 'RELOAD'; message: string }
  | { kind: 'UNCONFIRMED'; correlationId: string }
  | { kind: 'CONFIRMED'; href: string };

function issuer(session: WebSession): string | null {
  if (!canIssueRfq(session) || !discoveryViews(session).includes('aggregations')) return null;
  return actingOrganizationId(session);
}

export function mintRfqIssue(
  session: WebSession,
  row: AggregationRecord,
  now = Date.now(),
): IssueFields | null {
  if (issuer(session) !== row.organizationId || !readyAggregationSchema.safeParse(row).success)
    return null;
  const ttl = demandReplayWindowSeconds();
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      id: row.id,
      version: row.version,
      aggregationClosedAt: row.closedAt,
      productId: row.productId,
      totalQuantity: row.totalQuantity,
      submissionId: mintSubmissionId(session),
      issuedAt: now,
      deadline: now + ttl * 1000,
    },
    ttl,
    now,
  );
  return {
    csrfToken: session.csrfToken,
    baseline,
    canBrowseSuppliers: canReadSuppliers(sessionRoles(session) ?? []),
  };
}

function integer(raw: string): number {
  const digits = toLatinDigits(raw.trim());
  return /^\d+$/.test(digits) ? Number(digits) : NaN;
}

function readInput(form: FormData, buyer: string) {
  const values = new Map<string, string>();
  for (const [name, value] of form) {
    if (typeof value !== 'string' || values.has(name)) return { error: RELOAD };
    values.set(name, value);
  }
  function take(name: string): string {
    const value = values.get(name);
    values.delete(name);
    return value ?? '';
  }
  take(BASELINE_FIELD);
  take(CSRF_FIELD);
  const nature = rfqDetailSchema.shape.procurementNature.safeParse(take('procurementNature'));
  if (!nature.success) return { error: 'ماهیت خرید را انتخاب کنید.' };
  const local = toLatinDigits(take('quotationClosingAt').trim());
  const closing = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(local)
    ? localDateTimeToIso(local)
    : null;
  if (!closing) return { error: 'تاریخ و ساعت پایان دریافت پیشنهادها معتبر نیست.' };
  const ids = invitations.safeParse(
    take('invitedSupplierOrganizationIds')
      .trim()
      .split(/\r?\n/)
      .map((id) => id.trim()),
  );
  if (!ids.success || ids.data.includes(buyer))
    return {
      error:
        'شناسه هر سازمان تأمین‌کننده را در یک سطر وارد کنید. شناسه تکراری یا سازمان خریدار مجاز نیست.',
    };

  const rows = [];
  for (let i = 0; i < MAX_CRITERIA && values.has(`code.${i}`); i++) {
    rows.push({
      code: take(`code.${i}`).trim(),
      label: take(`label.${i}`),
      weightBp: integer(take(`weightBp.${i}`)),
      scoringMethod: take(`scoringMethod.${i}`),
      maxScore: integer(take(`maxScore.${i}`)),
    });
  }
  const criteria = rfqDetailSchema.shape.criteria.safeParse(rows);
  if (!criteria.success || values.size)
    return {
      error:
        'کد، عنوان و امتیاز هر معیار را بررسی کنید. کدها باید یکتا و مجموع وزن‌ها دقیقاً ۱۰٬۰۰۰ باشد.',
    };
  return {
    data: {
      procurementNature: nature.data,
      quotationClosingAt: closing,
      criteria: criteria.data,
      invitedSupplierOrganizationIds: ids.data,
    },
  };
}

function verifiedIssue(session: WebSession, form: FormData) {
  const organizationId = issuer(session);
  if (!organizationId || !verifyCsrf(session, form).ok) return null;
  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (!stamp || !isBoundSubmissionId(stamp.submissionId, session)) return null;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return null;
  return { organizationId, stamp, replayDeadline };
}

export function rfqDirectoryBuyer(session: WebSession, form: FormData): string | null {
  if (!canReadSuppliers(sessionRoles(session) ?? [])) return null;
  return verifiedIssue(session, form)?.organizationId ?? null;
}

export async function issueRfq(session: WebSession, form: FormData): Promise<IssueResult> {
  const verified = verifiedIssue(session, form);
  if (!verified) return { kind: 'RELOAD', message: RELOAD };
  const { organizationId, stamp, replayDeadline } = verified;

  const input = readInput(form, organizationId);
  if (!input.data) return { kind: 'INVALID', message: input.error };
  if (!validRfqWindow(stamp.aggregationClosedAt, input.data.quotationClosingAt))
    return { kind: 'INVALID', message: 'مهلت دریافت پیشنهادها باید پس از بسته شدن تجمیع باشد.' };
  const body = { expectedVersion: stamp.version, ...input.data };
  const invited = new Set(body.invitedSupplierOrganizationIds);
  // A replay can arrive after issuance or the quotation deadline. The service
  // checks both under lock for new commands and replays its original buyer view.
  const result = await writeThroughGateway(session, {
    path: `/v1/aggregations/${encodeURIComponent(stamp.id)}/rfq`,
    submissionId: stamp.submissionId,
    replayDeadline,
    body,
    schema: rfqDetailSchema
      .safeExtend({
        organizationId: z.literal(organizationId),
        aggregationId: z.literal(stamp.id),
        productId: z.literal(stamp.productId),
        totalQuantity: z.literal(stamp.totalQuantity),
        status: z.literal('PUBLISHED'),
        procurementNature: z.literal(body.procurementNature),
        quotationClosingAt: z.literal(body.quotationClosingAt),
        invitedSupplierOrganizationIds: invitations,
      })
      .refine(
        (row) =>
          compareRfqInstants(row.issuedAt, stamp.aggregationClosedAt) >= 0 &&
          row.criteria.length === body.criteria.length &&
          row.criteria.every((criterion, index) => {
            const expected = body.criteria[index];
            return (
              expected?.code === criterion.code &&
              expected.label === criterion.label &&
              expected.weightBp === criterion.weightBp &&
              expected.scoringMethod === criterion.scoringMethod &&
              expected.maxScore === criterion.maxScore
            );
          }) &&
          // Both lists are unique. Procurement returns invitations in supplier ID order.
          row.invitedSupplierOrganizationIds.length === invited.size &&
          row.invitedSupplierOrganizationIds.every((id) => invited.has(id)),
      ),
    mapping: {
      paths: {},
      byCode: { OPTIMISTIC_LOCK_FAILED: 'نسخه خرید تجمیعی تغییر کرده است.' },
      byDetailCode: {
        AGGREGATION_NOT_READY: 'خرید تجمیعی دیگر آماده صدور استعلام نیست.',
        INVITEE_NOT_ELIGIBLE: 'حداقل یکی از سازمان‌های دعوت‌شده واجد شرایط تأمین کالا نیست.',
        INVITEE_LIMIT_EXCEEDED: 'تعداد سازمان‌های دعوت‌شده از حد مجاز بیشتر است.',
        QUOTATION_CLOSING_NOT_IN_FUTURE: 'مهلت دریافت پیشنهادها باید در آینده باشد.',
      },
      fallback: 'درخواست صدور پذیرفته نشد.',
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return {
        kind: 'CONFIRMED',
        href: pageHref(session, `/procurement/discovery/${encodeURIComponent(result.data.id)}`, {
          side: 'BUYER',
        }),
      };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    case 'INVALID':
      return { kind: 'RELOAD', message: [result.message, RELOAD].join(' ') };
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'UNAVAILABLE':
      return { kind: 'RELOAD', message: RELOAD };
  }
}
