import { type DynamicModule, Module } from '@nestjs/common';
import { InternalTokenService } from '@rasta/nest-common';
import { type EconomicEnv, moduleSelected } from './config/env';
import { SourceFactsClient } from './provenance/source-facts.client';
import { RewardFixtureRecovery } from './reward/fixture-recovery';
import {
  issuancePostingFixtureProvider,
  IssuancePostingSimulation,
} from './reward/issuance-posting-simulation';
import { LocalPurchaseDispatcher } from './reward/purchase-dispatcher';
import {
  purchasePostingFixtureProvider,
  PurchasePostingSimulation,
} from './reward/purchase-posting-simulation';

type Purchase = ReturnType<Parameters<typeof purchasePostingFixtureProvider>[0]>;
type Issuance = Parameters<typeof issuancePostingFixtureProvider>;
type PurchaseReaders = Omit<Purchase, 'reservation' | 'resolveSettlement'> & {
  resolveSettlement: NonNullable<Purchase['resolveSettlement']>;
};

/** Transport and signing material belong to the isolated harness, never the application's env. */
export interface LocalPurchaseAdapters {
  tokens: InternalTokenService;
  fetch: typeof fetch;
  createPurchase(): PurchaseReaders & { reservation: Pick<Purchase['reservation'], 'db'> };
}

/** Only isolated owner readers and reservation storage. No application DB or broker injection. */
export interface LocalRewardAdapters {
  createPurchase(): PurchaseReaders & {
    reservation: Omit<Purchase['reservation'], 'profile'>;
  };
  readIssuance: Issuance[0]['readIssuance'];
  resolveFixture: NonNullable<Issuance[1]>;
}

function bindPurchase(purchase: PurchaseReaders, reservation: Purchase['reservation']): Purchase {
  return {
    reservation,
    resolveSettlement: purchase.resolveSettlement.bind(purchase),
    readDelivery: purchase.readDelivery.bind(purchase),
    readFrozen: purchase.readFrozen.bind(purchase),
    readReversal: purchase.readReversal.bind(purchase),
    reversalDb: purchase.reversalDb,
  };
}

@Module({})
export class LocalIntegrationModule {
  /** Standalone fixture. No AppModule, broker, environment URLs or default HTTP transport. */
  static registerPurchase(
    env: Pick<
      EconomicEnv,
      'NODE_ENV' | 'RASTA_PROVINCE_PROFILE' | 'ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS'
    >,
    adapters: LocalPurchaseAdapters,
  ): DynamicModule {
    const profile = env.RASTA_PROVINCE_PROFILE;
    const { fetch: transport, tokens } = adapters;
    if (
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'parts') ||
      !moduleSelected(profile, 'rewards') ||
      typeof transport !== 'function' ||
      !(tokens instanceof InternalTokenService)
    ) {
      throw new Error(
        'Local purchase integration requires test parts and rewards with an isolated transport and signer',
      );
    }

    return {
      module: LocalIntegrationModule,
      providers: [
        purchasePostingFixtureProvider(() => {
          const purchase = adapters.createPurchase();
          return bindPurchase(purchase, {
            db: purchase.reservation.db,
            profile,
            marketplace: new SourceFactsClient({
              marketplaceBaseUrl: 'http://marketplace.invalid',
              maintenanceBaseUrl: undefined,
              contractBaseUrl: undefined,
              fleetBaseUrl: undefined,
              timeoutMs: env.ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS,
              tokens,
              fetch: transport,
            }),
          });
        }),
        {
          provide: LocalPurchaseDispatcher,
          inject: [PurchasePostingSimulation],
          useFactory: (simulation: PurchasePostingSimulation): LocalPurchaseDispatcher =>
            new LocalPurchaseDispatcher(simulation, env),
        },
      ],
      exports: [PurchasePostingSimulation, LocalPurchaseDispatcher],
    };
  }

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
          return bindPurchase(purchase, { ...purchase.reservation, profile });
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
