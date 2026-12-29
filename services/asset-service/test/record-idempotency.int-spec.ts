import {
  Module,
  VersioningType,
  type INestApplication,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ulid } from 'ulid';
import { scopedPolicyReceiptSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import {
  AssetController,
  ATTACH_DOCUMENT_ENDPOINT,
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
} from '../src/asset/asset.controller';
import { IdempotencyStore } from '../src/asset/idempotency';
import { InsuranceService } from '../src/insurance/insurance.service';
import { ClaimService } from '../src/insurance/claim.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { FakeDocuments, asActor, newPrisma, tenants } from './helpers';
import { clearingOwners } from './transfer-clearance.fake';

/**
 * Idempotency-Key on the two records an asset takes — an insurance policy and a
 * technical inspection (EXP-002 slice 6, docs/06 § 6.8) — against real
 * PostgreSQL, behind a real HTTP stack (the platform's role guard and exception
 * filter, the caller's context set by a middleware as the request context
 * middleware does).
 *
 * Every claim is about what the database holds after the requests: how many
 * rows exist, how many events wait in the outbox, how many timeline entries
 * were written, and what each caller was answered. These POSTs create rows, so
 * without the key a replayed form records the same policy or inspection twice;
 * an inspection has no natural unique key at all, which is why the key is the
 * only thing that stops it.
 */
const day = 86_400_000;

const POLICY = (over: Record<string, unknown> = {}) => ({
  policyNumber: `POL-${ulid().slice(-8)}`,
  insurerName: 'بیمه نمونه',
  coverage: 'THIRD_PARTY',
  premiumMinor: '120000000',
  validFrom: new Date(Date.now() - day).toISOString(),
  validTo: new Date(Date.now() + 300 * day).toISOString(),
  ...over,
});

const INSPECTION = (over: Record<string, unknown> = {}) => ({
  certificateNo: `INSP-${ulid().slice(-8)}`,
  centerName: 'مرکز معاینه نمونه',
  inspectedAt: new Date(Date.now() - 2 * day).toISOString(),
  validTo: new Date(Date.now() + 360 * day).toISOString(),
  result: 'PASSED',
  ...over,
});

const DOCUMENT = (over: Record<string, unknown> = {}) => ({
  documentId: `DOC_${ulid()}`,
  kind: 'OWNERSHIP_TITLE',
  title: 'سند مالکیت',
  ...over,
});

interface Route {
  readonly name: string;
  readonly path: (assetId: string) => string;
  /**
   * Where the records are read back, and how the answer lists them: the two
   * records have a list of their own; a document reference is read on the
   * dossier (there is no `GET …/documents`).
   */
  readonly readPath: (assetId: string) => string;
  readonly listed: (body: Record<string, unknown>) => string[];
  /** The aggregate the event is published on: the record, or the asset itself. */
  readonly aggregate: 'record' | 'asset';
  readonly body: (over?: Record<string, unknown>) => Record<string, unknown>;
  readonly table: string;
  readonly aggregateType: string;
  readonly recordedEvent: string;
  /** A different body for the same record kind. */
  readonly other: Record<string, unknown>;
  /** A body the service refuses with a business rule, then corrects. */
  readonly refused: Record<string, unknown>;
  readonly corrected: Record<string, unknown>;
}

const ROUTES: readonly Route[] = [
  {
    name: 'insurance policy',
    path: (assetId) => `/v1/assets/${assetId}/insurance-policies`,
    readPath: (assetId) => `/v1/assets/${assetId}/insurance-policies`,
    listed: (body) => (body as unknown as { id: string }[]).map((record) => record.id),
    aggregate: 'record',
    body: POLICY,
    table: 'insurance_policy',
    aggregateType: 'InsurancePolicy',
    recordedEvent: 'INSURANCE_RECORDED',
    other: { coverage: 'COMPREHENSIVE' },
    refused: {
      validFrom: new Date(Date.now() - 400 * day).toISOString(),
      validTo: new Date(Date.now() - 35 * day).toISOString(),
    },
    corrected: {},
  },
  {
    name: 'technical inspection',
    path: (assetId) => `/v1/assets/${assetId}/inspections`,
    readPath: (assetId) => `/v1/assets/${assetId}/inspections`,
    listed: (body) => (body as unknown as { id: string }[]).map((record) => record.id),
    aggregate: 'record',
    body: INSPECTION,
    table: 'technical_inspection',
    aggregateType: 'TechnicalInspection',
    recordedEvent: 'INSPECTION_RECORDED',
    other: { result: 'CONDITIONAL' },
    // validTo before inspectedAt is refused by the body's own rule.
    refused: { validTo: new Date(Date.now() - 10 * day).toISOString() },
    corrected: {},
  },
  {
    name: 'document reference',
    path: (assetId) => `/v1/assets/${assetId}/documents`,
    readPath: (assetId) => `/v1/assets/${assetId}/dossier`,
    listed: (body) => (body.documents as { id: string }[]).map((document) => document.id),
    aggregate: 'asset',
    body: DOCUMENT,
    table: 'asset_document_ref',
    aggregateType: 'Asset',
    recordedEvent: 'ASSET_DOCUMENT_ATTACHED',
    other: { kind: 'MANUAL' },
    // A title below the service's two-character floor is refused by the body.
    refused: { title: 'x' },
    corrected: {},
  },
];

/** document-service, as asset-service asks it who owns a document. */
const documents = new FakeDocuments();

describe('recording an insurance policy, an inspection or a document reference under an Idempotency-Key', () => {
  let prisma: PrismaService;
  let assets: AssetService;
  /** The same repository, with owners that clear a transfer (ADR-062). */
  let transferring: AssetService;
  let http: INestApplication;

  const org = tenants();
  const manager = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };

  beforeAll(async () => {
    prisma = newPrisma();
    const repository = new AssetRepository(prisma);
    assets = new AssetService(repository, undefined, undefined, documents);
    transferring = new AssetService(repository, undefined, clearingOwners(), documents);
    for (const organizationId of [org.a, org.b]) {
      await repository.upsertOrganizationRef({
        id: organizationId,
        name: 'سازمان آزمون',
        type: 'DEHYARI',
        status: 'ACTIVE',
        sourceEvent: 'itest',
      });
    }
    const insurance = new InsuranceService(repository, assets, 30, {
      provinceId: 'test',
      modules: ['insurance'],
    });
    const store = new IdempotencyStore(prisma, {
      ASSET_IDEMPOTENCY_TTL_HOURS: 24,
      ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
    });

    const withCaller = (
      req: { headers: Record<string, string | undefined> },
      _res: unknown,
      next: () => void,
    ) => {
      runWithContext(
        {
          correlationId: `itest-${ulid()}`,
          requestId: `itest-${ulid()}`,
          organizationId: req.headers['x-test-org'] ?? org.a,
          userId: req.headers['x-test-user'] ?? manager.userId,
          roles: (req.headers['x-test-roles'] ?? 'FLEET_MANAGER').split(','),
          organizationIds: [],
          authType: 'USER',
          startedAt: Date.now(),
        },
        () => next(),
      );
    };
    @Module({
      controllers: [AssetController],
      providers: [
        { provide: AssetService, useValue: assets },
        { provide: InsuranceService, useValue: insurance },
        { provide: ClaimService, useValue: {} },
        { provide: IdempotencyStore, useValue: store },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
    class HttpModule implements NestModule {
      configure(consumer: MiddlewareConsumer): void {
        consumer.apply(withCaller).forRoutes('*');
      }
    }
    const moduleRef = await Test.createTestingModule({ imports: [HttpModule] }).compile();
    http = moduleRef.createNestApplication();
    http.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    http.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
      } as never),
    );
    await http.init();
  });

  afterAll(async () => {
    await http?.close();
    const orgs = [org.a, org.b];
    for (const table of [
      'outbox_message',
      'idempotency_key',
      'asset_timeline_entry',
      'insurance_policy',
      'technical_inspection',
      'asset_document_ref',
      'asset_transfer',
      'asset_location',
      'asset',
    ]) {
      await prisma.client.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE organization_id = ANY($1::text[])`,
        orgs,
      );
    }
    await prisma.client.$executeRawUnsafe(
      `DELETE FROM organization_ref WHERE id = ANY($1::text[])`,
      orgs,
    );
    await prisma.stop();
  });

  const machine = async (organizationId = org.a): Promise<string> => {
    const created = await asActor({ organizationId, userId: manager.userId }, () =>
      assets.create({ name: `لودر ${ulid().slice(-6)}`, type: 'LOADER', specifications: {} }),
    );
    return created.id;
  };

  interface Caller {
    org?: string;
    user?: string;
    roles?: string;
    credential?: string;
  }

  const post = (path: string, body: object, key: string | undefined, caller: Caller = {}) => {
    let req = request(http.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${caller.credential ?? 'synthetic-record-test'}`)
      .send(body);
    if (key !== undefined) req = req.set('Idempotency-Key', key);
    if (caller.org) req = req.set('x-test-org', caller.org);
    if (caller.user) req = req.set('x-test-user', caller.user);
    if (caller.roles) req = req.set('x-test-roles', caller.roles);
    return req;
  };

  const get = (path: string, caller: Caller = {}) => {
    let req = request(http.getHttpServer()).get(path);
    if (caller.org) req = req.set('x-test-org', caller.org);
    return req;
  };

  const rows = async (route: Route, assetId: string) =>
    (
      await prisma.client.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM ${route.table} WHERE asset_id = $1 ORDER BY id`,
        assetId,
      )
    ).map((row) => row.id);

  const events = async (route: Route, assetId: string): Promise<Record<string, number>> => {
    // A record's events are on the record; a document reference's are on the
    // asset itself, which has events of its own, so only its own are counted.
    const found =
      route.aggregate === 'asset'
        ? await prisma.client.$queryRawUnsafe<{ event_name: string; n: number }[]>(
            `SELECT event_name, count(*)::int AS n FROM outbox_message
             WHERE aggregate_type = $2 AND aggregate_id = $1 AND event_name = $3
             GROUP BY event_name`,
            assetId,
            route.aggregateType,
            route.recordedEvent,
          )
        : await prisma.client.$queryRawUnsafe<{ event_name: string; n: number }[]>(
            `SELECT event_name, count(*)::int AS n FROM outbox_message
             WHERE aggregate_type = $2
               AND aggregate_id IN (SELECT id FROM ${route.table} WHERE asset_id = $1)
             GROUP BY event_name`,
            assetId,
            route.aggregateType,
          );
    return Object.fromEntries(found.map((row) => [row.event_name, row.n]));
  };

  const timeline = async (assetId: string, eventName: string): Promise<number> => {
    const found = await prisma.client.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM asset_timeline_entry WHERE asset_id = $1 AND event_name = $2`,
      assetId,
      eventName,
    );
    return found[0]?.n ?? 0;
  };

  const key = () => `itest-${ulid()}`;

  const transferAway = (assetId: string) =>
    asActor(
      { organizationId: org.a, userId: 'USR-ITEST-ADMIN', roles: ['ORGANIZATION_ADMIN'] },
      () => transferring.transfer(assetId, { toOrganizationId: org.b, reason: 'واگذاری آزمون' }),
    );

  /** Every row either tenant has in the tables a recording or its replay could write. */
  const footprint = (route: Route) =>
    prisma.client.$queryRawUnsafe<{ tbl: string; n: number }[]>(
      `SELECT 'records' AS tbl, count(*)::int AS n FROM ${route.table} WHERE organization_id = ANY($1::text[])
       UNION ALL SELECT 'outbox', count(*)::int FROM outbox_message WHERE organization_id = ANY($1::text[])
       UNION ALL SELECT 'timeline', count(*)::int FROM asset_timeline_entry WHERE organization_id = ANY($1::text[])
       UNION ALL SELECT 'keys', count(*)::int FROM idempotency_key WHERE organization_id = ANY($1::text[])
       UNION ALL SELECT 'completed', count(*)::int FROM idempotency_key
         WHERE organization_id = ANY($1::text[]) AND state = 'COMPLETED'
       ORDER BY 1`,
      [org.a, org.b],
    );

  /** A 404 as the client sees it, without what differs per request. */
  const shape = (body: Record<string, unknown>) => ({
    code: body.code,
    message: body.message,
    details: body.details,
    fields: Object.keys(body).sort(),
  });

  it('refreshes only the proof on retry and refuses a one-rial change under the same key', async () => {
    const route = ROUTES.find((entry) => entry.aggregateType === 'InsurancePolicy')!;
    const assetId = await machine();
    const path = route.path(assetId);
    const k = key();
    const body = POLICY({ premiumMinor: '9007199254740993' });
    const original = { credential: 'synthetic-original' };
    const renewed = { credential: 'synthetic-renewed' };
    const first = await post(path, body, k, original).expect(201);
    const retry = await post(path, body, k, renewed).expect(201);
    const { receiptProof, ...view } = scopedPolicyReceiptSchema(
      org.a,
      assetId,
      k,
      original.credential,
    ).parse(first.body);
    const schema = scopedPolicyReceiptSchema(org.a, assetId, k, renewed.credential);
    expect(schema.safeParse(first.body).success).toBe(false);
    const replay = schema.parse(retry.body);
    expect(replay.receiptProof).not.toBe(receiptProof);
    expect(replay).toMatchObject(view);
    const changed = await post(
      path,
      { ...body, premiumMinor: '9007199254740992' },
      k,
      renewed,
    ).expect(409);
    expect(changed.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectNotDisclosed(changed.text, ['900719925474099', 'synthetic', 'receiptProof']);
    expect(await rows(route, assetId)).toEqual([view.id]);
    expect(await events(route, assetId)).toEqual({ [route.recordedEvent]: 1 });
    expect(await timeline(assetId, route.recordedEvent)).toBe(1);
  });

  it('refuses to sign altered remaining days without replaying the policy write', async () => {
    const route = ROUTES.find((entry) => entry.aggregateType === 'InsurancePolicy')!;
    const assetId = await machine();
    const path = route.path(assetId);
    const k = key();
    const body = POLICY();
    const first = await post(path, body, k).expect(201);
    const before = await footprint(route);
    const updated = await prisma.client.$executeRaw`
      UPDATE idempotency_key SET response_body = jsonb_set(response_body, '{daysUntilExpiry}', '9999999'::jsonb)
      WHERE organization_id = ${org.a} AND endpoint = ${RECORD_POLICY_ENDPOINT}
        AND key = ${k} AND state = 'COMPLETED'`;
    expect(updated).toBe(1);
    const refused = await post(path, body, k, { credential: 'synthetic-renewed' }).expect(503);
    expectNotDisclosed(refused.text, ['9999999', 'synthetic', 'receiptProof', 'recordedAt']);
    expect(await footprint(route)).toEqual(before);
    expect(await rows(route, assetId)).toEqual([first.body.id]);
  });

  describe.each(ROUTES)('$name', (route) => {
    describe('a retry', () => {
      it('replays the original 201 — the same record — and records and publishes nothing more', async () => {
        const assetId = await machine();
        const body = route.body();
        const k = key();

        const first = await post(route.path(assetId), body, k);
        const second = await post(route.path(assetId), body, k);
        const third = await post(route.path(assetId), body, k);

        expect(first.status).toBe(201);
        expect(second.status).toBe(201);
        expect(third.status).toBe(201);
        // The replay is the first response, byte for byte — the same id.
        expect(second.body).toEqual(first.body);
        expect(third.body).toEqual(first.body);

        expect(await rows(route, assetId)).toEqual([first.body.id]);
        expect(await events(route, assetId)).toEqual({ [route.recordedEvent]: 1 });
        expect(await timeline(assetId, route.recordedEvent)).toBe(1);
      });

      it('is refused with a different body, and records nothing more', async () => {
        const assetId = await machine();
        const body = route.body();
        const k = key();
        const first = await post(route.path(assetId), body, k);

        const changed = await post(route.path(assetId), { ...body, ...route.other }, k);

        expect(changed.status).toBe(409);
        expect(changed.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        // And says nothing of the stored response.
        expect(JSON.stringify(changed.body)).not.toContain(first.body.id);
        expect(await rows(route, assetId)).toEqual([first.body.id]);
        expect(await events(route, assetId)).toEqual({ [route.recordedEvent]: 1 });
      });

      it('is refused on another asset of the same organization: the asset is part of the request', async () => {
        const assetId = await machine();
        const otherAsset = await machine();
        const body = route.body();
        const k = key();
        const first = await post(route.path(assetId), body, k);

        const elsewhere = await post(route.path(otherAsset), body, k);

        expect(elsewhere.status).toBe(409);
        expect(elsewhere.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(await rows(route, otherAsset)).toEqual([]);
        expect(await rows(route, assetId)).toEqual([first.body.id]);
      });

      it('is refused from another user of the same organization, who learns nothing of the first', async () => {
        const assetId = await machine();
        const body = route.body();
        const k = key();
        const first = await post(route.path(assetId), body, k);

        const other = await post(route.path(assetId), body, k, { user: 'USR-ITEST-OTHER' });

        expect(other.status).toBe(409);
        expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(JSON.stringify(other.body)).not.toContain(first.body.id);
        expect(await rows(route, assetId)).toEqual([first.body.id]);
      });

      it('releases the key when the recording is refused, so a corrected retry with the same key runs', async () => {
        const assetId = await machine();
        const k = key();

        const refused = await post(route.path(assetId), route.body(route.refused), k);
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(refused.status).toBeLessThan(500);
        expect(await rows(route, assetId)).toEqual([]);

        const corrected = await post(route.path(assetId), route.body(route.corrected), k);
        expect(corrected.status).toBe(201);
        expect(await rows(route, assetId)).toEqual([corrected.body.id]);
      });
    });

    describe('a concurrent double submit', () => {
      it('records exactly one however many Promise.all submits race: one row, one event, one entry', async () => {
        const assetId = await machine();
        const body = route.body();
        const k = key();

        const answers = await Promise.all(
          Array.from({ length: 4 }, () => post(route.path(assetId), body, k)),
        );

        expect(answers.map((answer) => answer.status)).toEqual([201, 201, 201, 201]);
        expect(new Set(answers.map((answer) => answer.body.id)).size).toBe(1);
        expect(await rows(route, assetId)).toHaveLength(1);
        expect(await events(route, assetId)).toEqual({ [route.recordedEvent]: 1 });
        expect(await timeline(assetId, route.recordedEvent)).toBe(1);
      });
    });

    describe('the header', () => {
      it.each([
        ['absent', undefined],
        ['blank', '   '],
        ['too short', 'short'],
        ['too long', 'k'.repeat(256)],
      ])('is required: %s → 400 VALIDATION_FAILED and nothing is recorded', async (_name, k) => {
        const assetId = await machine();

        const refused = await post(route.path(assetId), route.body(), k);

        expect(refused.status).toBe(400);
        expect(refused.body.code).toBe('VALIDATION_FAILED');
        expect(refused.body.details?.[0]?.path).toBe('Idempotency-Key');
        expect(await rows(route, assetId)).toEqual([]);
      });
    });

    describe('tenant isolation', () => {
      it('answers another organization’s asset exactly as one that does not exist — for the write and for the read', async () => {
        const assetId = await machine(org.a);
        const missing = `AST_${ulid()}`;
        const k = key();

        const foreignWrite = await post(route.path(assetId), route.body(), k, { org: org.b });
        const missingWrite = await post(route.path(missing), route.body(), k, { org: org.b });
        const foreignRead = await get(route.readPath(assetId), { org: org.b });
        const missingRead = await get(route.readPath(missing), { org: org.b });

        for (const answer of [foreignWrite, missingWrite, foreignRead, missingRead]) {
          expect(answer.status).toBe(404);
          expect(answer.body.code).toBe('NOT_FOUND');
        }
        expect(foreignWrite.body.message).toBe(missingWrite.body.message);
        expect(foreignRead.body.message).toBe(missingRead.body.message);
        expect(await rows(route, assetId)).toEqual([]);
        expect(await events(route, assetId)).toEqual({});
      });

      it('answers the original caller’s replay 404 exactly as a missing asset once the asset is transferred: no stored body, nothing written', async () => {
        const assetId = await machine(org.a);
        const body = route.body();
        const k = key();
        const first = await post(route.path(assetId), body, k);
        expect(first.status).toBe(201);
        // While the asset is still the caller's, the replay is the stored 201.
        const inTenant = await post(route.path(assetId), body, k);
        expect(inTenant.status).toBe(201);
        expect(inTenant.body).toEqual(first.body);

        await transferAway(assetId);
        const before = await footprint(route);
        const eventsBefore = await events(route, assetId);

        const replay = await post(route.path(assetId), body, k);
        const missing = await post(route.path(`AST_${ulid()}`), route.body(), key());
        const freshRead = await get(route.readPath(assetId));

        expect(replay.status).toBe(404);
        expect(missing.status).toBe(404);
        expect(freshRead.status).toBe(404);
        expect(shape(replay.body)).toEqual(shape(missing.body));
        expect(shape(replay.body)).toEqual(shape(freshRead.body));
        expect(JSON.stringify(replay.body)).not.toContain(first.body.id);

        // Nothing written, nothing published: the record is still the one row.
        expect(await footprint(route)).toEqual(before);
        expect(await events(route, assetId)).toEqual(eventsBefore);
        expect(eventsBefore[route.recordedEvent]).toBe(1);
        expect(await rows(route, assetId)).toEqual([first.body.id]);
      });

      it('keeps keys per organization: tenant B cannot replay tenant A’s key, it records on its own asset', async () => {
        const assetA = await machine(org.a);
        const assetB = await machine(org.b);
        // Each tenant sends its own record: the policy number is unique per
        // insurer platform-wide, so the same
        // body would be refused for a reason that has nothing to do with keys.
        const k = key();

        const a = await post(route.path(assetA), route.body(), k);
        const b = await post(route.path(assetB), route.body(), k, { org: org.b });

        expect(a.status).toBe(201);
        expect(b.status).toBe(201);
        expect(b.body.id).not.toBe(a.body.id);
        expect(await rows(route, assetA)).toEqual([a.body.id]);
        expect(await rows(route, assetB)).toEqual([b.body.id]);
      });

      it('lists only the organization’s own records', async () => {
        const assetA = await machine(org.a);
        const recorded = await post(route.path(assetA), route.body(), key());

        const own = await get(route.readPath(assetA));
        const foreign = await get(route.readPath(assetA), { org: org.b });

        expect(own.status).toBe(200);
        expect(route.listed(own.body)).toEqual([recorded.body.id]);
        expect(foreign.status).toBe(404);
      });
    });

    it('checks the role before any replay: a caller who may not record gets 403, never the stored record', async () => {
      const assetId = await machine();
      const body = route.body();
      const k = key();
      const first = await post(route.path(assetId), body, k);

      const operator = await post(route.path(assetId), body, k, { roles: 'OPERATOR' });

      expect(operator.status).toBe(403);
      expect(JSON.stringify(operator.body)).not.toContain(first.body.id);
      expect(await rows(route, assetId)).toEqual([first.body.id]);
    });
  });

  it('rejects a changed policy countdown or legacy receipt without duplicating effects', async () => {
    const route = ROUTES[0]!;
    const assetId = await machine();
    const body = route.body({ validTo: new Date(Date.now() + 30 * day).toISOString() });
    const k = key();
    const submit = () => post(route.path(assetId), body, k);
    const first = await submit().expect(201);
    const { receiptProof, ...snapshot } = first.body;
    expect(receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const before = await footprint(route);
    const stored = await asActor(manager, () =>
      prisma.client.idempotencyKey.findFirstOrThrow({
        where: {
          organizationId: org.a,
          endpoint: RECORD_POLICY_ENDPOINT,
          key: k,
          state: 'COMPLETED',
        },
        select: { responseBody: true },
      }),
    );
    expect(stored.responseBody).toEqual({ ...snapshot, recordedAt: expect.any(String) });
    const recorded = stored.responseBody as Record<string, string | number | null>;
    for (const data of [
      { responseBody: { ...recorded, daysUntilExpiry: 999999 } },
      { responseBody: snapshot },
      { responseBody: recorded, claimToken: 'legacy-claim-token' },
    ]) {
      const changed = await asActor(manager, () =>
        prisma.client.idempotencyKey.updateMany({
          where: {
            organizationId: org.a,
            endpoint: RECORD_POLICY_ENDPOINT,
            key: k,
            state: 'COMPLETED',
          },
          data,
        }),
      );
      expect(changed.count).toBe(1);
      const rejected = await submit().expect(503);
      expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expectNotDisclosed(rejected.text, [first.body.id, first.body.premiumMinor]);
    }
    expect(await footprint(route)).toEqual(before);
  });

  it('rejects a substituted inspection ID or countdown without recording or publishing again', async () => {
    const route = ROUTES[1]!;
    const assetId = await machine();
    const body = route.body();
    const first = key();
    const second = key();
    const submit = (k: string) => post(route.path(assetId), body, k);
    const a = await submit(first).expect(201);
    const b = await submit(second).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
    const before = await footprint(route);
    for (const responseBody of [
      { ...a.body, id: b.body.id },
      { ...a.body, daysUntilExpiry: 999999 },
    ]) {
      const changed = await asActor(manager, () =>
        prisma.client.idempotencyKey.updateMany({
          where: {
            organizationId: org.a,
            endpoint: RECORD_INSPECTION_ENDPOINT,
            key: first,
            state: 'COMPLETED',
          },
          data: { responseBody },
        }),
      );
      expect(changed.count).toBe(1);
      const rejected = await submit(first).expect(503);
      expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(rejected.text).not.toContain(a.body.id);
      expect(rejected.text).not.toContain(b.body.id);
    }
    await submit(second).expect(201, b.body);
    expect(await footprint(route)).toEqual(before);
  });

  it('a failed inspection announces its failure once, however often the form is replayed', async () => {
    const route = ROUTES[1]!;
    const assetId = await machine();
    const body = route.body({ result: 'FAILED', notes: 'ترمز دستی عیب دارد' });
    const k = key();

    await post(route.path(assetId), body, k);
    await post(route.path(assetId), body, k);

    expect(await events(route, assetId)).toEqual({
      INSPECTION_RECORDED: 1,
      INSPECTION_FAILED: 1,
    });
  });

  it('records the same policy number twice under two keys as one row: the unique index still stands', async () => {
    const route = ROUTES[0]!;
    const assetId = await machine();
    const body = route.body();

    const first = await post(route.path(assetId), body, key());
    const second = await post(route.path(assetId), body, key());

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('ALREADY_EXISTS');
    expect(await rows(route, assetId)).toEqual([first.body.id]);
  });
});

/**
 * A reference may only name a document this organization owns (EXP-002 slice 7,
 * Codex r1 on #225). document-service is asked, with a token scoped to the
 * machine's organization, before anything is written; what it cannot place is a
 * `404` that says nothing about which case it was, and an outage is neither a
 * `404` nor a pass.
 */
describe('attaching a document: whose it is is asked of document-service first', () => {
  let prisma: PrismaService;
  let assets: AssetService;
  let http: INestApplication;
  const org = tenants();
  const manager = { organizationId: org.a, userId: 'USR-ITEST-DOCS' };
  const key = () => `itest-doc-${ulid()}`;

  beforeAll(async () => {
    prisma = newPrisma();
    const repository = new AssetRepository(prisma);
    assets = new AssetService(repository, undefined, undefined, documents);
    for (const organizationId of [org.a, org.b]) {
      await repository.upsertOrganizationRef({
        id: organizationId,
        name: 'سازمان آزمون',
        type: 'DEHYARI',
        status: 'ACTIVE',
        sourceEvent: 'itest',
      });
    }
    const store = new IdempotencyStore(prisma, {
      ASSET_IDEMPOTENCY_TTL_HOURS: 24,
      ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
    });
    const withCaller = (
      req: { headers: Record<string, string | undefined> },
      _res: unknown,
      next: () => void,
    ) => {
      runWithContext(
        {
          correlationId: `itest-${ulid()}`,
          requestId: `itest-${ulid()}`,
          organizationId: req.headers['x-test-org'] ?? org.a,
          userId: manager.userId,
          roles: ['FLEET_MANAGER'],
          organizationIds: [],
          authType: 'USER',
          startedAt: Date.now(),
        },
        () => next(),
      );
    };
    @Module({
      controllers: [AssetController],
      providers: [
        { provide: AssetService, useValue: assets },
        { provide: InsuranceService, useValue: {} },
        { provide: ClaimService, useValue: {} },
        { provide: IdempotencyStore, useValue: store },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
    class HttpModule implements NestModule {
      configure(consumer: MiddlewareConsumer): void {
        consumer.apply(withCaller).forRoutes('*');
      }
    }
    const moduleRef = await Test.createTestingModule({ imports: [HttpModule] }).compile();
    http = moduleRef.createNestApplication();
    http.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    http.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
      } as never),
    );
    await http.init();
  });

  afterEach(() => {
    documents.unavailable(false);
  });

  afterAll(async () => {
    await http?.close();
    for (const table of [
      'outbox_message',
      'idempotency_key',
      'asset_timeline_entry',
      'asset_document_ref',
      'asset',
    ]) {
      await prisma.client.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE organization_id = ANY($1::text[])`,
        [org.a, org.b],
      );
    }
    await prisma.client.$executeRawUnsafe(
      `DELETE FROM organization_ref WHERE id = ANY($1::text[])`,
      [org.a, org.b],
    );
    await prisma.stop();
  });

  const machine = async (): Promise<string> =>
    (
      await asActor(manager, () =>
        assets.create({ name: `لودر ${ulid().slice(-6)}`, type: 'LOADER', specifications: {} }),
      )
    ).id;

  const attach = (assetId: string, documentId: string, k: string) =>
    request(http.getHttpServer())
      .post(`/v1/assets/${assetId}/documents`)
      .set('Idempotency-Key', k)
      .send({ documentId, kind: 'OWNERSHIP_TITLE', title: 'سند مالکیت' });

  const refs = async (assetId: string) =>
    (
      await prisma.client.$queryRawUnsafe<{ document_id: string }[]>(
        `SELECT document_id FROM asset_document_ref WHERE asset_id = $1 AND organization_id = $2`,
        assetId,
        org.a,
      )
    ).map((row) => row.document_id);

  const attachedEvents = async (assetId: string): Promise<number> =>
    (
      await prisma.client.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM outbox_message
         WHERE aggregate_id = $1 AND organization_id = $2 AND event_name = 'ASSET_DOCUMENT_ATTACHED'`,
        assetId,
        org.a,
      )
    )[0]!.n;

  it('attaches a document of its own organization: 201, one reference, one event', async () => {
    const assetId = await machine();
    const documentId = `DOC_${ulid()}`;
    documents.ownedBy(documentId, org.a);

    const response = await attach(assetId, documentId, key());

    expect(response.status).toBe(201);
    expect(await refs(assetId)).toEqual([documentId]);
    expect(await attachedEvents(assetId)).toBe(1);
    // Asked of document-service as this machine's organization — never another.
    expect(documents.asked.at(-1)).toEqual({ documentId, organizationId: org.a });
  });

  it('answers another organization’s document exactly as a document that does not exist, and writes nothing', async () => {
    const assetId = await machine();
    const foreign = `DOC_${ulid()}`;
    const absent = `DOC_${ulid()}`;
    documents.ownedBy(foreign, org.b);
    documents.missing(absent);

    const ofAnother = await attach(assetId, foreign, key());
    const ofNothing = await attach(assetId, absent, key());

    expect(ofAnother.status).toBe(404);
    expect(ofAnother.body.code).toBe('NOT_FOUND');
    // The shape is the same; only the correlation id and the id the caller sent differ.
    const shape = (body: Record<string, unknown>, id: string) =>
      JSON.stringify({ ...body, correlationId: undefined, timestamp: undefined })
        .split(id)
        .join('<id>');
    expect(shape(ofAnother.body, foreign)).toEqual(shape(ofNothing.body, absent));
    expect(await refs(assetId)).toEqual([]);
    expect(await attachedEvents(assetId)).toBe(0);
  });

  it('releases the key when the document is refused, so the same key with a document of its own runs', async () => {
    const assetId = await machine();
    const foreign = `DOC_${ulid()}`;
    const own = `DOC_${ulid()}`;
    documents.ownedBy(foreign, org.b);
    documents.ownedBy(own, org.a);
    const k = key();

    expect((await attach(assetId, foreign, k)).status).toBe(404);
    const corrected = await attach(assetId, own, k);

    expect(corrected.status).toBe(201);
    expect(await refs(assetId)).toEqual([own]);
  });

  it.each([
    ['deleted', { status: 'DELETED' as const }],
    ['registered for another asset', { ownerResourceType: 'Asset', ownerResourceId: 'AST_OTHER' }],
  ])('refuses a document that is %s with the same 404', async (_what, over) => {
    const assetId = await machine();
    const documentId = `DOC_${ulid()}`;
    documents.ownedBy(documentId, org.a, over);

    const response = await attach(assetId, documentId, key());

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
    expect(await refs(assetId)).toEqual([]);
  });

  it('accepts a document registered for this very asset, and one with no owner reference', async () => {
    const assetId = await machine();
    const forThis = `DOC_${ulid()}`;
    const unowned = `DOC_${ulid()}`;
    documents.ownedBy(forThis, org.a, { ownerResourceType: 'Asset', ownerResourceId: assetId });
    documents.ownedBy(unowned, org.a);

    expect((await attach(assetId, forThis, key())).status).toBe(201);
    expect((await attach(assetId, unowned, key())).status).toBe(201);
  });

  it('fails closed when document-service cannot be asked: 503, nothing attached, the key released', async () => {
    const assetId = await machine();
    const documentId = `DOC_${ulid()}`;
    documents.ownedBy(documentId, org.a);
    const k = key();

    documents.unavailable();
    const down = await attach(assetId, documentId, k);

    expect(down.status).toBe(503);
    expect(await refs(assetId)).toEqual([]);
    expect(await attachedEvents(assetId)).toBe(0);

    // The outage over, the very same submission runs: it was released, not stored.
    documents.unavailable(false);
    const retried = await attach(assetId, documentId, k);
    expect(retried.status).toBe(201);
    expect(await refs(assetId)).toEqual([documentId]);
  });

  it('binds identical attachments to separate keys even if their response IDs are swapped', async () => {
    const assetId = await machine();
    const documentId = `DOC_${ulid()}`;
    documents.ownedBy(documentId, org.a);
    const first = key();
    const second = key();
    const a = await attach(assetId, documentId, first).expect(201);
    const b = await attach(assetId, documentId, second).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
    expect(b.body).toEqual({ ...a.body, id: b.body.id });
    await attach(assetId, documentId, first).expect(201, a.body);
    await attach(assetId, documentId, second).expect(201, b.body);

    for (const [k, responseBody] of [
      [first, b.body],
      [second, a.body],
    ] as const) {
      const changed = await asActor(manager, () =>
        prisma.client.idempotencyKey.updateMany({
          where: {
            organizationId: org.a,
            endpoint: ATTACH_DOCUMENT_ENDPOINT,
            key: k,
            state: 'COMPLETED',
          },
          data: { responseBody },
        }),
      );
      expect(changed.count).toBe(1);
    }
    for (const k of [first, second]) {
      const rejected = await attach(assetId, documentId, k).expect(503);
      expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(rejected.text).not.toContain(a.body.id);
      expect(rejected.text).not.toContain(b.body.id);
    }
    expect(await attachedEvents(assetId)).toBe(2);
    expect(await refs(assetId)).toEqual([documentId, documentId]);
  });

  it('requires current document access for replay and preserves the completed key across an outage', async () => {
    const assetId = await machine();
    const documentId = `DOC_${ulid()}`;
    documents.ownedBy(documentId, org.a);
    const k = key();

    const first = await attach(assetId, documentId, k);
    expect(first.status).toBe(201);
    documents.unavailable();
    const down = await attach(assetId, documentId, k);
    expect(down.status).toBe(503);
    expect(down.text).not.toContain(first.body.id);
    documents.unavailable(false);
    const second = await attach(assetId, documentId, k);

    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await attachedEvents(assetId)).toBe(1);
    expect(await refs(assetId)).toEqual([documentId]);
  });
});
