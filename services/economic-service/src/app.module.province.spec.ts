import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import {
  EventConsumer,
  OutboxPurgeScheduler,
  OutboxRelay,
  parseOrganizationRoles,
  rolesForRequest,
} from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from './access/access';
import { AppModule } from './app.module';
import { loadEconomicEnv } from './config/env';
import { PurchaseRewardConsumer } from './consumers/purchase-reward.consumer';
import { RewardTriggerConsumer } from './consumers/reward-trigger.consumer';
import { SettlementAuthorityConsumer } from './consumers/settlement-authority.consumer';
import { StatementSettlementConsumer } from './consumers/statement-settlement.consumer';
import { LedgerService } from './ledger/ledger.service';
import { EconomicGaugeSampler } from './observability/gauge-sampler';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from './payment/payment-reconciliation.sweeper';
import { PrismaService } from './prisma/prisma.service';
import { SourceFactsClient } from './provenance/source-facts.client';
import { RewardService } from './reward/reward.service';
import { EnvValidationError } from '@rasta/config';
import { apiTokenVerifier, bearer, platformAdmin } from '../test/api-helpers';
import { ECONOMIC_TEST_SOURCE, provinceJson } from '../test/province';
import { SOURCE_FACTS } from './tokens';
import { TransactionService } from './transaction/transaction.service';
import { LedgerBalanceAudit } from './wallet/balance-audit';

const parts = JSON.stringify({
  provinceId: 'test',
  modules: ['parts', 'procurement', 'rfq', 'rewards'],
});
const legacyUrls = {
  MAINTENANCE_SERVICE_URL: 'https://maintenance.invalid',
  CONTRACT_SERVICE_URL: 'https://contract.invalid',
  FLEET_SERVICE_URL: 'https://fleet.invalid',
};

describe('provincial economic startup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    undefined,
    '{',
    '{"provinceId":"a","modules":["procurement"],"mod\\u0075les" : ["parts"]}',
  ])('rejects invalid selection before boot (%#)', (profile) => {
    expect(() =>
      loadEconomicEnv({ ...ECONOMIC_TEST_SOURCE, RASTA_PROVINCE_PROFILE: profile }),
    ).toThrow(EnvValidationError);
  });

  it('requires an authenticated owner URL for purchase posting', () => {
    expect(() =>
      loadEconomicEnv({
        ...ECONOMIC_TEST_SOURCE,
        RASTA_PROVINCE_PROFILE: parts,
        ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
      }),
    ).toThrow(EnvValidationError);
  });
  it.each(['https://marketplace.invalid/?order=', 'https://marketplace.invalid/#bad'])(
    'rejects ambiguous marketplace endpoints %s',
    (url) => {
      expect(() =>
        loadEconomicEnv({
          ...ECONOMIC_TEST_SOURCE,
          RASTA_PROVINCE_PROFILE: parts,
          MARKETPLACE_SERVICE_URL: url,
          ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
        }),
      ).toThrow(EnvValidationError);
    },
  );
  const purchaseUrls = {
    MARKETPLACE_SERVICE_URL: 'https://marketplace.invalid',
    ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
  };
  it.each([
    {
      profile: '{"mod\\u0075les":["parts"],"province\\u0049d":"نمونه:\\ud83d\\ude80"}',
      urls: {},
      orders: true,
    },
    {
      profile: provinceJson('procurement'),
      urls: legacyUrls,
      orders: false,
    },
    { profile: provinceJson('rewards'), urls: legacyUrls, orders: false },
    { profile: parts, urls: {}, orders: true },
    { profile: parts, urls: purchaseUrls, orders: true, purchases: true },
    {
      profile: parts,
      urls: { ...purchaseUrls, ECONOMIC_PURCHASE_REWARD_MODE: 'RESERVE' },
      orders: true,
      purchases: true,
    },
    {
      profile: parts,
      urls: { ...purchaseUrls, ECONOMIC_PURCHASE_REWARD_MODE: 'OFF' },
      orders: true,
    },
    { profile: provinceJson('rewards'), urls: purchaseUrls, orders: false },
    { profile: provinceJson('parts'), urls: purchaseUrls, orders: true },
    { profile: parts, urls: legacyUrls, orders: true },
  ])(
    'isolates purchase subscriptions for $profile with $urls',
    async ({ profile, urls, orders, purchases }) => {
      const env = loadEconomicEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://test:test@localhost:5432/economic_test',
        KAFKA_BROKERS: 'localhost:9092',
        KAFKA_ALLOW_PLAINTEXT: 'true',
        OIDC_ISSUER_URL: 'https://identity.invalid',
        OIDC_JWKS_URI: 'https://identity.invalid/jwks',
        OIDC_AUDIENCE: 'test',
        INTERNAL_TOKEN_SECRET: 'x'.repeat(40),
        RASTA_PROVINCE_PROFILE: profile,
        ...urls,
      });
      // Count subscriptions even if the topic has no messages.
      const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
      jest.spyOn(EventConsumer.prototype, 'stop').mockResolvedValue(undefined);
      const reads = (['maintenanceRequest', 'statement', 'usageRecord'] as const).map((method) =>
        jest.spyOn(SourceFactsClient.prototype, method).mockResolvedValue(null),
      );
      const obligation = jest.spyOn(TransactionService.prototype, 'recordAuthorisedObligation');
      const grant = jest.spyOn(RewardService.prototype, 'grantFor');
      const post = jest.fn();
      const relayStart = jest.fn();
      const stop = async (): Promise<void> => undefined;
      const builder = Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
        .overrideProvider(PrismaService)
        .useValue({ assertRuntimeRole: jest.fn(), stop })
        .overrideProvider(LedgerService)
        .useValue({ ensurePlatformAccounts: jest.fn(), post })
        .overrideProvider(OutboxRelay)
        .useValue({ start: relayStart, stop });
      for (const token of [
        OutboxPurgeScheduler,
        EconomicGaugeSampler,
        LedgerBalanceAudit,
        PaymentReconciliationSweeper,
        KafkaEventPublisher,
      ]) {
        builder.overrideProvider(token).useValue({ start: jest.fn(), stop });
      }
      const moduleRef = await builder.compile();
      const app = moduleRef.createNestApplication();
      try {
        await app.init();
        expect(app.get(SOURCE_FACTS)).toBeNull();
        for (const token of [
          SettlementAuthorityConsumer,
          StatementSettlementConsumer,
          RewardTriggerConsumer,
        ]) {
          // An excluded factory resolves to null, so Nest has no worker to initialize.
          expect(app.get(token)).toBeNull();
        }
        if (purchases)
          expect(app.get(PurchaseRewardConsumer)).toBeInstanceOf(PurchaseRewardConsumer);
        else expect(app.get(PurchaseRewardConsumer)).toBeNull();
        expect(relayStart).toHaveBeenCalledTimes(1);
        const transactions = app.get(TransactionService);
        expect(transactions.isSimulated()).toBe(true);
        expect(() => transactions.assertCreationEnabled('PROCUREMENT_ORDER', null)).toThrow(
          expect.objectContaining({ code: 'FORBIDDEN' }),
        );
        const rewards = app.get(RewardService);
        expect(rewards.moduleEnabled).toBe(env.RASTA_PROVINCE_PROFILE.modules.includes('rewards'));
        expect(rewards.grantsEnabled).toBe(false);
        expect(() => rewards.assertAwardsAvailable()).toThrow(
          expect.objectContaining({ code: 'FORBIDDEN' }),
        );
        const createOrder = (): void =>
          transactions.assertCreationEnabled(ORDER_OBLIGATION_TYPE, null);
        if (orders) expect(createOrder).not.toThrow();
        else expect(createOrder).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
      } finally {
        await app.close();
      }
      expect(start).toHaveBeenCalledTimes(purchases ? 1 : 0);
      for (const read of reads) expect(read).not.toHaveBeenCalled();
      expect(obligation).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    },
  );
});

describe('economic API membership fixtures', () => {
  const tenant = 'ORG-ADMIN';
  const verifier = apiTokenVerifier(loadEconomicEnv(ECONOMIC_TEST_SOURCE));

  it('gives the platform actor a separate membership without financial tenant roles', async () => {
    const claims = await verifier.verifyUserToken(platformAdmin(tenant));
    const parsed = parseOrganizationRoles(claims.organizationRoles);
    expect(parsed.dropped).toBe(0);
    expect(parsed.byOrganization.get(tenant)).toEqual(['DRIVER']);
    expect(parsed.byOrganization.has('ORG-OTHER')).toBe(false);
    expect(rolesForRequest(tenant, parsed, claims.roles)).toEqual(['DRIVER', 'SYSTEM_ADMIN']);
  });

  it('leaves a realm-only bearer without any tenant role', async () => {
    const token = bearer({ sub: 'global', organizationId: tenant, roles: ['SYSTEM_ADMIN'] });
    const claims = await verifier.verifyUserToken(token);
    expect(claims.organizationRoles).toEqual([]);
    expect(parseOrganizationRoles(claims.organizationRoles).byOrganization.has(tenant)).toBe(false);
  });
});
