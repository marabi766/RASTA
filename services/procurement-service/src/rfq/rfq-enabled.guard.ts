import { Inject, Injectable, type CanActivate } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { rfqEnabled, type ProcurementEnv } from '../config/env';
import { ENV } from '../tokens';

/** Runs after global authentication and before even the idempotency lookup. */
@Injectable()
export class RfqEnabledGuard implements CanActivate {
  constructor(@Inject(ENV) private readonly env: ProcurementEnv) {}

  canActivate(): boolean {
    if (!rfqEnabled(this.env.RASTA_PROVINCE_PROFILE)) {
      throw RastaError.forbidden('RFQ is disabled');
    }
    return true;
  }
}
