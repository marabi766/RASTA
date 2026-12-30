import 'reflect-metadata';
import type { FactoryProvider } from '@nestjs/common';
import { parseProvinceProfile } from '@rasta/config';
import { EventConsumer } from '@rasta/nest-common';
import { AppModule } from './app.module';
import { DispatcherConsumer } from './intake/dispatcher.consumer';
import { NotificationRepository } from './notification/notification.repository';
import { rulesForProfile, SOURCE_TOPICS } from './rules/rules';
import { ACTIVE_RULES, ENV, SCRUBBED_LOGGER } from './tokens';

jest.mock('@rasta/nest-common', () => ({
  ...jest.requireActual<typeof import('@rasta/nest-common')>('@rasta/nest-common'),
  kafkaConnection: jest.fn(),
  EventConsumer: jest.fn(() => ({ start: jest.fn() })),
}));

describe('AppModule dispatcher subscriptions', () => {
  // Technical inspections use the insurance topic even without policy notifications.
  const inspections = [SOURCE_TOPICS.insurance];
  const withFinance = [...inspections, SOURCE_TOPICS.economic];

  const withSuppliers = [...inspections, SOURCE_TOPICS.supplier];
  const withParts = [...withFinance, SOURCE_TOPICS.marketplace, SOURCE_TOPICS.supplier];

  it.each([
    { modules: ['procurement'], topics: withSuppliers },
    { modules: ['inventory'], topics: [...inspections, SOURCE_TOPICS.inventory] },
    { modules: ['insurance'], topics: inspections },
    {
      modules: ['procurement', 'inventory', 'insurance'],
      topics: [...withSuppliers, SOURCE_TOPICS.inventory],
    },
    { modules: ['parts'], topics: withParts },
    {
      modules: ['procurement', 'rfq'],
      topics: [...withFinance, SOURCE_TOPICS.supplier, SOURCE_TOPICS.procurement],
    },
    { modules: ['rewards'], topics: withFinance },
    {
      modules: ['procurement', 'rfq', 'inventory'],
      topics: [
        ...withFinance,
        SOURCE_TOPICS.supplier,
        SOURCE_TOPICS.procurement,
        SOURCE_TOPICS.inventory,
      ],
    },
    {
      modules: ['parts', 'inventory', 'return-shipments'],
      topics: [...withParts, SOURCE_TOPICS.inventory],
    },
    {
      modules: ['parts', 'procurement', 'rfq', 'insurance'],
      topics: [...withParts, SOURCE_TOPICS.procurement],
    },
  ])('starts only on enabled topics for $modules', async ({ modules, topics }) => {
    const providers = Reflect.getMetadata('providers', AppModule) as unknown[];
    const dispatcher = providers.find(
      (provider): provider is FactoryProvider<DispatcherConsumer> =>
        typeof provider === 'object' &&
        provider !== null &&
        'provide' in provider &&
        provider.provide === DispatcherConsumer,
    );
    if (!dispatcher) throw new Error('Missing dispatcher provider');
    expect(dispatcher.inject).toEqual([ENV, SCRUBBED_LOGGER, NotificationRepository, ACTIVE_RULES]);

    const rules = rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules }));
    const consumer = await dispatcher.useFactory({}, {}, {}, rules);
    await consumer.start();

    expect(EventConsumer).toHaveBeenCalledTimes(1);
    expect(jest.mocked(EventConsumer).mock.calls[0]![0].topics).toEqual(topics);
  });
});
