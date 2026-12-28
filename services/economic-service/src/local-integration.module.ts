import { type DynamicModule, Module } from '@nestjs/common';
import { parseProvinceProfile } from '@rasta/config';
import { InternalTokenService } from '@rasta/nest-common';
import { type EconomicEnv, moduleSelected } from './config/env';
import {
  LocalPurchaseReversalRunner,
  type ReversalCheckpoints,
} from './local-purchase-reversal-runner';
import { PrismaService } from './prisma/prisma.service';
import { SourceFactsClient } from './provenance/source-facts.client';
import { type PendingFixtureStore, RewardFixtureJournal } from './reward/fixture-journal';
import { RewardFixtureRecovery } from './reward/fixture-recovery';
import { LocalIssuanceDispatcher } from './reward/issuance-dispatcher';
import {
  issuancePostingFixtureProvider,
  IssuancePostingSimulation,
} from './reward/issuance-posting-simulation';
import { LocalPurchaseDispatcher } from './reward/purchase-dispatcher';
import {
  purchasePostingFixtureProvider,
  PurchasePostingSimulation,
} from './reward/purchase-posting-simulation';
import { RewardService } from './reward/reward.service';
import { PurchaseReversalCatchUp } from './settlement/purchase-reversal-catch-up';

type Purchase = ReturnType<Parameters<typeof purchasePostingFixtureProvider>[0]>;
type Issuance = Parameters<typeof issuancePostingFixtureProvider>;
type FixtureEnv = Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>;
type RestoreCheckpoint = { organizationId: string; store: PendingFixtureStore };
type PurchaseReaders = Omit<Purchase, 'reservation' | 'resolveSettlement' | 'store'> & {
  resolveSettlement: NonNullable<Purchase['resolveSettlement']>;
  /** Omit for a fresh fixture. A restart requires a verified checkpoint for this tenant. */
  restorePurchases?: RestoreCheckpoint;
};
const restoreError = 'Cannot restore local purchase checkpoint';
const issuanceRestoreError = 'Cannot restore local issuance checkpoint';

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
  /** Restore serialized awards and offsets under the caller's SYSTEM context. */
  restoreIssuances?: RestoreCheckpoint & { asOf: Date };
}

function bindPurchase(
  env: FixtureEnv,
  purchase: PurchaseReaders,
  reservation: Omit<Purchase['reservation'], 'profile'>,
): Purchase {
  const restore = purchase.restorePurchases;
  // A raw posting store has no province binding. Only journal evidence may cross a restart.
  if ('store' in purchase || restore === null) throw new Error(restoreError);
  const fixture: Purchase = {
    reservation: { ...reservation, profile: env.RASTA_PROVINCE_PROFILE },
    resolveSettlement: purchase.resolveSettlement.bind(purchase),
    readDelivery: purchase.readDelivery.bind(purchase),
    readFrozen: purchase.readFrozen.bind(purchase),
    readReversal: purchase.readReversal.bind(purchase),
    reversalDb: purchase.reversalDb,
  };
  if (restore !== undefined) {
    const journal = new RewardFixtureJournal(restore.store, env);
    const store = journal.restorePurchases(
      { organizationId: restore.organizationId },
      fixture.reversalDb,
    );
    if (!store) throw new Error(restoreError);
    fixture.store = store;
  }
  return fixture;
}

function bindIssuance(
  env: FixtureEnv,
  adapters: LocalRewardAdapters,
): ReturnType<typeof issuancePostingFixtureProvider> {
  const owner = {
    profile: env.RASTA_PROVINCE_PROFILE,
    readIssuance: adapters.readIssuance.bind(adapters),
  };
  const resolveFixture = adapters.resolveFixture.bind(adapters);
  const restore = adapters.restoreIssuances;
  if ('store' in adapters || restore === null) throw new Error(issuanceRestoreError);
  if (restore === undefined) return issuancePostingFixtureProvider(owner, resolveFixture);

  // Pin the scope and cutoff before Nest runs the factory. The journal verifies
  // the checkpoint against this province and the newly bound owner reader.
  const { organizationId, store, asOf } = restore;
  if (!(asOf instanceof Date) || !Number.isFinite(asOf.getTime()))
    throw new Error(issuanceRestoreError);
  const cutoff = new Date(asOf.getTime());
  return {
    provide: IssuancePostingSimulation,
    useFactory: (): IssuancePostingSimulation => {
      const fixture = new RewardFixtureJournal(store, env).restoreIssuances(
        { organizationId },
        owner,
        cutoff,
        resolveFixture,
      );
      if (!fixture) throw new Error(issuanceRestoreError);
      return new IssuancePostingSimulation(fixture);
    },
  };
}

@Module({})
export class LocalIntegrationModule {
  /** Isolated PostgreSQL harness only. The caller owns the database and checkpoint directory. */
  static registerPurchaseReversalCatchUp(
    env: FixtureEnv,
    adapters: { prisma: PrismaService; rewards: RewardService; checkpoints: ReversalCheckpoints },
  ): DynamicModule {
    const profile = parseProvinceProfile(env.RASTA_PROVINCE_PROFILE);
    if (
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'parts') ||
      !moduleSelected(profile, 'rewards')
    )
      throw new Error('Local purchase reversal catch-up requires test parts and rewards');
    const { prisma, rewards, checkpoints } = adapters;
    return {
      module: LocalIntegrationModule,
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: RewardService, useValue: rewards },
        {
          provide: PurchaseReversalCatchUp,
          inject: [PrismaService, RewardService],
          useFactory: (db: PrismaService, service: RewardService): PurchaseReversalCatchUp =>
            new PurchaseReversalCatchUp(db, service),
        },
        {
          provide: LocalPurchaseReversalRunner,
          inject: [PurchaseReversalCatchUp],
          useFactory: (scanner: PurchaseReversalCatchUp): LocalPurchaseReversalRunner =>
            new LocalPurchaseReversalRunner(scanner, profile.provinceId, checkpoints),
        },
      ],
      exports: [LocalPurchaseReversalRunner],
    };
  }

  /** Standalone fixture. No AppModule, broker, environment URLs or default HTTP transport. */
  static registerPurchase(
    env: Pick<
      EconomicEnv,
      'NODE_ENV' | 'RASTA_PROVINCE_PROFILE' | 'ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS'
    >,
    adapters: LocalPurchaseAdapters,
  ): DynamicModule {
    const {
      NODE_ENV,
      RASTA_PROVINCE_PROFILE: profile,
      ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS: timeoutMs,
    } = env;
    const { fetch: transport, tokens } = adapters;
    if (
      NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'parts') ||
      !moduleSelected(profile, 'rewards') ||
      typeof transport !== 'function' ||
      !(tokens instanceof InternalTokenService)
    ) {
      throw new Error(
        'Local purchase integration requires test parts and rewards with an isolated transport and signer',
      );
    }

    // Nest instantiates the providers later. Pin the verified province at registration.
    const localEnv = { NODE_ENV, RASTA_PROVINCE_PROFILE: parseProvinceProfile(profile) };
    return {
      module: LocalIntegrationModule,
      providers: [
        purchasePostingFixtureProvider(() => {
          const purchase = adapters.createPurchase();
          return bindPurchase(localEnv, purchase, {
            db: purchase.reservation.db,
            marketplace: new SourceFactsClient({
              marketplaceBaseUrl: 'http://marketplace.invalid',
              maintenanceBaseUrl: undefined,
              contractBaseUrl: undefined,
              fleetBaseUrl: undefined,
              timeoutMs,
              tokens,
              fetch: transport,
            }),
          });
        }),
        {
          provide: LocalPurchaseDispatcher,
          inject: [PurchasePostingSimulation],
          useFactory: (simulation: PurchasePostingSimulation): LocalPurchaseDispatcher =>
            new LocalPurchaseDispatcher(simulation, localEnv),
        },
      ],
      exports: [PurchasePostingSimulation, LocalPurchaseDispatcher],
    };
  }

  static register(env: EconomicEnv, adapters: LocalRewardAdapters): DynamicModule {
    const { NODE_ENV, RASTA_PROVINCE_PROFILE: profile } = env;
    if (
      NODE_ENV !== 'test' ||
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
    const localEnv = { NODE_ENV, RASTA_PROVINCE_PROFILE: parseProvinceProfile(profile) };
    return {
      module: LocalIntegrationModule,
      providers: [
        purchasePostingFixtureProvider(() => {
          const purchase = adapters.createPurchase();
          return bindPurchase(localEnv, purchase, purchase.reservation);
        }),
        bindIssuance(localEnv, adapters),
        {
          provide: LocalIssuanceDispatcher,
          inject: [IssuancePostingSimulation],
          useFactory: (simulation: IssuancePostingSimulation): LocalIssuanceDispatcher =>
            new LocalIssuanceDispatcher(simulation, localEnv),
        },
        {
          provide: RewardFixtureRecovery,
          inject: [PurchasePostingSimulation, IssuancePostingSimulation],
          useFactory: (
            purchases: PurchasePostingSimulation,
            issuances: IssuancePostingSimulation,
          ): RewardFixtureRecovery => new RewardFixtureRecovery(purchases, issuances),
        },
      ],
      exports: [
        PurchasePostingSimulation,
        IssuancePostingSimulation,
        LocalIssuanceDispatcher,
        RewardFixtureRecovery,
      ],
    };
  }
}
