import type { ProvinceService } from '@rasta/config';
import { producersOf, TOPIC_PRODUCERS, type DeclaredTopic } from '@rasta/contracts';

export const SOURCE_TOPICS = {
  fleet: 'rasta.fleet.v1',
  maintenance: 'rasta.maintenance.v1',
  marketplace: 'rasta.marketplace.v1',
  construction: 'rasta.construction.v1',
} as const satisfies Partial<Record<ProvinceService, DeclaredTopic>>;

export type TimelineSource = keyof typeof SOURCE_TOPICS;

export function timelineTopics(services: ReadonlySet<ProvinceService>): DeclaredTopic[] {
  return (Object.keys(SOURCE_TOPICS) as TimelineSource[])
    .filter((source) => services.has(source))
    .map((source) => SOURCE_TOPICS[source]);
}

// Local activity and document removals are written outside TimelineConsumer.
// Historical external rows must follow the same selection as new deliveries.
export function timelineProducers(services: ReadonlySet<ProvinceService>): string[] {
  return [
    ...TOPIC_PRODUCERS['rasta.asset.v1'],
    ...TOPIC_PRODUCERS['rasta.document.v1'],
    ...timelineTopics(services).flatMap(producersOf),
  ];
}
