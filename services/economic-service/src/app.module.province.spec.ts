import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { EventConsumer, OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from './access/access';
import { AppModule } from './app.module';
import { loadEconomicEnv } from './config/env';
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
import { ECONOMIC_TEST_SOURCE, provinceJson } from '../test/province';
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
    { profile: parts, urls: {}, orders: true },
    { profile: parts, urls: legacyUrls, orders: true },
  ])('excludes inbound workers for $profile with $urls', async ({ profile, urls, orders }) => {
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
    // Fail on any attempted subscription, even if it would receive no messages.
    const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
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
      for (const token of [
        SettlementAuthorityConsumer,
        StatementSettlementConsumer,
        RewardTriggerConsumer,
      ]) {
        expect(() => app.get(token)).toThrow(/could not find/i);
      }
      expect(relayStart).toHaveBeenCalledTimes(1);
      const transactions = app.get(TransactionService);
      expect(transactions.isSimulated()).toBe(true);
      const createOrder = (): void =>
        transactions.assertCreationEnabled(ORDER_OBLIGATION_TYPE, null);
      if (orders) expect(createOrder).not.toThrow();
      else expect(createOrder).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    } finally {
      await app.close();
    }
    expect(start).not.toHaveBeenCalled();
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(obligation).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
