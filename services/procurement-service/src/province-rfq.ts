import type { Type } from '@nestjs/common';
import type { RfqService } from './rfq/rfq.service';

/** One code-owned snapshot. No configuration string or caller-supplied provider bag can enable it. */
export interface RfqRegistration {
  readonly controller: Type;
  readonly buyerService: Type<RfqService>;
  readonly memberships: Type;
  readonly evidence: Type;
  readonly opening: Type;
  readonly evaluation: Type;
}

// This revision lacks the reviewed ADR-070 §4–5 implementation. Bind all dependencies here
// together once available. The legacy buyer service alone does not check live conflicts.
export function reviewedRfqRegistration(): RfqRegistration | undefined {
  return undefined;
}
