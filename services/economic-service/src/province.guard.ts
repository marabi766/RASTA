import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from './access/access';
import { moduleSelected, type EconomicEnv } from './config/env';
import { RewardController } from './reward/reward.controller';
import { ENV } from './tokens';
import { TransactionController } from './transaction/transaction.controller';

/** After authentication and roles, before either current or legacy idempotency lookup. */
@Injectable()
export class ProvinceGuard implements CanActivate {
  constructor(@Inject(ENV) private readonly env: EconomicEnv) {}

  canActivate(context: ExecutionContext): boolean {
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    const controller = context.getClass();
    if (controller === RewardController && !moduleSelected(profile, 'rewards')) {
      throw RastaError.forbidden('Module disabled for this deployment');
    }

    if (
      controller === TransactionController &&
      context.getHandler() === TransactionController.prototype.create &&
      !moduleSelected(profile, 'parts')
    ) {
      // The create DTO accepts this exact enum literal. Every valid ORDER also
      // requires it (mayRecordSource). Other obligations and recovery of funds
      // already held share this controller and must remain reachable.
      const { body } = context
        .switchToHttp()
        .getRequest<{ body?: { transactionType?: unknown } }>();
      if (body?.transactionType === ORDER_OBLIGATION_TYPE) {
        throw RastaError.forbidden('Module disabled for this deployment');
      }
    }
    return true;
  }
}
