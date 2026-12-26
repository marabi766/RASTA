import {
  ID_PREFIXES,
  assetIdSchema,
  insuranceIssuedEvidenceSchema,
  insuranceIssuanceEvidenceSchema,
  insuranceIssuanceScopeSchema,
  insuranceIssuanceSignalSchema,
  organizationIdSchema,
  seedIdSchema,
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
export const policyIssuanceSchema = z.union([
  z.strictObject({ source: z.literal('OFFLINE'), status: z.literal('UNAVAILABLE') }),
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
const POLICY_ISSUANCE_TIMEOUT_MS = 1_000;

/** Only for comparison-authorized current-owner rows in listPolicies. This
 * read never uses a service identity or exposes the private rewards evidence. */
export async function readPolicyIssuance(
  source: OfflinePolicyIssuanceSource | undefined,
  {
    organizationId,
    assetId,
    ownershipGeneration,
    id,
  }: Omit<PolicyKey, 'policyId'> & { id: string },
): Promise<PolicyIssuance> {
  if (!source) return unavailable;
  const { data: key } = policyKey.safeParse({
    organizationId,
    assetId,
    ownershipGeneration,
    policyId: id,
  });
  if (!key) return unavailable;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiresAt = performance.now() + POLICY_ISSUANCE_TIMEOUT_MS;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), POLICY_ISSUANCE_TIMEOUT_MS);
    });
    const reply = await Promise.race([source.lookupPolicy(Object.freeze(key)), deadline]);
    if (performance.now() >= expiresAt) return unavailable;
    const { data } = policySnapshot.safeParse(reply);
    if (
      !data ||
      data.owner.organizationId !== organizationId ||
      data.owner.assetId !== assetId ||
      data.owner.ownershipGeneration !== ownershipGeneration ||
      data.record.policyId !== id
    )
      return unavailable;
    const evidence = confirmedSnapshot(data, new Date());
    if (!evidence) return unavailable;
    const { status, verified, simulated } = evidence;
    return { source: 'OFFLINE', policyId: id, assetId, status, verified, simulated };
  } catch {
    // Neither an upstream failure nor a rejected receipt invalidates the dossier.
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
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
      const { data } = snapshotSchema.safeParse(await this.source.lookup(Object.freeze(key)));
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
