import {
  assetIdSchema,
  insuranceIssuedEvidenceSchema,
  insuranceIssuanceEvidenceSchema,
  insuranceIssuanceScopeSchema,
  insuranceIssuanceSignalSchema,
  organizationIdSchema,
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
      const { owner, record, response } = data;
      if (
        owner.organizationId !== key.organizationId ||
        record.organizationId !== key.organizationId ||
        record.issuanceId !== key.issuanceId ||
        owner.assetId !== record.assetId ||
        owner.ownershipGeneration !== record.ownershipGeneration ||
        boundFields.some((field) => record[field] !== response[field])
      ) {
        return null;
      }

      const issued = Date.parse(response.issuedAt);
      const effective = Date.parse(response.revokedAt ?? response.issuedAt);
      if (!(issued <= effective && effective <= this.now().getTime())) return null;
      return Object.freeze(response);
    } catch {
      throw RastaError.upstreamUnavailable('insurance');
    }
  }
}
