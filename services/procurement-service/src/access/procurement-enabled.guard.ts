import { Injectable, type CanActivate } from '@nestjs/common';
import { ProcurementAccess } from './access';

/** Runs after global authentication and before the idempotency store can replay a response. */
@Injectable()
export class ProcurementEnabledGuard implements CanActivate {
  constructor(private readonly access: ProcurementAccess) {}

  canActivate(): boolean {
    this.access.assertProcurementEnabled();
    return true;
  }
}
