import { ID_PREFIXES, plainText, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { moduleEnabled } from './province';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { sessionWriteRoles } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

export const NEW_PRODUCT_PATH = '/marketplace/products/new';
export const PRODUCT_CREATED = 'SELLER_PRODUCT_CREATED';
const PURPOSE = 'seller-product';
// Expire before the shortest marketplace replay window (one hour).
const FORM_SECONDS = 55 * 60;
const DUPLICATE = 'این کد کالا قبلاً ثبت شده است.';
const limits = { sku: 64, name: 200, category: 100, unit: 32, description: 2000 };
const product = z.strictObject({
  sku: plainText().min(1).max(limits.sku),
  name: plainText().min(1).max(limits.name),
  category: plainText().min(1).max(limits.category),
  unit: plainText().min(1).max(limits.unit),
  kind: z.enum(['GOOD', 'SERVICE']),
  description: plainText().max(limits.description).optional(),
});

export function canRegisterProduct(session: WebSession): boolean {
  const roles = sessionWriteRoles(session);
  return (
    moduleEnabled('parts') &&
    roles !== null &&
    rolesGuardAdmits(roles, ['SUPPLIER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN'])
  );
}

export function mintProductForm(session: WebSession): {
  submissionId: string;
  stamp: string;
  limits: typeof limits;
} {
  if (!canRegisterProduct(session)) throw new Error('Invalid seller scope');
  const submissionId = mintSubmissionId(session);
  return {
    submissionId,
    stamp: signPayload(session, PURPOSE, { submissionId }, FORM_SECONDS),
    limits,
  };
}

type SaveResult =
  | { kind: 'SAVED'; id: string }
  | { kind: 'INVALID' | 'DUPLICATE' | 'FORBIDDEN' | 'STALE' | 'UNAVAILABLE' }
  | { kind: 'UNCONFIRMED'; values: string; correlationId: string };

export async function saveSellerProduct(
  session: WebSession,
  form: FormData,
  retryValues?: string,
): Promise<SaveResult> {
  if (!canRegisterProduct(session)) return { kind: 'FORBIDDEN' };
  const submissionId = form.get(SUBMISSION_FIELD);
  const drawn = verifyPayload(
    session,
    PURPOSE,
    form.get(BASELINE_FIELD),
    z.strictObject({ submissionId: z.string() }),
  );
  if (!drawn || !isBoundSubmissionId(submissionId, session) || drawn.submissionId !== submissionId)
    return { kind: 'STALE' };

  const entries = new Map<string, FormDataEntryValue>();
  for (const [name, value] of form) {
    if (name.startsWith('$ACTION_')) continue;
    if (entries.has(name)) return { kind: 'INVALID' };
    entries.set(name, value);
  }
  for (const key of [CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD]) entries.delete(key);
  const parsed = product.safeParse(Object.fromEntries(entries));
  if (!parsed.success) return { kind: 'INVALID' };
  const { description, ...required } = parsed.data;
  const body = description ? { ...required, description } : required;
  const values = JSON.stringify(body);
  if (retryValues !== undefined && retryValues !== values) return { kind: 'STALE' };

  const result = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/products',
    submissionId,
    body,
    mapping: { paths: {}, byCode: { ALREADY_EXISTS: DUPLICATE } },
    schema: z.strictObject({
      id: seedIdSchema(ID_PREFIXES.product),
      status: z.literal('ACTIVE'),
      sku: z.literal(required.sku),
      name: z.literal(required.name),
      category: z.literal(required.category),
      unit: z.literal(required.unit),
      kind: z.literal(required.kind),
      description: z.literal(description || null),
    }),
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'SAVED', id: result.data.id };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId, values };
    case 'INVALID':
      return { kind: result.message === DUPLICATE ? 'DUPLICATE' : 'INVALID' };
    case 'FORBIDDEN':
    case 'NOT_FOUND':
      return { kind: 'FORBIDDEN' };
    case 'UNAVAILABLE':
      return { kind: 'UNAVAILABLE' };
  }
}
