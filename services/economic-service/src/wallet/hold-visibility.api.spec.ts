import { DatabaseSync } from 'node:sqlite';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import type { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import type { WalletRow } from '../shared/views';
import { ENV } from '../tokens';
import { WalletController } from './wallet.controller';
import { WalletRepository } from './wallet.repository';
import { WalletService } from './wallet.service';

const path = '/v1/wallets/WAL_A';
const profile = (modules: string[]): string => JSON.stringify({ provinceId: 'sample', modules });
const wallet: WalletRow = {
  id: 'WAL_A',
  organizationId: 'payer',
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: 9007199254741993n,
  pendingBalanceMinor: 9007199254741493n,
  availableBalanceMinor: 500n,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
};

describe('wallet hold HTTP visibility', () => {
  let app: INestApplication;
  let db: DatabaseSync;
  let roles: string[];
  const env: { RASTA_PROVINCE_PROFILE?: string } = {};

  // Execute the repository predicate and LIMIT on synthetic rows. Only PostgreSQL
  // enum casts and the driver's timestamp conversion need adapting for SQLite.
  const read = jest.fn(async (query: Prisma.Sql) => {
    const statement = db.prepare(
      query.sql.replace(/::"(?:HoldStatus|TransactionType|BusinessLine)"/g, ''),
    );
    statement.setReadBigInts(true);
    return statement.all(...(query.values as (string | number)[])).map((row) => ({
      ...row,
      placedAt: new Date(String(row.placedAt)),
      resolvedAt: row.resolvedAt ? new Date(String(row.resolvedAt)) : null,
    }));
  });
  const client = {
    wallet: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === wallet.id ? wallet : { ...wallet, id: where.id, organizationId: 'foreign' },
    },
    $queryRaw: read,
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletController],
      providers: [
        WalletService,
        WalletRepository,
        RolesGuard,
        { provide: PrismaService, useValue: { client } },
        { provide: ENV, useValue: env },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: Request, _res: Response, next: NextFunction) =>
      runWithContext(
        {
          correlationId: 'COR_1',
          requestId: 'REQ_1',
          startedAt: Date.now(),
          authType: 'USER',
          userId: 'USR_READER',
          organizationId: wallet.organizationId,
          organizationIds: [wallet.organizationId],
          roles,
        },
        next,
      ),
    );
    app.useGlobalGuards(app.get(RolesGuard));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    roles = ['ORGANIZATION_ADMIN'];
    env.RASTA_PROVINCE_PROFILE = profile(['rewards']);
    read.mockClear();
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE "transaction" (id TEXT, organization_id TEXT, transaction_type TEXT, business_line TEXT);
      INSERT INTO "transaction" VALUES
        ('TX_ORDER', 'payer', 'MARKETPLACE_ORDER', 'PARTS'),
        ('TX_GROUP', 'payer', 'PROCUREMENT_ORDER', 'PROCUREMENT'),
        ('TX_LEGACY','payer','LOGISTICS', NULL),
        ('TX_FOREIGN', 'foreign', 'MARKETPLACE_ORDER', 'INSURANCE');
      CREATE TABLE wallet_hold (
        id TEXT, organization_id TEXT DEFAULT 'payer', wallet_id TEXT DEFAULT 'WAL_A',
        reference TEXT, reference_type TEXT DEFAULT 'TRANSACTION', status TEXT DEFAULT 'ACTIVE',
        amount_minor INTEGER DEFAULT 100, currency TEXT DEFAULT 'IRR',
        placed_at TEXT DEFAULT '2026-01-01', placed_by TEXT DEFAULT 'USR_1',
        resolved_at TEXT, resolution_note TEXT
      );
      INSERT INTO wallet_hold(id, reference, amount_minor) VALUES
        ('HLD_SHARED', 'TX_GROUP', 9007199254740993), ('HLD_LEGACY','TX_LEGACY', 5);
      INSERT INTO wallet_hold(id, reference, reference_type, organization_id, wallet_id) VALUES
        ('HLD_REFUND', 'PAY_1', 'PAYMENT_REFUND', 'payer', 'WAL_A'),
        ('HLD_OTHER', 'PAY_2', 'PAYMENT_REFUND', 'payer', 'WAL_B'),
        ('HLD_FOREIGN', 'PAY_3', 'PAYMENT_REFUND', 'foreign', 'WAL_A');
      INSERT INTO wallet_hold(id, reference, status, placed_by, resolved_at, resolution_note) VALUES
        ('HLD_ORDER', 'TX_ORDER', 'ACTIVE', 'USR_PRIVATE', NULL, NULL),
        ('HLD_DONE', 'TX_ORDER', 'RELEASED', 'USR_PRIVATE', '2026-01-02', 'private note'),
        ('HLD_RETURN', 'TX_ORDER', 'REFUNDED', 'USR_PRIVATE', '2026-01-02', 'private refund');
    `);
  });

  afterEach(() => db.close());

  it.each([profile(['rewards']), profile(['parts', 'parts']), undefined])(
    'omits order details and unverified transaction references under %s',
    async (selection) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      db.exec(`
        INSERT INTO wallet_hold(id, reference) VALUES
          ('HLD_MISSING', 'TX_UNKNOWN'), ('HLD_MISMATCH', 'TX_FOREIGN');
      `);
      const result = await request(app.getHttpServer()).get(`${path}/holds`).expect(200);
      expect(result.body.items).toEqual([
        expect.objectContaining({ id: 'HLD_REFUND', reference: 'PAY_1' }),
      ]);
      expect(result.text).not.toMatch(/TX_ORDER|USR_PRIVATE|private note|private refund/);
    },
  );

  it.each(['parts', 'rewards'])(
    'hides grouped holds with %s and procurement alone',
    async (name) => {
      env.RASTA_PROVINCE_PROFILE = profile([name, 'procurement']);
      const result = await request(app.getHttpServer())
        .get(path + '/holds?status=ACTIVE')
        .expect(200);
      expect(result.text).not.toMatch(/HLD_SHARED|TX_GROUP|9007199254740993/);
      expect(result.body.items).toHaveLength(name === 'parts' ? 2 : 1);
      expect(result.text).toContain('HLD_REFUND');
    },
  );

  it('filters disabled lines before the limit while preserving null lines and refunds', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts']);
    db.exec(`
      INSERT INTO "transaction" VALUES
        ('TX_NULL', 'payer', 'MARKETPLACE_ORDER', NULL),
        ('TX_INSURED', 'payer', 'MARKETPLACE_ORDER', 'INSURANCE');
      INSERT INTO wallet_hold(id, reference) VALUES ('HLD_NULL', 'TX_NULL');
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100)
      INSERT INTO wallet_hold(id, reference, placed_at)
        SELECT 'HLD_INSURED_' || n, 'TX_INSURED', '2026-01-02' FROM seq;
    `);
    const result = await request(app.getHttpServer())
      .get(path + '/holds?status=ACTIVE')
      .expect(200);
    expect(result.body.items).toMatchObject([
      { reference: 'PAY_1' },
      { reference: 'TX_ORDER' },
      { reference: 'TX_NULL' },
    ]);
  });

  it('keeps only unclassified top-ups and refunds when no lines are selected', async () => {
    db.exec(`
      INSERT INTO "transaction" VALUES
        ('TX_CORE', 'payer', 'WALLET_TOP_UP', NULL),
        ('TX_PRIVATE', 'payer', 'WALLET_TOP_UP', 'INSURANCE');
      INSERT INTO wallet_hold(id, reference) VALUES
        ('HLD_CORE', 'TX_CORE'), ('HLD_PRIVATE', 'TX_PRIVATE');
    `);
    const result = await request(app.getHttpServer())
      .get(path + '/holds')
      .expect(200);
    expect(result.body.items).toMatchObject([{ reference: 'PAY_1' }, { reference: 'TX_CORE' }]);
  });

  it('allows the selected insurance line only for orders in the wallet tenant', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts', 'insurance']);
    db.exec(`
      UPDATE "transaction" SET business_line = 'INSURANCE' WHERE id = 'TX_ORDER';
      INSERT INTO wallet_hold(id, reference) VALUES ('HLD_MISMATCH', 'TX_FOREIGN');
    `);
    const result = await request(app.getHttpServer())
      .get(path + '/holds?status=ACTIVE')
      .expect(200);
    expect(result.body.items).toMatchObject([{ reference: 'PAY_1' }, { reference: 'TX_ORDER' }]);
  });

  it('filters before the limit and keeps the full wallet balances', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    db.exec(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100)
      INSERT INTO wallet_hold(id, reference, placed_at, amount_minor)
        SELECT 'HLD_RECENT_' || n, 'TX_ORDER', '2026-01-02', 3 FROM seq;
    `);
    const result = await request(app.getHttpServer())
      .get(`${path}/holds?status=ACTIVE`)
      .expect(200);
    expect(result.body.items).toHaveLength(2);
    expect(result.body.items).toContainEqual(
      expect.objectContaining({
        id: 'HLD_SHARED',
        reference: 'TX_GROUP',
        amountMinor: '9007199254740993',
      }),
    );
    const balance = await request(app.getHttpServer()).get(path).expect(200);
    expect(balance.body).toMatchObject({
      ledgerBalanceMinor: '9007199254741993',
      pendingBalanceMinor: '9007199254741493',
      availableBalanceMinor: '500',
    });
  });

  it.each(['RELEASED', 'REFUNDED'])(
    'does not disclose %s orders through status',
    async (status) => {
      await request(app.getHttpServer())
        .get(`${path}/holds`)
        .query({ status })
        .expect(200, { items: [] });
    },
  );

  it('preserves order details and status selection when Parts is enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts']);
    const active = await request(app.getHttpServer())
      .get(path + '/holds?status=ACTIVE')
      .expect(200);
    expect(active.text).not.toMatch(/TX_GROUP|TX_LEGACY/);
    expect(active.text).toContain('TX_ORDER');
    const result = await request(app.getHttpServer())
      .get(`${path}/holds?status=RELEASED`)
      .expect(200);
    expect(result.body.items).toEqual([
      expect.objectContaining({
        id: 'HLD_DONE',
        reference: 'TX_ORDER',
        placedBy: 'USR_PRIVATE',
        resolvedAt: '2026-01-02T00:00:00.000Z',
        resolutionNote: 'private note',
      }),
    ]);
  });

  it.each(['rewards', 'parts'])(
    'denies a foreign wallet before reading holds under %s',
    async (name) => {
      env.RASTA_PROVINCE_PROFILE = profile([name]);
      await request(app.getHttpServer()).get('/v1/wallets/WAL_FOREIGN/holds').expect(404);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('rejects invalid filters and unauthorized roles before reading holds', async () => {
    await request(app.getHttpServer()).get(`${path}/holds?status=UNKNOWN`).expect(400);
    roles = [];
    await request(app.getHttpServer()).get(`${path}/holds`).expect(403);
    roles = ['ORGANIZATION_ADMIN', 'AUDITOR'];
    await request(app.getHttpServer()).get(`${path}/holds`).expect(403);
    expect(read).not.toHaveBeenCalled();
  });
});
