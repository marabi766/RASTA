import 'reflect-metadata';
import type { FactoryProvider } from '@nestjs/common';
import { EnvValidationError } from '@rasta/config';
import { EventConsumer } from '@rasta/nest-common';
import { AppModule } from '../app.module';
import { loadSupplierEnv, type SupplierEnv } from '../config/env';
import { ENV, LOGGER } from '../tokens';
import { PERFORMANCE_CONSUMER_DISABLED, PerformanceConsumer } from './performance.consumer';

jest.mock('@rasta/nest-common', () => ({
  ...jest.requireActual<typeof import('@rasta/nest-common')>('@rasta/nest-common'),
  EventConsumer: jest.fn(),
}));

const authenticated = loadSupplierEnv({
  DATABASE_URL: 'postgresql://test:test@localhost/supplier_test',
  OIDC_ISSUER_URL: 'https://issuer.invalid',
  OIDC_JWKS_URI: 'https://issuer.invalid/certs',
  OIDC_AUDIENCE: 'supplier-test',
  INTERNAL_TOKEN_SECRET: 'throwaway-value-for-consumer-spec-only',
  KAFKA_BROKERS: 'broker.invalid:9092',
  KAFKA_SASL_PASSWORD_SUPPLIER: 'test-only',
  KAFKA_SSL: 'true',
  SUPPLIER_PERFORMANCE_CONSUMER_ENABLED: 'true',
});

const start = jest.fn(async () => undefined);
const stop = jest.fn(async () => undefined);
const warn = jest.fn();

// Exercise the actual Nest provider without starting Prisma, the relay or Kafka.
function createConsumer(
  modules: string[],
  overrides: Partial<SupplierEnv> = {},
): PerformanceConsumer {
  jest.replaceProperty(process, 'env', {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules }),
  });
  const providers = Reflect.getMetadata(
    'providers',
    AppModule,
  ) as FactoryProvider<PerformanceConsumer>[];
  const provider = providers.find((candidate) => candidate.provide === PerformanceConsumer);
  if (!provider?.inject) throw new Error('Missing performance consumer provider');
  const dependencies = provider.inject.map((token) => {
    if (token === ENV) return { ...authenticated, ...overrides };
    if (token === LOGGER) return { warn };
    return {};
  });
  return provider.useFactory(...dependencies) as PerformanceConsumer;
}

describe('marketplace performance subscription', () => {
  beforeEach(() => {
    jest
      .mocked(EventConsumer)
      .mockImplementation(() => ({ start, stop }) as unknown as EventConsumer);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    { name: 'procurement only', modules: ['procurement'], overrides: {} },
    { name: 'confidential RFQ', modules: ['procurement', 'rfq'], overrides: {} },
    {
      name: 'flag off',
      modules: ['parts'],
      overrides: { SUPPLIER_PERFORMANCE_CONSUMER_ENABLED: false },
    },
    // Even an injected env bypassing loadSupplierEnv's startup refusal cannot subscribe.
    { name: 'no TLS', modules: ['parts'], overrides: { KAFKA_SSL: false } },
    { name: 'plaintext allowed', modules: ['parts'], overrides: { KAFKA_ALLOW_PLAINTEXT: true } },
    { name: 'no SASL password', modules: ['parts'], overrides: { KAFKA_SASL_PASSWORD: '' } },
    {
      name: 'wrong principal',
      modules: ['parts'],
      overrides: { KAFKA_SASL_USERNAME: 'marketplace-service' },
    },
  ])('builds no consumer for $name', async ({ modules, overrides }) => {
    const consumer = createConsumer(modules, overrides);
    await consumer.start();
    await consumer.stop();

    expect(EventConsumer).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(PERFORMANCE_CONSUMER_DISABLED);
    expect(PERFORMANCE_CONSUMER_DISABLED).toMatch(/RUN-006/);
  });

  it.each([{ modules: ['parts'] }, { modules: ['parts', 'procurement', 'rfq'] }])(
    'starts just one marketplace consumer for $modules',
    async ({ modules }) => {
      const consumer = createConsumer(modules);
      await Promise.all([consumer.start(), consumer.start()]);
      expect(EventConsumer).toHaveBeenCalledTimes(1);
      expect(jest.mocked(EventConsumer).mock.calls[0]?.[0].topics).toEqual([
        'rasta.marketplace.v1',
      ]);
      expect(start).toHaveBeenCalledTimes(1);
      await consumer.stop();
      expect(stop).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses invalid selections before constructing the broker client', () => {
    expect(() => createConsumer(['parts', 'rfq'])).toThrow(EnvValidationError);
    expect(EventConsumer).not.toHaveBeenCalled();
  });

  it('propagates a broker startup failure', async () => {
    start.mockRejectedValueOnce(new Error('test broker unavailable'));
    const consumer = createConsumer(['parts']);
    const starts = [consumer.start(), consumer.start()];
    await Promise.all(
      starts.map((result) => expect(result).rejects.toThrow('test broker unavailable')),
    );
    expect(start).toHaveBeenCalledTimes(1);
  });
});
