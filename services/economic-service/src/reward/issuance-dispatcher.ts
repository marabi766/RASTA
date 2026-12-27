import { insuranceIssuanceSignalSchema } from '@rasta/contracts';
import { type EconomicEnv, moduleSelected } from '../config/env';
import type {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';
import { issuanceDeliveryRefusal } from './issuance-reversal-simulation';

type Delivery = IssuancePostingSimulation['deliverPendingIssuance' | 'deliverRevocation'];
export type IssuanceDelivery = Awaited<ReturnType<Delivery>>;
export type IssuanceFixture = {
  owner: IssuancePostingFixtureStore['owner'];
  resolveFixture: NonNullable<ConstructorParameters<typeof IssuancePostingFixtureStore>[1]>;
};

/** Test-only, points-only adapter. The caller supplies the SYSTEM context and
 * cutoff. Both handlers re-read owner evidence even on replay (ADR-061). */
export class LocalIssuanceDispatcher {
  private readonly enabled: boolean;

  constructor(
    private readonly simulation: IssuancePostingSimulation,
    {
      NODE_ENV,
      RASTA_PROVINCE_PROFILE: profile,
    }: Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>,
  ) {
    this.enabled =
      NODE_ENV === 'test' &&
      moduleSelected(profile, 'insurance') &&
      moduleSelected(profile, 'rewards');
  }

  async dispatch(input: unknown, asOf: Date): Promise<IssuanceDelivery | null> {
    if (!this.enabled) return null;
    const parsed = insuranceIssuanceSignalSchema.safeParse(input);
    if (!parsed.success) return null;
    const { status, ...key } = parsed.data;
    const refusal = issuanceDeliveryRefusal(key.organizationId);
    if (refusal) return refusal;
    return status === 'ISSUED'
      ? this.simulation.deliverPendingIssuance(key, asOf)
      : this.simulation.deliverRevocation(key, asOf);
  }
}
