import {
  TOPIC_PRODUCERS,
  isDeclaredTopic,
  ownerTopicOf,
  type DeclaredTopic,
} from './topic-producers';

/**
 * Which services read which topics, under which consumer-group prefix, and
 * where each one dead-letters (ADR-061 § 3, RUN-006).
 *
 * The read-side twin of {@link TOPIC_PRODUCERS}. Together they are the one
 * source the broker's ACLs are generated from: WRITE on a topic for its
 * producers, READ on a topic for the services listed here, READ on the
 * consumer groups `<service>.*`, WRITE on each service's own dead-letter
 * topic. A contract, not configuration, for the same reason as
 * `TOPIC_PRODUCERS` (Q-63): two lists would drift, and a drift here is either
 * an ACL that refuses a real subscription or one that allows a stray one.
 *
 * ## The shape
 *
 * The keys are the consuming services' `SERVICE_NAME`, which is also their
 * broker principal (`User:<service>`). Per service:
 *
 *   - `groups`: fixed production group names used by generic lag monitoring. An
 *     enabled instance exports an expectation only for one of these groups;
 *     ephemeral test groups and configured aliases cannot silently opt in.
 *     This list does not change the broker's service-namespace ACLs below.
 *   - `subscribes`: every topic any of its consumer groups reads. Kafka grants
 *     READ on a topic to a principal, not to a group, so the service is the
 *     unit here, not the group.
 *   - `deadLetterTopic`: the one topic its consumers dead-letter to. Its own,
 *     never the producer's: a message this service could not process is this
 *     service's to replay.
 *
 * Every consumer group a service runs is named `<service>.<purpose>`.
 * `EventConsumer` (`nest-common`) refuses to start a consumer whose group is in
 * a declared service's namespace but whose topics or dead-letter topic are not
 * declared here, and — once it authenticates to the broker — one whose group
 * is outside its own principal's namespace.
 *
 * A service with no consumer (organization, document today) is
 * absent. Adding a consumer means declaring it here;
 * `topic-consumers.repo.spec.ts` fails the build for one that is not.
 */

/** Every declared topic: audit-service's domain projector and trail consumer read all of them. */
const EVERY_DECLARED_TOPIC = Object.freeze(Object.keys(TOPIC_PRODUCERS) as DeclaredTopic[]);

export const TOPIC_CONSUMERS = Object.freeze({
  'identity-service': Object.freeze({
    groups: Object.freeze(['identity-service.keycloak-projection'] as const),
    subscribes: Object.freeze(['rasta.identity.v1'] as const),
    deadLetterTopic: 'rasta.identity.v1.dlq',
  }),
  'asset-service': Object.freeze({
    groups: Object.freeze(['asset-service.timeline', 'asset-service.document-removal'] as const),
    subscribes: Object.freeze([
      'rasta.fleet.v1',
      'rasta.maintenance.v1',
      'rasta.marketplace.v1',
      'rasta.construction.v1',
      // Q-128: only DOCUMENT_DELETED, as a trigger — a claim's document reference is
      // marked DOCUMENT_REMOVED once document-service itself confirms the deletion (A-13).
      'rasta.document.v1',
    ] as const),
    deadLetterTopic: 'rasta.asset.v1.dlq',
  }),
  'fleet-service': Object.freeze({
    groups: Object.freeze(['fleet-service.asset-sync'] as const),
    subscribes: Object.freeze([
      'rasta.asset.v1',
      'rasta.insurance.v1',
      'rasta.maintenance.v1',
    ] as const),
    deadLetterTopic: 'rasta.fleet.v1.dlq',
  }),
  'maintenance-service': Object.freeze({
    groups: Object.freeze(['maintenance-service.usage', 'maintenance-service.asset-sync'] as const),
    subscribes: Object.freeze(['rasta.fleet.v1', 'rasta.asset.v1'] as const),
    deadLetterTopic: 'rasta.maintenance.v1.dlq',
  }),
  // CON-003 PR 6b (ADR-068 § 6): STATEMENT_APPROVED, as a trigger only — the statement, and its
  // amount, which is on no event, are asked of contract-service before any obligation (A-13).
  'economic-service': Object.freeze({
    groups: Object.freeze([
      'economic-service.settlement-authority',
      'economic-service.statement-settlement',
      'economic-service.reward-trigger',
      'economic-service.purchase-reward',
    ] as const),
    subscribes: Object.freeze([
      'rasta.maintenance.v1',
      'rasta.fleet.v1',
      'rasta.contract.v1',
      'rasta.marketplace.v1',
    ] as const),
    deadLetterTopic: 'rasta.economic.v1.dlq',
  }),
  'notification-service': Object.freeze({
    groups: Object.freeze(['notification-service.dispatcher'] as const),
    subscribes: Object.freeze([
      'rasta.economic.v1',
      'rasta.insurance.v1',
      'rasta.inventory.v1',
      'rasta.maintenance.v1',
      'rasta.marketplace.v1',
      'rasta.procurement.v1',
      'rasta.supplier.v1',
    ] as const),
    deadLetterTopic: 'rasta.notification.v1.dlq',
  }),
  // ADR-052 step 5 (#126): scores suppliers on marketplace outcomes. Its
  // consumer stays refused at startup until the broker authenticates
  // producers (RUN-006 PR B); the declaration is what the ACLs read.
  // Q-83: an approval policy a union wrote must stop governing an organization
  // that left the union's subtree. Reads only ORGANIZATION_MOVED, as a trigger:
  // the answer is asked of organization-service on every delivery.
  'construction-service': Object.freeze({
    groups: Object.freeze([
      'construction-service.organization-moves',
      'construction-service.supplier-standing',
    ] as const),
    subscribes: Object.freeze(['rasta.organization.v1', 'rasta.supplier.v1'] as const),
    deadLetterTopic: 'rasta.construction.v1.dlq',
  }),
  // CON-003 (ADR-068 § 3): drafts the contract an awarded tender calls for. Reads only
  // TENDER_AWARDED, as a claim: the award — and its amount, which is on no event — is
  // asked of construction-service before anything is written (ADR-061 § 4, A-13).
  // And ORGANIZATION_MOVED (Q-83, #231 round 2): a signing policy a union wrote must stop
  // governing an employer that left the union's subtree. Reads only that event, as a trigger:
  // the answer is asked of organization-service on every delivery.
  // And SETTLEMENT_COMPLETED (CON-003 PR 6c, ADR-068 § 6 (3)), as a trigger only: a statement is
  // SETTLED only once economic-service itself confirms its obligation settled in full (I5, A-13).
  'contract-service': Object.freeze({
    groups: Object.freeze([
      'contract-service.organization-moves',
      'contract-service.tender-awarded',
      'contract-service.settlement-completed',
    ] as const),
    subscribes: Object.freeze([
      'rasta.construction.v1',
      'rasta.organization.v1',
      'rasta.economic.v1',
    ] as const),
    deadLetterTopic: 'rasta.contract.v1.dlq',
  }),
  // RUN-005 (ADR-048 § 2, § 3): mirrors the physical half of a return onto the return request
  // marketplace owns. Reads only the RETURN_SHIPMENT_* events of inventory-service, each as a
  // claim about goods that is checked against the request before anything is written; it
  // creates no money effect (ADR-061 § 4 needs no source read) and asks for none.
  'marketplace-service': Object.freeze({
    groups: Object.freeze(['marketplace-service.return-mirror'] as const),
    subscribes: Object.freeze(['rasta.inventory.v1'] as const),
    deadLetterTopic: 'rasta.marketplace.v1.dlq',
  }),
  'supplier-service': Object.freeze({
    groups: Object.freeze(['supplier-service.performance'] as const),
    subscribes: Object.freeze(['rasta.marketplace.v1'] as const),
    deadLetterTopic: 'rasta.supplier.v1.dlq',
  }),
  'audit-service': Object.freeze({
    groups: Object.freeze([
      'audit-service.domain-projector',
      'audit-service.trail',
      'audit-service.ops-replay',
      'audit-service.tender-evidence',
      'audit-service.rfq-evidence',
    ] as const),
    subscribes: EVERY_DECLARED_TOPIC,
    deadLetterTopic: 'rasta.audit.v1.dlq',
  }),
  // RUN-001 (ADR-071 § 1): read models built from events only, never from another service's
  // database. PR 1 reads MAINTENANCE_COMPLETED into `fact_maintenance`; each later projection
  // adds its topic here when it lands (ADR-071 § 3), never before.
  'analytics-service': Object.freeze({
    groups: Object.freeze(['analytics-service.maintenance-facts'] as const),
    subscribes: Object.freeze(['rasta.maintenance.v1'] as const),
    deadLetterTopic: 'rasta.analytics.v1.dlq',
  }),
});

export type DeclaredConsumer = keyof typeof TOPIC_CONSUMERS;

/** The separator between a service and the purpose in a consumer-group id. */
export const CONSUMER_GROUP_SEPARATOR = '.';

const BY_SERVICE: Readonly<
  Record<string, { subscribes: readonly string[]; deadLetterTopic: string }>
> = TOPIC_CONSUMERS;

export function isDeclaredConsumer(service: string): service is DeclaredConsumer {
  return Object.prototype.hasOwnProperty.call(BY_SERVICE, service);
}

/**
 * The service whose namespace a consumer-group id is in: the part before the
 * first `.`, or `undefined` when there is none. `fleet-service.asset-sync` →
 * `fleet-service`. Says nothing about whether that service is declared.
 */
export function consumerGroupService(groupId: string): string | undefined {
  const at = groupId.indexOf(CONSUMER_GROUP_SEPARATOR);
  return at > 0 ? groupId.slice(0, at) : undefined;
}

/**
 * Why a consumer does not match its declaration, or `undefined` when it does.
 *
 * `service` is the service the consumer acts for. Returned as text so the one
 * caller (`EventConsumer`) can fail at startup with it; nothing here depends on
 * the consumer's own claims beyond what is passed in.
 */
export function consumerDeclarationProblem(
  service: string,
  consumer: { groupId: string; topics: readonly string[]; deadLetterTopic?: string },
): string | undefined {
  // The texts name a service only once it is a declared one, and never the
  // group: a consumer's principal and group can come from the environment
  // (SERVICE_NAME, KAFKA_CONSUMER_GROUP), and these reach the boot log through
  // EventConsumer's refusal (#385 r4). Topics are the caller's constants.
  const declared = BY_SERVICE[service];
  if (!isDeclaredConsumer(service) || declared === undefined) {
    return "the consumer's service is not declared in TOPIC_CONSUMERS";
  }
  if (consumerGroupService(consumer.groupId) !== service) {
    return `the consumer group is outside ${service}'s namespace (${service}${CONSUMER_GROUP_SEPARATOR}…)`;
  }
  // A topic's `.retry` twin is read under the same declaration: it carries
  // replays of the same stream (docs/runbooks/replay-dlq.md).
  const undeclared = consumer.topics.filter(
    (topic) => !isDeclaredTopic(topic) || !declared.subscribes.includes(ownerTopicOf(topic)),
  );
  if (undeclared.length > 0) {
    return `${service} does not declare a subscription to ${undeclared.join(', ')}`;
  }
  // Required, not merely checked when present (Codex review of #128, round 2):
  // a consumer without a dead-letter topic logs what it cannot process and
  // commits past it, so a malformed or retry-exhausted event — a financial
  // one included — is lost. Every declared consumer dead-letters; there is no
  // exception, and none is inferred from an omission.
  if (consumer.deadLetterTopic === undefined) {
    return `${service} must dead-letter to ${declared.deadLetterTopic}; without it an unprocessable event is lost`;
  }
  if (consumer.deadLetterTopic !== declared.deadLetterTopic) {
    return `${service} dead-letters to ${declared.deadLetterTopic}, not ${consumer.deadLetterTopic}`;
  }
  return undefined;
}
