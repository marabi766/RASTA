import { Injectable } from '@nestjs/common';
import { RewardService } from '../src/reward/reward.service';

/** Preserve coverage of the original engine, owner checks and receipt replay
 * in synthetic tests only. No provincial profile enables this provider. */
@Injectable()
export class LegacyRewardService extends RewardService {
  override get grantsEnabled(): boolean {
    return this.moduleEnabled;
  }
}
