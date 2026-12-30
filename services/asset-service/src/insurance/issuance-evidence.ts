import {
  ID_PREFIXES,
  assetIdSchema,
  insuranceIssuedEvidenceSchema,
  insuranceIssuanceEvidenceSchema,
  insuranceIssuanceScopeSchema,
  insuranceIssuanceSignalSchema,
  organizationIdSchema,
  seedIdSchema,
  userIdSchema,
  type InsuranceIssuanceEvidence,
  type InsuranceIssuanceSignal,
} from '@rasta/contracts';
import { RastaError, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME, type AssetEnv } from '../config/env';

const READER_SERVICE = 'economic-service';
const keySchema = insuranceIssuanceSignalSchema.omit({ status: true });
const ownership = {
  assetId: assetIdSchema,
  ownershipGeneration: z.int32().nonnegative(),
};
const { kind, issuedAt } = insuranceIssuedEvidenceSchema.shape;
const snapshotSchema = z.strictObject({
  owner: z.strictObject({ ...ownership, organizationId: organizationIdSchema }),
  record: insuranceIssuanceScopeSchema.extend({
    ...ownership,
    kind,
    issuedAt,
    revokedAt: issuedAt.nullable(),
  }),
  response: insuranceIssuanceEvidenceSchema,
});
const boundFields = [
  'organizationId',
  'issuanceId',
  'beneficiaryUserId',
  'kind',
  'issuedAt',
  'revokedAt',
] as const;

export type OfflineIssuanceSnapshot = z.infer<typeof snapshotSchema>;

function confirmedSnapshot(
  { owner, record, response }: OfflineIssuanceSnapshot,
  now: Date,
): InsuranceIssuanceEvidence | null {
  if (
    owner.organizationId !== record.organizationId ||
    owner.assetId !== record.assetId ||
    owner.ownershipGeneration !== record.ownershipGeneration ||
    boundFields.some((field) => record[field] !== response[field])
  ) {
    return null;
  }
  const issued = Date.parse(response.issuedAt);
  const effective = Date.parse(response.revokedAt ?? response.issuedAt);
  if (!(issued <= effective && effective <= now.getTime())) return null;
  return Object.freeze(response);
}

// Issuance IDs and policy IDs are independent. Only a record explicitly linked
// to this policy can confirm it, even when the asset has a single policy.
const policyId = seedIdSchema(ID_PREFIXES.insurancePolicy);
const policyKey = snapshotSchema.shape.owner.extend({ policyId });
const policySnapshot = snapshotSchema.extend({
  record: snapshotSchema.shape.record.extend({ policyId }),
});
type PolicyKey = z.infer<typeof policyKey>;

export interface OfflinePolicyIssuanceSource {
  lookupPolicy(scope: Readonly<PolicyKey>): Promise<unknown>;
}

const unavailable = { source: 'OFFLINE', status: 'UNAVAILABLE' } as const;
const unavailableSchema = z.strictObject({
  source: z.literal('OFFLINE'),
  status: z.literal('UNAVAILABLE'),
});
export const policyIssuanceSchema = z.union([
  unavailableSchema,
  z.strictObject({
    source: z.literal('OFFLINE'),
    policyId,
    assetId: assetIdSchema,
    status: z.enum(['ISSUED', 'REVOKED']),
    verified: z.literal(true),
    simulated: z.literal(false),
  }),
]);
export type PolicyIssuance = z.infer<typeof policyIssuanceSchema>;

// A fresh selector for exactly one server-read policy. No caller-supplied
// beneficiary, issuance ID or policy terms belong in the request.
export const beneficiaryQuerySchema = z.strictObject({
  checkId: z.uuid(),
  issuanceCheck: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type BeneficiaryQuery = z.infer<typeof beneficiaryQuerySchema>;
export const beneficiaryReplySchema = z.union([
  unavailableSchema,
  z.strictObject({
    source: z.literal('OFFLINE'),
    checkId: z.uuid(),
    assetId: assetIdSchema,
    policyId,
    issuance: insuranceIssuanceEvidenceSchema,
  }),
]);
export type BeneficiaryReply = z.infer<typeof beneficiaryReplySchema>;

const ISSUANCE_TIMEOUT_MS = 1_000;
const deadlineReached = Symbol('issuance deadline');

async function lookupWithDeadline(lookup: () => Promise<unknown>): Promise<unknown> {
  const expiresAt = performance.now() + ISSUANCE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<typeof deadlineReached>((resolve) => {
      timer = setTimeout(() => resolve(deadlineReached), ISSUANCE_TIMEOUT_MS);
    });
    const reply = await Promise.race([lookup(), deadline]);
    // A blocked event loop can deliver a late reply before the overdue timer runs.
    if (reply === deadlineReached || performance.now() >= expiresAt) {
      throw RastaError.upstreamUnavailable('insurance');
    }
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

type PolicyScope = Omit<PolicyKey, 'policyId'> & { id: string };

async function confirmedPolicyIssuance(
  source: OfflinePolicyIssuanceSource | undefined,
  { organizationId, assetId, ownershipGeneration, id }: PolicyScope,
): Promise<InsuranceIssuanceEvidence | null> {
  if (!source) return null;
  const { data: key } = policyKey.safeParse({
    organizationId,
    assetId,
    ownershipGeneration,
    policyId: id,
  });
  if (!key) return null;
  try {
    const reply = await lookupWithDeadline(() => source.lookupPolicy(Object.freeze(key)));
    const { data } = policySnapshot.safeParse(reply);
    if (
      !data ||
      data.owner.organizationId !== organizationId ||
      data.owner.assetId !== assetId ||
      data.owner.ownershipGeneration !== ownershipGeneration ||
      data.record.policyId !== id
    )
      return null;
    return confirmedSnapshot(data, new Date());
  } catch {
    // Neither an upstream failure nor a rejected receipt invalidates the dossier.
    return null;
  }
}

/** Comparison-authorized policy history never exposes the beneficiary or receipt. */
export async function readPolicyIssuance(
  source: OfflinePolicyIssuanceSource | undefined,
  row: PolicyScope,
): Promise<PolicyIssuance> {
  const evidence = await confirmedPolicyIssuance(source, row);
  if (!evidence) return unavailable;
  const { status, verified, simulated } = evidence;
  return { source: 'OFFLINE', policyId: row.id, assetId: row.assetId, status, verified, simulated };
}

/** Only the authenticated platform user may select their own rewards evidence. */
export function issuanceBeneficiary(organizationId: string): string | undefined {
  const context = tryGetContext();
  if (
    context?.authType !== 'USER' ||
    context.platformUserId !== true ||
    context.organizationId !== organizationId ||
    context.roles.includes('AUDITOR')
  )
    return;
  return userIdSchema.safeParse(context.userId).data;
}

export async function readBeneficiaryIssuance(
  source: OfflinePolicyIssuanceSource | undefined,
  row: PolicyScope,
  checkId: string,
): Promise<BeneficiaryReply> {
  const userId = issuanceBeneficiary(row.organizationId);
  if (!userId) return unavailable;
  const issuance = await confirmedPolicyIssuance(source, row);
  if (issuance?.beneficiaryUserId !== userId || issuanceBeneficiary(row.organizationId) !== userId)
    return unavailable;
  return { source: 'OFFLINE', checkId, assetId: row.assetId, policyId: row.id, issuance };
}

export interface OfflineIssuanceSource {
  /** One tenant-scoped snapshot of current ownership, the independent issuance
   * record and its confirmation. Missing evidence must never create a record. */
  lookup(key: Readonly<z.infer<typeof keySchema>>): Promise<unknown>;
}

/** Explicit offline adapter only. No subscription, provider or delivery side
 * effects. A signal is a routing hint and never substitutes for a fresh read. */
export class OfflineInsuranceIssuance {
  private readonly enabled: boolean;

  constructor(
    private readonly source: OfflineIssuanceSource,
    private readonly now: () => Date,
    { NODE_ENV, profile }: Pick<AssetEnv, 'NODE_ENV' | 'profile'>,
  ) {
    this.enabled =
      NODE_ENV === 'test' &&
      profile.modules.includes('insurance') &&
      profile.modules.includes('rewards');
  }

  async produceSignal(input: unknown): Promise<InsuranceIssuanceSignal | null> {
    const evidence = await this.confirmed(input, SERVICE_NAME);
    if (!evidence) return null;
    const { organizationId, issuanceId, status } = evidence;
    return Object.freeze(
      insuranceIssuanceSignalSchema.parse({ organizationId, issuanceId, status }),
    );
  }

  readonly readIssuance = (
    organizationId: string,
    issuanceId: string,
  ): Promise<InsuranceIssuanceEvidence | null> =>
    this.confirmed({ organizationId, issuanceId }, READER_SERVICE);

  private async confirmed(
    input: unknown,
    caller: string,
  ): Promise<InsuranceIssuanceEvidence | null> {
    if (!this.enabled) return null;
    const context = tryGetContext();
    const { data: key } = keySchema.safeParse(input);
    if (
      !key ||
      context?.authType !== 'SERVICE' ||
      context.callerService !== caller ||
      !context.roles.includes('SYSTEM') ||
      context.organizationId !== key.organizationId
    ) {
      return null;
    }

    try {
      const reply = await lookupWithDeadline(() => this.source.lookup(Object.freeze(key)));
      const { data } = snapshotSchema.safeParse(reply);
      if (!data) return null;
      if (
        data.record.organizationId !== key.organizationId ||
        data.record.issuanceId !== key.issuanceId
      ) {
        return null;
      }
      return confirmedSnapshot(data, this.now());
    } catch {
      throw RastaError.upstreamUnavailable('insurance');
    }
  }
}
