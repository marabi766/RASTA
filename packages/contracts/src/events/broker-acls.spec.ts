import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BROKER_ADMIN_PRINCIPAL,
  DEVELOPMENT_PRINCIPALS,
  OPS_REPLAY_PRINCIPAL,
  brokerAclDocument,
  brokerAcls,
  brokerPrincipals,
  brokerTopicLine,
  brokerTopics,
  deadLetterSources,
  BROKER_PROFILES,
  type AclBinding,
  type BrokerProfile,
} from './broker-acls';
import { DLQ_ADDED_HEADERS_MAX_BYTES } from './dead-letter-size';
import { TOPIC_PRODUCERS } from './topic-producers';
import { TOPIC_CONSUMERS } from './topic-consumers';
import { NEVER_AUTO_REPLAY_TOPICS } from './envelope';
import { OPS_REPLAY_TOPIC } from './ops-replay';

/**
 * RUN-006: the broker's ACLs, derived from the topology contracts. Each test
 * states a rule the generated set must never break; the broker tests
 * (`scripts/kafka-acl.broker.test.mjs`) then prove the broker enforces it.
 */

const PROFILES: readonly BrokerProfile[] = BROKER_PROFILES;
const DECLARED_TOPICS = Object.keys(TOPIC_PRODUCERS);
const DEAD_LETTERS: readonly string[] = Object.values(TOPIC_CONSUMERS).map(
  (entry) => entry.deadLetterTopic,
);
const DEVELOPMENT = new Set<string>(Object.values(DEVELOPMENT_PRINCIPALS));

const where = (acls: AclBinding[], match: Partial<AclBinding>) =>
  acls.filter((acl) =>
    Object.entries(match).every(([key, value]) => acl[key as keyof AclBinding] === value),
  );
const principalsOf = (acls: AclBinding[]) => [...new Set(acls.map((acl) => acl.principal))].sort();

describe.each(PROFILES)('brokerAcls(%s)', (profile) => {
  const acls = brokerAcls(profile);

  it('lets exactly TOPIC_PRODUCERS write each declared topic', () => {
    for (const topic of DECLARED_TOPICS) {
      const writers = principalsOf(
        where(acls, { resourceType: 'TOPIC', resourceName: topic, operation: 'WRITE' }),
      );
      expect([topic, writers]).toEqual([
        topic,
        [...TOPIC_PRODUCERS[topic as keyof typeof TOPIC_PRODUCERS]].sort(),
      ]);
    }
  });

  it('lets each consumer read exactly what it subscribes to, and its retry twin', () => {
    for (const [service, { subscribes }] of Object.entries(TOPIC_CONSUMERS)) {
      const reads = where(acls, { principal: service, resourceType: 'TOPIC', operation: 'READ' })
        .map((acl) => acl.resourceName)
        .sort();
      expect([service, reads]).toEqual([
        service,
        subscribes.flatMap((topic) => [topic, `${topic}.retry`]).sort(),
      ]);
    }
  });

  it('grants the dispatcher only read access to the named sources and their retries', () => {
    const topics = where(acls, { principal: 'notification-service', resourceType: 'TOPIC' });
    for (const acl of topics) expect(acl.patternType).toBe('LITERAL');
    const sources = [
      'rasta.economic.v1',
      'rasta.insurance.v1',
      'rasta.inventory.v1',
      'rasta.maintenance.v1',
      'rasta.marketplace.v1',
      'rasta.procurement.v1',
      'rasta.supplier.v1',
    ];
    const reads = sources.flatMap((source) => [source, source + '.retry']);
    expect(
      where(topics, { operation: 'READ' })
        .map((acl) => acl.resourceName)
        .sort(),
    ).toEqual(reads);
    for (const resourceName of reads) {
      expect(where(topics, { resourceName }).map((acl) => acl.operation)).toEqual(['READ']);
    }
    for (const source of sources) {
      expect(where(topics, { resourceName: source + '.dlq' })).toEqual([]);
    }
    expect(
      where(topics, { operation: 'WRITE' })
        .map((acl) => acl.resourceName)
        .sort(),
    ).toEqual(['rasta.notification.v1', 'rasta.notification.v1.dlq']);
  });

  it('limits the dispatcher to its own group namespace across all source topics', () => {
    expect(where(acls, { principal: 'notification-service', resourceType: 'GROUP' })).toEqual([
      {
        principal: 'notification-service',
        resourceType: 'GROUP',
        resourceName: 'notification-service.',
        patternType: 'PREFIXED',
        operation: 'READ',
      },
    ]);
  });

  it('lets each dead-letter topic be written only by its consumer', () => {
    for (const [service, { deadLetterTopic }] of Object.entries(TOPIC_CONSUMERS)) {
      expect(
        principalsOf(where(acls, { resourceName: deadLetterTopic, operation: 'WRITE' })),
      ).toEqual([service]);
    }
  });

  it('lets only ops-replay write a retry topic, and nobody that of a never-replayed topic', () => {
    const writers = principalsOf(
      acls.filter((acl) => acl.operation === 'WRITE' && acl.resourceName.endsWith('.retry')),
    );
    expect(writers).toEqual([OPS_REPLAY_PRINCIPAL]);
    for (const topic of DECLARED_TOPICS) {
      expect(
        where(acls, {
          principal: OPS_REPLAY_PRINCIPAL,
          resourceName: `${topic}.retry`,
          operation: 'WRITE',
        }),
      ).toHaveLength(NEVER_AUTO_REPLAY_TOPICS.has(topic) ? 0 : 1);
    }
    // Least privilege (PM, round 1 on #144): the tool never replays the
    // economic stream, so ops-replay may not write its .retry either.
    expect(where(acls, { resourceName: 'rasta.economic.v1.retry', operation: 'WRITE' })).toEqual(
      [],
    );
  });

  it('lets only ops-replay (and, in development, the test observer) read a dead-letter topic', () => {
    const readers = principalsOf(
      acls.filter((acl) => acl.operation === 'READ' && DEAD_LETTERS.includes(acl.resourceName)),
    );
    expect(readers).toEqual(
      profile === 'development'
        ? [DEVELOPMENT_PRINCIPALS.observer, OPS_REPLAY_PRINCIPAL].sort()
        : [OPS_REPLAY_PRINCIPAL],
    );
  });

  it('lets ops-replay read every replayable subscribed topic — for the staleness check — and write none of them', () => {
    const subscribed = new Set(Object.values(TOPIC_CONSUMERS).flatMap((c) => [...c.subscribes]));
    const reads = where(acls, { principal: OPS_REPLAY_PRINCIPAL, operation: 'READ' })
      .filter(
        (acl) =>
          acl.resourceType === 'TOPIC' &&
          !DEAD_LETTERS.includes(acl.resourceName) &&
          !acl.resourceName.endsWith('.retry'),
      )
      .map((acl) => acl.resourceName)
      .sort();
    expect(reads).toEqual([...subscribed].filter((t) => !NEVER_AUTO_REPLAY_TOPICS.has(t)).sort());
    // audit-service subscribes to the economic stream, yet the tool never
    // replays it: no READ there (Codex round 1 on #144, H2).
    expect(subscribed.has('rasta.economic.v1')).toBe(true);
    expect(reads).not.toContain('rasta.economic.v1');
    // A never-replayed topic the contracts do not declare would exclude nothing.
    for (const name of NEVER_AUTO_REPLAY_TOPICS)
      expect(Object.keys(TOPIC_PRODUCERS)).toContain(name);
    // Its WRITE is the .retry twins and its own replay record alone: never
    // another original, never a dead letter.
    const writes = where(acls, {
      principal: OPS_REPLAY_PRINCIPAL,
      operation: 'WRITE',
      resourceType: 'TOPIC',
    })
      .map((acl) => acl.resourceName)
      .sort();
    expect(writes).toEqual(
      [
        OPS_REPLAY_TOPIC,
        ...DECLARED_TOPICS.filter((t) => !NEVER_AUTO_REPLAY_TOPICS.has(t)).map((t) => `${t}.retry`),
      ].sort(),
    );
    // And its groups stay in its own namespace.
    expect(
      where(acls, { principal: OPS_REPLAY_PRINCIPAL, resourceType: 'GROUP' }).map((acl) => [
        acl.resourceName,
        acl.patternType,
        acl.operation,
      ]),
    ).toEqual([[`${OPS_REPLAY_PRINCIPAL}.`, 'PREFIXED', 'READ']]);
  });

  it('lets ops-replay alone write its replay record, rasta.ops.replay.v1, which audit-service reads', () => {
    expect(
      principalsOf(where(acls, { resourceName: OPS_REPLAY_TOPIC, operation: 'WRITE' })),
    ).toEqual([OPS_REPLAY_PRINCIPAL]);
    expect(
      principalsOf(where(acls, { resourceName: OPS_REPLAY_TOPIC, operation: 'READ' })).filter(
        (p) => p !== DEVELOPMENT_PRINCIPALS.observer && p !== OPS_REPLAY_PRINCIPAL,
      ),
    ).toEqual(['audit-service']);
    // And it still writes no original but that one, and not the economic stream's .retry.
    const writes = where(acls, {
      principal: OPS_REPLAY_PRINCIPAL,
      operation: 'WRITE',
      resourceType: 'TOPIC',
    }).map((acl) => acl.resourceName);
    expect(writes.filter((t) => !t.endsWith('.retry'))).toEqual([OPS_REPLAY_TOPIC]);
    expect(writes).not.toContain('rasta.economic.v1.retry');
  });

  it('lets ops-replay alone hold a transactional id, only under ops-replay.', () => {
    // One Kafka transaction per replay and its record (round 1 on #166).
    expect(
      where(acls, { resourceType: 'TRANSACTIONAL_ID' }).map((acl) => [
        acl.principal,
        acl.resourceName,
        acl.patternType,
        acl.operation,
      ]),
    ).toEqual([[OPS_REPLAY_PRINCIPAL, `${OPS_REPLAY_PRINCIPAL}.`, 'PREFIXED', 'WRITE']]);
  });

  it('lets ops-replay read exactly the .retry topics it writes — for --check-marker — never a never-replayed one', () => {
    // Round 3 on #166: after a commit whose answer was lost, the tool reads
    // the replay's own position read-committed, as ops-replay.
    const retryOf = (operation: 'READ' | 'WRITE') =>
      where(acls, { principal: OPS_REPLAY_PRINCIPAL, operation, resourceType: 'TOPIC' })
        .map((acl) => acl.resourceName)
        .filter((name) => name.endsWith('.retry'))
        .sort();
    expect(retryOf('READ')).toEqual(retryOf('WRITE'));
    expect(retryOf('READ')).toEqual(
      DECLARED_TOPICS.filter((t) => !NEVER_AUTO_REPLAY_TOPICS.has(t))
        .map((t) => `${t}.retry`)
        .sort(),
    );
    for (const name of NEVER_AUTO_REPLAY_TOPICS) {
      expect(
        where(acls, { principal: OPS_REPLAY_PRINCIPAL, resourceName: `${name}.retry` }),
      ).toEqual([]);
    }
    for (const acl of where(acls, { principal: OPS_REPLAY_PRINCIPAL, resourceType: 'TOPIC' })) {
      expect(acl.patternType).toBe('LITERAL');
    }
  });

  it('grants groups only by prefix, and only within the principal’s own namespace (tools only describe)', () => {
    for (const acl of where(acls, { resourceType: 'GROUP' })) {
      expect(acl.patternType).toBe('PREFIXED');
      expect(acl.resourceName.endsWith('.')).toBe(true);
      if (acl.operation === 'READ') expect(acl.resourceName).toBe(`${acl.principal}.`);
      else expect([acl.principal, acl.operation]).toEqual([acl.principal, 'DESCRIBE']);
    }
  });

  it('has no wildcard principal, no literal * resource and no prefix shorter than a namespace', () => {
    for (const acl of acls) {
      expect(acl.principal).not.toMatch(/\*/);
      expect(acl.resourceName).not.toBe('*');
      expect(acl.resourceName.length).toBeGreaterThan(0);
      if (acl.patternType === 'PREFIXED') expect(acl.resourceName).toMatch(/^[a-z][a-z0-9-]*\.$/);
    }
  });

  it('never names the admin, which is a super user used only to bootstrap', () => {
    expect(principalsOf(acls)).not.toContain(BROKER_ADMIN_PRINCIPAL);
    expect(brokerPrincipals(profile)).not.toContain(BROKER_ADMIN_PRINCIPAL);
  });

  it('never lets a service write a topic it does not own, or read one it does not subscribe to', () => {
    // ops-replay's .retry writes are its own rule, stated above.
    const services = new Set(
      [...Object.values(TOPIC_PRODUCERS).flat(), ...Object.keys(TOPIC_CONSUMERS)].filter(
        (name) => name !== OPS_REPLAY_PRINCIPAL,
      ),
    );
    for (const acl of acls.filter((a) => services.has(a.principal) && a.resourceType === 'TOPIC')) {
      if (acl.operation === 'WRITE') {
        const owned = Object.entries(TOPIC_PRODUCERS)
          .filter(([, producers]) => (producers as readonly string[]).includes(acl.principal))
          .map(([topic]) => topic);
        const dlq = (TOPIC_CONSUMERS as Record<string, { deadLetterTopic: string }>)[acl.principal]
          ?.deadLetterTopic;
        expect([...owned, dlq]).toContain(acl.resourceName);
      }
    }
  });
});

describe('profiles', () => {
  it('gives deployment no development principal', () => {
    const principals = [
      ...principalsOf(brokerAcls('deployment')),
      ...brokerPrincipals('deployment'),
    ];
    for (const name of DEVELOPMENT) expect(principals).not.toContain(name);
  });

  it('gives development exactly the three tools on top of deployment', () => {
    expect(brokerPrincipals('development')).toEqual(
      [...brokerPrincipals('deployment'), ...DEVELOPMENT].sort(),
    );
  });

  it('lists a credential for every principal that has a binding', () => {
    for (const profile of PROFILES) {
      for (const principal of principalsOf(brokerAcls(profile))) {
        expect(brokerPrincipals(profile)).toContain(principal);
      }
    }
  });
});

describe('the development principals', () => {
  it('only ever read or describe: the observer, the UI and the exporter write nothing', () => {
    const acls = brokerAcls('development');
    for (const principal of DEVELOPMENT) {
      expect(where(acls, { principal, operation: 'WRITE' })).toEqual([]);
    }
  });
});

describe('the committed bootstrap files', () => {
  const dir = resolve(__dirname, '../../../../infrastructure/docker/kafka');
  const lines = (file: string) =>
    readFileSync(resolve(dir, file), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0 && !line.startsWith('#'));

  it.each(PROFILES)(
    'broker-acls.%s.json is what the contracts generate (run `pnpm kafka:acl:generate`)',
    (profile) => {
      const committed: unknown = JSON.parse(
        readFileSync(resolve(dir, `broker-acls.${profile}.json`), 'utf8'),
      );
      expect(committed).toEqual(brokerAclDocument(profile));
    },
  );

  it.each(PROFILES)('principals.%s.txt lists the same principals, one per line', (profile) => {
    expect(lines(`principals.${profile}.txt`)).toEqual(brokerPrincipals(profile));
  });

  it('topics.txt is what the contracts generate', () => {
    expect(lines('topics.txt')).toEqual(brokerTopics().map(brokerTopicLine));
    // create-topics.sh derives a dead-letter topic's limit on the broker from
    // this bound and the effective limits of the sources listed (r4 F2).
    expect(
      readFileSync(resolve(dir, 'topics.txt'), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('#@ ')),
    ).toEqual([`#@ dead-letter-added-headers-max-bytes ${DLQ_ADDED_HEADERS_MAX_BYTES}`]);
  });

  it('lists each dead-letter topic with its sources, and no other topic with any', () => {
    const topics = brokerTopics();
    const sources = deadLetterSources();
    for (const topic of topics) {
      if (topic.kind === 'dead-letter') {
        expect(topic.sources).toEqual(sources.get(topic.name));
        // No dead-letter topic is itself a source: create-topics.sh raises
        // every dead-letter topic before any source.
        for (const source of topic.sources ?? []) {
          expect(topics.find((t) => t.name === source)?.kind).not.toBe('dead-letter');
        }
      } else {
        expect(topic.sources).toBeUndefined();
      }
    }
    expect(sources.get('rasta.economic.v1.dlq')).toEqual(
      expect.arrayContaining(['rasta.fleet.v1', 'rasta.fleet.v1.retry', 'rasta.contract.v1']),
    );
  });

  it('lists every notification DLQ source including suppliers and retries', () => {
    const dlq = brokerTopics().find((topic) => topic.name === 'rasta.notification.v1.dlq');
    expect(dlq?.sources).toEqual([
      'rasta.economic.v1',
      'rasta.economic.v1.retry',
      'rasta.insurance.v1',
      'rasta.insurance.v1.retry',
      'rasta.inventory.v1',
      'rasta.inventory.v1.retry',
      'rasta.maintenance.v1',
      'rasta.maintenance.v1.retry',
      'rasta.marketplace.v1',
      'rasta.marketplace.v1.retry',
      'rasta.procurement.v1',
      'rasta.procurement.v1.retry',
      'rasta.supplier.v1',
      'rasta.supplier.v1.retry',
    ]);
  });

  it('creates exactly the topics the contracts and the ACLs name — no more, no fewer (review of #131, #2)', () => {
    const created = new Set(brokerTopics().map((topic) => topic.name));
    const named = new Set<string>();
    for (const name of DECLARED_TOPICS) {
      named.add(name);
      named.add(`${name}.retry`);
    }
    for (const name of DEAD_LETTERS) named.add(name);
    for (const profile of PROFILES) {
      for (const acl of brokerAcls(profile)) {
        if (acl.resourceType === 'TOPIC' && acl.patternType === 'LITERAL')
          named.add(acl.resourceName);
      }
    }
    expect([...created].sort()).toEqual([...named].sort());
    expect(created).toContain('rasta.audit.trail.v1.retry');
  });

  it('create-topics.sh creates from topics.txt, with no topic list of its own', () => {
    const script = readFileSync(resolve(dir, 'create-topics.sh'), 'utf8');
    expect(script).toContain('topics.txt');
    expect(script).not.toMatch(/rasta\.[a-z]+\.v1/);
  });

  it('create-topics.sh connects only as the admin over SASL_SSL', () => {
    const script = readFileSync(resolve(dir, 'create-topics.sh'), 'utf8');
    expect(script).toContain(':?the admin password is not set');
    expect(script).toContain("echo 'security.protocol=SASL_SSL'");
    const calls = script.split('\n').filter((line) => /"\$\{KAFKA_BIN\}"\/kafka-/.test(line));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toContain('"${ADMIN_CONFIG[@]}"');
  });
});
