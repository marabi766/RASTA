import { z } from 'zod';
import { type EconomicEnv, moduleSelected } from '../config/env';
import type { IssuancePostingSimulation } from './issuance-posting-simulation';
import { issuanceReversalScope } from './issuance-reversal-simulation';

// Local notifications carry only a lookup key and a routing hint. In particular,
// an owner record, provider acknowledgement or reward calculation is not a signal.
const signal = issuanceReversalScope.omit({ beneficiaryUserId: true }).extend({
  status: z.enum(['ISSUED', 'REVOKED']),
});
type Delivery = IssuancePostingSimulation['deliverIssuance' | 'deliverRevocation'];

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

  async dispatch(input: unknown, asOf: Date): Promise<Awaited<ReturnType<Delivery>> | null> {
    if (!this.enabled) return null;
    const parsed = signal.safeParse(input);
    if (!parsed.success) return null;
    const { status, ...key } = parsed.data;
    return status === 'ISSUED'
      ? this.simulation.deliverIssuance(key, asOf)
      : this.simulation.deliverRevocation(key, asOf);
  }
}
