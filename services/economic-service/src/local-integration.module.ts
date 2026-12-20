import { type DynamicModule, Module } from '@nestjs/common';
import { type EconomicEnv, moduleSelected } from './config/env';
import { RewardFixtureRecovery } from './reward/fixture-recovery';
import {
  issuancePostingFixtureProvider,
  IssuancePostingSimulation,
} from './reward/issuance-posting-simulation';
import {
  purchasePostingFixtureProvider,
  PurchasePostingSimulation,
} from './reward/purchase-posting-simulation';

type Purchase = ReturnType<Parameters<typeof purchasePostingFixtureProvider>[0]>;
type Issuance = Parameters<typeof issuancePostingFixtureProvider>;

/** Only isolated owner readers and reservation storage. No application DB or broker injection. */
export interface LocalRewardAdapters {
  createPurchase(): Omit<Purchase, 'reservation' | 'resolveSettlement'> & {
    reservation: Omit<Purchase['reservation'], 'profile'>;
    resolveSettlement: NonNullable<Purchase['resolveSettlement']>;
  };
  readIssuance: Issuance[0]['readIssuance'];
  resolveFixture: NonNullable<Issuance[1]>;
}

@Module({})
export class LocalIntegrationModule {
  static register(env: EconomicEnv, adapters: LocalRewardAdapters): DynamicModule {
    const profile = env.RASTA_PROVINCE_PROFILE;
    if (
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'parts') ||
      !moduleSelected(profile, 'insurance') ||
      !moduleSelected(profile, 'rewards')
    ) {
      throw new Error(
        'Local reward integration requires a test profile with parts, insurance and rewards',
      );
    }

    // Both simulations and the HTTP guards must use the same validated profile.
    // The existing providers own verification, replay handling and per-app stores.
    return {
      module: LocalIntegrationModule,
      providers: [
        purchasePostingFixtureProvider(() => {
          const purchase = adapters.createPurchase();
          return {
            reservation: { ...purchase.reservation, profile },
            resolveSettlement: purchase.resolveSettlement.bind(purchase),
            readDelivery: purchase.readDelivery.bind(purchase),
            readFrozen: purchase.readFrozen.bind(purchase),
            readReversal: purchase.readReversal.bind(purchase),
            reversalDb: purchase.reversalDb,
          };
        }),
        issuancePostingFixtureProvider(
          { profile, readIssuance: adapters.readIssuance.bind(adapters) },
          adapters.resolveFixture.bind(adapters),
        ),
        {
          provide: RewardFixtureRecovery,
          inject: [PurchasePostingSimulation, IssuancePostingSimulation],
          useFactory: (
            purchases: PurchasePostingSimulation,
            issuances: IssuancePostingSimulation,
          ): RewardFixtureRecovery => new RewardFixtureRecovery(purchases, issuances),
        },
      ],
      exports: [PurchasePostingSimulation, IssuancePostingSimulation, RewardFixtureRecovery],
    };
  }
}
