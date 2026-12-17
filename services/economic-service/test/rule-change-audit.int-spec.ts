import request from 'supertest';
import type { Server } from 'node:http';
import { ulid } from 'ulid';
import { runUnscoped } from '@rasta/nest-common';
import { apiTenant, bearer, startApi, type ApiHarness } from './api-helpers';
import { cleanup, id, ITEST_REWARD_PROFILE } from './helpers';

/**
 * Every commission and reward rule change leaves a record: who, when, and the
 * terms before and after (docs/10 § 10.7, ADR-023).
 *
 * `updatedBy` on the row said who touched it last and nothing about what it
 * had been. The record is an outbox event written in the same transaction as
 * the change, so a rule cannot change without one and a record cannot
 * describe a change that rolled back — which is also why a refused change is
 * asserted here to have written nothing.
 */
describe('rule change audit records', () => {
  let harness: ApiHarness;
  let http: Server;

  const org = apiTenant('RULE-AUDIT');
  const actorId = `USR-RULE-AUDIT-${ulid().slice(-8)}`;
  const asSystem = () =>
    `Bearer ${bearer({
      sub: `sub-${ulid()}`,
      rastaUserId: actorId,
      organizationId: org,
      organizationIds: [org],
      roles: ['SYSTEM_ADMIN'],
    })}`;

  interface ChangeRecord {
    ruleId: string;
    change: 'CREATED' | 'UPDATED';
    changedBy: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  }

  async function recordsFor(eventName: string, ruleId: string): Promise<ChangeRecord[]> {
    const rows = await runUnscoped('the suite reads the outbox it asserts on', () =>
      harness.prisma.client.outboxMessage.findMany({
        where: { organizationId: org, eventName, aggregateId: ruleId },
        orderBy: { createdAt: 'asc' },
      }),
    );
    // The outbox stores the whole envelope; the record is its payload.
    return rows.map((row) => (row.payload as unknown as { payload: ChangeRecord }).payload);
  }

  beforeAll(async () => {
    harness = await startApi({ environment: { RASTA_PROVINCE_PROFILE: ITEST_REWARD_PROFILE } });
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [org]);
    await harness.close();
  });

  it('commits one audit event per command across concurrent creates and delayed withdrawals', async () => {
    const auth = asSystem();
    const key = ulid();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const create = () =>
      request(http)
        .post('/v1/commissions/rules')
        .set('authorization', auth)
        .set('Idempotency-Key', key)
        .send({
          organizationId: org,
          businessLine: 'PARTS',
          rateBasisPoints: 125,
          validFrom: tomorrow,
        });
    const pair = await Promise.all([create(), create()]);
    const { body } = await create().expect(201);
    expect(pair.some((response) => response.status === 201)).toBe(true);
    for (const response of pair) {
      if (response.status === 409) expect(response.headers['retry-after']).toBeDefined();
      else {
        expect(response.status).toBe(201);
        expect(response.body).toEqual(body);
      }
    }
    const edit = (command: string, status: string) =>
      request(http)
        .patch(`/v1/commissions/rules/${body.id}`)
        .set('authorization', auth)
        .set('Idempotency-Key', command)
        .send({ status });
    const first = await edit(key, 'INACTIVE').expect(200);
    await edit(ulid(), 'ACTIVE').expect(200);
    await edit(key, 'INACTIVE').expect(200, first.body);
    await edit(key, 'ACTIVE').expect(409);
    const changes = await recordsFor('COMMISSION_RULE_CHANGED', body.id);
    expect(changes.map((r) => r.after.status)).toEqual(['ACTIVE', 'INACTIVE', 'ACTIVE']);
  });

  it('records a commission rule’s creation, its close, and not a refused reprice', async () => {
    const created = await request(http)
      .post('/v1/commissions/rules')
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({ organizationId: org, businessLine: 'LOGISTICS', rateBasisPoints: 120 })
      .expect(201);
    const ruleId = created.body.id as string;

    const [creation] = await recordsFor('COMMISSION_RULE_CHANGED', ruleId);
    expect(creation).toMatchObject({
      ruleId,
      change: 'CREATED',
      changedBy: actorId,
      before: null,
      after: {
        organizationId: org,
        businessLine: 'LOGISTICS',
        transactionType: null,
        rateBasisPoints: 120,
        validTo: null,
        status: 'ACTIVE',
      },
    });

    await request(http)
      .patch(`/v1/commissions/rules/${ruleId}`)
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({ rateBasisPoints: 300 })
      .expect(400);
    expect(await recordsFor('COMMISSION_RULE_CHANGED', ruleId)).toHaveLength(1);

    const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await request(http)
      .patch(`/v1/commissions/rules/${ruleId}`)
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({ validTo: inAnHour, label: 'بسته — جایگزین دارد' })
      .expect(200);

    const records = await recordsFor('COMMISSION_RULE_CHANGED', ruleId);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      change: 'UPDATED',
      changedBy: actorId,
      before: { rateBasisPoints: 120, validTo: null, label: null },
      after: { rateBasisPoints: 120, validTo: inAnHour, label: 'بسته — جایگزین دارد' },
    });

    // Deactivated while in force: recorded as the end it is, the status kept
    // (docs/23 D-057) — the terms audit-service keeps (F5).
    await request(http)
      .patch(`/v1/commissions/rules/${ruleId}`)
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({ status: 'INACTIVE' })
      .expect(200);
    const [, , deactivation] = await recordsFor('COMMISSION_RULE_CHANGED', ruleId);
    expect(deactivation).toMatchObject({
      change: 'UPDATED',
      before: { status: 'ACTIVE', validTo: inAnHour },
      after: { status: 'ACTIVE' },
    });
    expect(deactivation?.after.validTo).not.toBe(inAnHour);
  });

  it('publishes the record as v2, the shape audit-service decodes (docs/07 § 7.8)', async () => {
    // A platform-wide rule far in the future: in force for nothing any suite
    // prices, and in no other run's window.
    const start = Date.now() + (365 + Math.floor(Math.random() * 100_000)) * 86_400_000;
    const created = await request(http)
      .post('/v1/commissions/rules')
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({
        businessLine: 'PROCUREMENT',
        transactionType: 'PROCUREMENT_ORDER',
        rateBasisPoints: 0,
        validFrom: new Date(start).toISOString(),
        validTo: new Date(start + 60_000).toISOString(),
      })
      .expect(201);

    const [row] = await runUnscoped('the suite reads the outbox it asserts on', () =>
      harness.prisma.client.outboxMessage.findMany({
        where: { eventName: 'COMMISSION_RULE_CHANGED', aggregateId: created.body.id },
      }),
    );
    // Recorded under the organization the administrator acted from.
    expect(row?.organizationId).toBe(org);
    expect(row?.eventVersion).toBe(2);
    const envelope = row?.payload as unknown as { eventVersion: number; payload: ChangeRecord };
    expect(envelope.eventVersion).toBe(2);
    expect(envelope.payload.after).toMatchObject({
      organizationId: null,
      businessLine: 'PROCUREMENT',
      transactionType: 'PROCUREMENT_ORDER',
      rateBasisPoints: 0,
    });
  });

  it('records a reward rule’s creation and close, and not a refused change of terms', async () => {
    const created = await request(http)
      .post('/v1/rewards/rules')
      .set('authorization', asSystem())
      .set('idempotency-key', id('api-reward-rule'))
      .send({ organizationId: org, triggerEvent: 'MAINTENANCE_COMPLETED', points: 7 })
      .expect(201);
    const ruleId = created.body.id as string;

    const [creation] = await recordsFor('REWARD_RULE_CHANGED', ruleId);
    expect(creation).toMatchObject({
      change: 'CREATED',
      changedBy: actorId,
      before: null,
      after: { points: 7, creditPerPointMinor: null },
    });

    await request(http)
      .patch(`/v1/rewards/rules/${ruleId}`)
      .set('authorization', asSystem())
      .set('idempotency-key', id('reward-patch'))
      .send({ creditPerPointMinor: '1000' })
      .expect(400);
    expect(await recordsFor('REWARD_RULE_CHANGED', ruleId)).toHaveLength(1);

    const authorization = asSystem();
    const patch = (key: string, status: string) =>
      request(http)
        .patch(`/v1/rewards/rules/${ruleId}`)
        .set('authorization', authorization)
        .set('idempotency-key', key)
        .send({ status });
    const firstKey = id('reward-patch');
    const first = await patch(firstKey, 'INACTIVE').expect(200);
    await patch(firstKey, 'INACTIVE').expect(200, first.body);

    const records = await recordsFor('REWARD_RULE_CHANGED', ruleId);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      change: 'UPDATED',
      before: { status: 'ACTIVE', points: 7 },
      after: { status: 'INACTIVE', points: 7 },
    });
    await patch(id('reward-patch'), 'ACTIVE').expect(200);
    await patch(firstKey, 'INACTIVE').expect(200, first.body);
    const final = await recordsFor('REWARD_RULE_CHANGED', ruleId);
    expect(final).toHaveLength(3);
    expect(final[2]?.after).toMatchObject({ status: 'ACTIVE' });
  });
});
