import type { Type } from '@nestjs/common';
import type { InternalTokenService } from '@rasta/nest-common';
import type { ProcurementEnv } from './config/env';
import type { RfqService } from './rfq/rfq.service';
import type { ENV } from './tokens';

type EvidenceToken = symbol | Type;

interface RfqEvidenceFactory {
  readonly provide: EvidenceToken;
  readonly inject: readonly [typeof ENV, typeof InternalTokenService];
  readonly useFactory: (env: ProcurementEnv, tokens: InternalTokenService) => object;
}

/** One code-owned snapshot. No configuration string or caller-supplied provider bag can enable it. */
export interface RfqRegistration {
  readonly openingController: Type;
  readonly qualificationController: Type;
  readonly buyerService: Type<RfqService>;
  readonly memberships: Type;
  /** Import the consumer's token independently of the provider being checked. */
  readonly evidenceToken: EvidenceToken;
  readonly evidence: RfqEvidenceFactory;
  readonly opening: Type;
  readonly evaluation: Type;
}

// This revision lacks the reviewed ADR-070 §4–5 implementation. Bind all dependencies here
// together once available. The legacy buyer service alone does not check live conflicts.
export function reviewedRfqRegistration(): RfqRegistration | undefined {
  return undefined;
}
