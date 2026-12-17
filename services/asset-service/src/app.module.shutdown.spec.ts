import 'reflect-metadata';
import { OutboxShutdown, EventConsumer, type OutboxStopOptions } from '@rasta/nest-common';
import {
  FLEET_SERVICE,
  TRANSFER_CLEARANCE,
  UNCONFIGURED_TRANSFER_CLEARANCE,
  type TransferClearance,
} from './asset/transfer-clearance';
import { loadAssetEnv } from './config/env';
import { AppModule, ENV } from './app.module';
import { DocumentRemovalConsumer } from './consumers/document-removal.consumer';
import { TimelineConsumer } from './consumers/timeline.consumer';
import { InsuranceService } from './insurance/insurance.service';

/**
 * Codex on #267 (Medium): the timeline consumer's own `onModuleDestroy`
 * stopped its `EventConsumer` with no bound. It is now one of `OutboxShutdown`'s
 * workers, stopped beside the relay, the purge and the expiry sweep by the one
 * deadline. This reads the wiring without a database or a broker:
 * AppModule's own factory, called with stand-ins for what it injects. The
 * consumer's own behaviour under a deadline is nest-common's
 * `event-consumer.stop.spec.ts` and `event-consumer.lifecycle.spec.ts`.
 */
interface FactoryProvider {
  provide: unknown;
  inject?: unknown[];
  useFactory: (...args: unknown[]) => unknown;
}

function factoryProvider(token: unknown): FactoryProvider {
  const providers = (Reflect.getMetadata('providers', AppModule) ?? []) as unknown[];
  const found = providers.find(
    (provider): provider is FactoryProvider =>
      typeof provider === 'object' &&
      provider !== null &&
      (provider as { provide?: unknown }).provide === token,
  );
  if (!found) throw new Error('AppModule factory missing');
  return found;
}

describe('AppModule provincial startup without work owners', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function provincialEnv(modules: string[]): ReturnType<typeof loadAssetEnv> {
    return loadAssetEnv({
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules }),
      DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_asset?schema=public',
      KAFKA_BROKERS: 'localhost:9092',
      KAFKA_SSL: 'true',
      KAFKA_SASL_USERNAME: 'asset-service',
      KAFKA_SASL_PASSWORD: 'synthetic-test-only',
      OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
      OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
      OIDC_AUDIENCE: 'rasta-api',
      INTERNAL_TOKEN_SECRET: 'a-throwaway-value-used-only-by-this-spec-32',
      DOCUMENT_SERVICE_URL: 'http://localhost:3107',
    });
  }

  it.each([
    { modules: ['parts', 'procurement', 'rfq'], starts: 0 },
    { modules: ['insurance'], starts: 1 },
  ])('starts document removal only for insurance ($modules)', async ({ modules, starts }) => {
    const env = provincialEnv(modules);
    const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
    const insurance = factoryProvider(InsuranceService).useFactory({}, {}, env);
    const provider = factoryProvider(DocumentRemovalConsumer);
    const args = provider.inject?.map((token) => {
      if (token === ENV) return env;
      if (token === InsuranceService) return insurance;
      return {};
    });
    const removal = provider.useFactory(...(args ?? [])) as DocumentRemovalConsumer;
    await removal.onModuleInit();
    expect(start).toHaveBeenCalledTimes(starts);
    if (starts) {
      expect(start.mock.contexts[0]).toMatchObject({
        options: { groupId: 'asset-service.document-removal', topics: ['rasta.document.v1'] },
      });
    }
    await removal.stop();
  });

  it.each([
    { modules: ['parts'], topics: ['rasta.marketplace.v1'] },
    { modules: ['procurement', 'rfq'], topics: [] },
    { modules: ['parts', 'procurement', 'rfq'], topics: ['rasta.marketplace.v1'] },
  ])('starts only the selected timeline sources for $modules', async ({ modules, topics }) => {
    const env = provincialEnv(modules);
    const clearance = factoryProvider(TRANSFER_CLEARANCE).useFactory(env) as TransferClearance;
    expect(clearance).toBe(UNCONFIGURED_TRANSFER_CLEARANCE);
    await expect(clearance.ask(FLEET_SERVICE, 'ORG_1', 'AST_1', 'FENCE_1')).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
    });

    const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
    const timeline = factoryProvider(TimelineConsumer).useFactory(
      env,
      {},
      {},
      {},
    ) as TimelineConsumer;
    await timeline.onModuleInit();
    if (topics.length) {
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.contexts[0]).toMatchObject({ options: { topics } });
    } else {
      expect(start).not.toHaveBeenCalled();
    }
    await timeline.stop();
  });
});

describe('AppModule shutdown wiring (Codex on #267)', () => {
  it('stops the timeline consumer with the relay, the purge and the sweep, by one deadline', async () => {
    const provider = factoryProvider(OutboxShutdown);
    const inject = provider.inject ?? [];
    const stops = new Map<unknown, (OutboxStopOptions | undefined)[]>();
    const args = inject.map((token) =>
      token === ENV
        ? { SHUTDOWN_TIMEOUT_MS: 25_000 }
        : {
            stop: async (options?: OutboxStopOptions) => {
              stops.set(token, [...(stops.get(token) ?? []), options]);
            },
          },
    );
    const shutdown = provider.useFactory(...args) as OutboxShutdown;

    const before = Date.now();
    await shutdown.stop();

    expect(inject).toContain(TimelineConsumer);
    expect(stops.size).toBe(inject.length - 1);
    expect(stops.get(TimelineConsumer)).toHaveLength(1);
    const deadlines = new Set([...stops.values()].map((calls) => calls[0]?.deadlineAt));
    expect(deadlines.size).toBe(1);
    const [deadlineAt] = [...deadlines];
    expect(deadlineAt).toBeGreaterThanOrEqual(before + 23_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 23_000);
  });

  it('passes the deadline to its EventConsumer, and has no unbounded stop of its own', async () => {
    const stop = jest.fn(async (_options?: OutboxStopOptions) => undefined);
    const timeline = new TimelineConsumer(
      () => ({ start: async () => undefined, stop }) as unknown as EventConsumer,
      {} as never,
      {} as never,
      undefined,
      new Set(['marketplace']),
    );
    await timeline.onModuleInit();

    await timeline.stop({ deadlineAt: 1234 });
    await timeline.onApplicationShutdown();

    expect(stop.mock.calls).toEqual([[{ deadlineAt: 1234 }], [undefined]]);
    expect('onModuleDestroy' in TimelineConsumer.prototype).toBe(false);
  });
});
