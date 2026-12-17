import type { ProcurementRuntimeEnv } from './config/env';
import type { Type } from '@nestjs/common';
import { InternalTokenService } from '@rasta/nest-common';
import { RfqService } from './rfq/rfq.service';

import { RfqOpeningController } from './rfq/opening.controller';
import { RfqQualificationController } from './rfq/qualification.controller';
import { RfqOpeningService } from './rfq/opening.service';
import { RfqQualificationService } from './rfq/qualification.service';
import { OpeningMemberships } from './rfq/opening-memberships.client';
import { RfqEvidenceClient, rfqEvidenceClientProvider } from './rfq/rfq-evidence.client';

type EvidenceToken = symbol | Type;

interface RfqEvidenceFactory {
  readonly provide: EvidenceToken;
  readonly inject: readonly [typeof InternalTokenService];
  readonly useFactory: (tokens: InternalTokenService) => object;
}

/** One code-owned snapshot. No configuration string or caller-supplied provider bag can enable it. */
export interface RfqRegistration {
  readonly openingController: Type;
  readonly evaluationController: Type;
  readonly buyerService: Type<RfqService>;
  readonly memberships: Type;
  /** Import the consumer's token independently of the provider being checked. */
  readonly evidenceToken: EvidenceToken;
  readonly evidence: RfqEvidenceFactory;
  readonly opening: Type;
  readonly evaluation: Type;
}

// Resolve the full ADR-070 implementation together. AppModule validates the controller
// routes and injection graph before constructing any of these in an enabled profile.
export function reviewedRfqRegistration(env?: ProcurementRuntimeEnv): RfqRegistration | undefined {
  return {
    openingController: RfqOpeningController,
    evaluationController: RfqQualificationController,
    buyerService: RfqService,
    memberships: OpeningMemberships,
    evidenceToken: RfqEvidenceClient,
    evidence: {
      provide: RfqEvidenceClient,
      inject: [InternalTokenService],
      useFactory: (tokens) =>
        env
          ? new RfqEvidenceClient(
              {
                AUDIT_SERVICE_URL: env.AUDIT_SERVICE_URL,
                PROCUREMENT_AUDIT_REQUEST_TIMEOUT_MS: env.PROCUREMENT_AUDIT_REQUEST_TIMEOUT_MS,
              },
              tokens,
            )
          : rfqEvidenceClientProvider.useFactory(tokens),
    },
    opening: RfqOpeningService,
    evaluation: RfqQualificationService,
  };
}
