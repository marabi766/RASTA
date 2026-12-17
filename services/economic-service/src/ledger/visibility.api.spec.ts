import { DatabaseSync } from 'node:sqlite';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import {
  AllExceptionsFilter,
  createTenantGuardExtension,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { Prisma } from '../generated/prisma';
import { PrismaService, TENANT_SCOPED_MODELS } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { toEntryView, toJournalView, type EntryRow, type JournalRow } from '../shared/views';
import { LedgerController } from './ledger.controller';
import { LedgerRepository } from './ledger.repository';
import { LedgerService } from './ledger.service';

const path = '/v1/ledger';
const statement = path + '/accounts/wallet/entries';
const profile = (modules: string[]): string => JSON.stringify({ provinceId: 'sample', modules });
const amountMinor = 9007199254740993n;
const leg = { accountId: 'wallet', organizationId: 'payer', currency: 'IRR', amountMinor };
const hold: JournalRow = {
  id: 'hold',
  organizationId: 'payer',
  journalType: 'FUNDS_HELD',
  transactionId: 'TX_PRIVATE',
  description: 'Hold for TRANSACTION TX_PRIVATE',
  postedAt: new Date('2026-01-01T00:00:00Z'),
  postedBy: 'actor',
  correlationId: 'correlation',
  reversesId: null,
  reversalReason: null,
  entries: [
    { ...leg, id: 'debit', direction: 'DEBIT' },
    { ...leg, id: 'credit', accountId: 'escrow', direction: 'CREDIT' },
  ],
};
const reversal: JournalRow = {
  ...hold,
  id: 'reverse',
  journalType: 'REVERSAL',
  reversesId: hold.id,
  description: 'Reversal of hold',
  reversalReason: 'private order note',
  entries: hold.entries.map((e) => ({
    ...e,
    direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
  })),
};
const procurement = {
  ...hold,
  id: 'group',
  transactionId: 'TX_GROUP',
  description: 'group purchase',
};
const settlement = {
  ...procurement,
  id: 'incoming',
  organizationId: 'seller',
  journalType: 'SETTLEMENT',
  transactionId: 'TX_OTHER',
  description: 'settlement',
};
const reward: JournalRow = {
  ...hold,
  id: 'grant',
  journalType: 'REWARD_GRANT',
  transactionId: null,
  description: 'Reward RWD_SAMPLE for SAMPLE_TRIGGER',
};
// A malformed grant must not inherit visibility from a valid transaction.
const linkedReward = { ...reward, id: 'linked-grant', transactionId: procurement.transactionId };
const rows = [
  hold,
  reward,
  procurement,
  reversal,
  settlement,
  linkedReward,
  { ...hold, id: 'missing', transactionId: 'TX_UNKNOWN' },
  { ...hold, id: 'wrong-owner', transactionId: 'TX_OTHER' },
  { ...hold, id: 'unlinked', transactionId: null },
  { ...hold, id: 'legacy', transactionId: 'TX_LEGACY', description: 'legacy shipping' },
  { ...reversal, id: 'inconsistent', transactionId: 'TX_GROUP' },
  { ...reward, id: 'reversing-grant', reversesId: reward.id },
];
function entry(journal: JournalRow): EntryRow {
  return {
    ...leg,
    id: 'entry-' + journal.id,
    journalId: journal.id,
    direction: 'DEBIT',
    postedAt: journal.postedAt,
    journal,
  };
}

describe('ledger HTTP visibility', () => {
  let app: INestApplication;
  let db: DatabaseSync;
  let roles: string[];
  let organizationId: string;
  const env: { RASTA_PROVINCE_PROFILE: string | undefined } = { RASTA_PROVINCE_PROFILE: undefined };
  // Execute the repository query with its bound parameters, omitting only PostgreSQL enum casts.
  const read = jest.fn(async (query: Prisma.Sql) =>
    db
      .prepare(query.sql.replace(/::"(?:TransactionType|BusinessLine)"/g, ''))
      .all(...(query.values as string[])),
  );
  const guard = createTenantGuardExtension({
    scalarFkFamily: 'economic',
    scopedModels: TENANT_SCOPED_MODELS,
    datamodel: Prisma.dmmf.datamodel,
  }).query.$allModels.$allOperations;
  function scopedLookup(model: string, records: { id: string; organizationId: string }[]) {
    return jest.fn((args: Record<string, unknown>) =>
      guard({
        model,
        operation: 'findUnique',
        args,
        query: async ({ where }) => {
          const key = where as { id: string; organizationId?: string };
          return (
            records.find(
              (r) =>
                r.id === key.id && (!key.organizationId || r.organizationId === key.organizationId),
            ) ?? null
          );
        },
      }),
    );
  }
  const client = {
    journal: { findUnique: scopedLookup('Journal', rows) },
    ledgerAccount: {
      findUnique: scopedLookup('LedgerAccount', [{ id: 'wallet', organizationId: 'payer' }]),
    },
    ledgerEntry: { findMany: jest.fn() },
    $queryRaw: read,
  };
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LedgerController],
      providers: [
        LedgerService,
        LedgerRepository,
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
          organizationId,
          organizationIds: [organizationId],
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
    organizationId = 'payer';
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    jest.clearAllMocks();
    client.ledgerEntry.findMany.mockResolvedValue(rows.map(entry));
    db = new DatabaseSync(':memory:');
    db.exec(`
     CREATE TABLE journal(id TEXT PRIMARY KEY,organization_id TEXT,transaction_id TEXT,journal_type TEXT,reverses_id TEXT);
     CREATE TABLE ledger_entry(journal_id TEXT,organization_id TEXT);
     CREATE TABLE "transaction"(id TEXT PRIMARY KEY,organization_id TEXT,transaction_type TEXT,business_line TEXT);
     INSERT INTO "transaction" VALUES ('TX_PRIVATE','payer','MARKETPLACE_ORDER','PARTS'),
      ('TX_GROUP','payer','PROCUREMENT_ORDER','PROCUREMENT'),
      ('TX_OTHER','seller','PROCUREMENT_ORDER','PROCUREMENT'),('TX_LEGACY','payer','LOGISTICS',NULL);
     INSERT INTO ledger_entry VALUES ('incoming','payer');
   `);
    const insert = db.prepare('INSERT INTO journal VALUES(?,?,?,?,?)');
    for (const j of rows)
      insert.run(j.id, j.organizationId, j.transactionId, j.journalType, j.reversesId);
  });
  afterEach(() => db.close());

  it('requires explicit disclosure in both projections', () => {
    for (const view of [toEntryView(entry(hold)), toJournalView(hold)]) {
      expect(JSON.stringify(view)).not.toContain('TX_PRIVATE');
    }
  });
  it.each([hold, reversal])('keeps both legs of $id without exposing order text', async (j) => {
    const response = await request(app.getHttpServer())
      .get(path + '/journals/' + j.id)
      .expect(200);
    expect(response.text).not.toContain('TX_PRIVATE');
    expect(response.text).not.toContain('private order note');
    expect(response.body).toMatchObject({
      transactionId: null,
      description: j.journalType,
      reversalReason: null,
      reversesId: j.reversesId,
      entries: j.entries.map((e) => ({ ...e, amountMinor: '9007199254740993' })),
    });
    expect(j.transactionId).toBe('TX_PRIVATE');
  });
  it('keeps a mixed page in order with exact amounts and one visibility query', async () => {
    const page = rows.slice(0, -1);
    const response = await request(app.getHttpServer())
      .get(statement + '?limit=' + page.length)
      .expect(200);
    expect(response.text).not.toContain('TX_PRIVATE');
    expect(response.body).toEqual({
      hasMore: true,
      nextCursor: 'entry-inconsistent',
      items: page.map((j) => {
        const visible = j === procurement || j === settlement;
        return {
          id: entry(j).id,
          journalId: j.id,
          accountId: 'wallet',
          currency: 'IRR',
          postedAt: j.postedAt.toISOString(),
          direction: 'DEBIT',
          amountMinor: '9007199254740993',
          journalType: j.journalType,
          transactionId: visible ? j.transactionId : null,
          description: visible ? j.description : j.journalType,
        };
      }),
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each(['parts', 'rewards'])(
    'redacts grouped links with %s and procurement alone',
    async (name) => {
      env.RASTA_PROVINCE_PROFILE = profile([name, 'procurement']);
      const journal = await request(app.getHttpServer())
        .get(path + '/journals/' + procurement.id)
        .expect(200);
      expect(journal.body).toMatchObject({
        transactionId: null,
        description: procurement.journalType,
        entries: procurement.entries.map((e) => ({ ...e, amountMinor: '9007199254740993' })),
      });
      const page = await request(app.getHttpServer()).get(statement).expect(200);
      expect(page.text).not.toMatch(/TX_GROUP|TX_OTHER|group purchase/);
      for (const j of [procurement, settlement]) {
        expect(page.body.items).toContainEqual(
          expect.objectContaining({
            journalId: j.id,
            transactionId: null,
            description: j.journalType,
            amountMinor: '9007199254740993',
          }),
        );
      }
    },
  );
  it('preserves selected procurement details', async () => {
    const response = await request(app.getHttpServer())
      .get(path + '/journals/' + procurement.id)
      .expect(200);
    expect(response.body).toMatchObject({
      transactionId: procurement.transactionId,
      description: procurement.description,
    });
  });
  it.each([
    { selection: undefined, enabled: false },
    { selection: profile(['parts']), enabled: false },
    { selection: '{"modules":["rewards"]', enabled: false },
    { selection: profile(['rewards', 'rewards']), enabled: false },
    { selection: profile(['rewards', 'rfq']), enabled: false },
    { selection: profile(['rewards']), enabled: true },
    { selection: profile(['parts', 'rewards']), enabled: true },
  ])(
    'gates reward text on journals and statements for $selection',
    async ({ selection, enabled }) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      const journal = await request(app.getHttpServer())
        .get(path + '/journals/' + reward.id)
        .expect(200);
      const page = await request(app.getHttpServer()).get(statement).expect(200);
      const description = enabled ? reward.description : reward.journalType;
      expect(journal.body).toMatchObject({
        description,
        transactionId: null,
        entries: reward.entries.map((e) => ({ ...e, amountMinor: '9007199254740993' })),
      });
      expect(page.body.items).toContainEqual(
        expect.objectContaining({
          journalId: reward.id,
          description,
          amountMinor: '9007199254740993',
        }),
      );
      for (const journalId of [linkedReward.id, 'reversing-grant']) {
        expect(page.body.items).toContainEqual(
          expect.objectContaining({
            journalId,
            description: reward.journalType,
            transactionId: null,
          }),
        );
      }
      if (!enabled) {
        for (const response of [journal, page]) {
          expect(response.text).not.toContain('RWD_SAMPLE');
          expect(response.text).not.toContain('SAMPLE_TRIGGER');
        }
      }
    },
  );
  it('does not grant access to orders or foreign rewards when only rewards are enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['rewards']);
    db.prepare('UPDATE journal SET organization_id = ? WHERE id = ?').run('seller', reward.id);
    const page = await request(app.getHttpServer()).get(statement).expect(200);
    expect(page.text).not.toMatch(
      /TX_PRIVATE|TX_GROUP|TX_OTHER|TX_LEGACY|legacy shipping|group purchase/,
    );
    expect(page.text).not.toContain('RWD_SAMPLE');
    expect(page.text).not.toContain('SAMPLE_TRIGGER');
  });
  it('does not disclose a cross-tenant header when only a third party owns a leg', async () => {
    db.exec("UPDATE ledger_entry SET organization_id = 'third-party'");
    client.ledgerEntry.findMany.mockResolvedValue([entry(settlement)]);
    const res = await request(app.getHttpServer()).get(statement).expect(200);
    expect(res.body.items).toMatchObject([{ transactionId: null, description: 'SETTLEMENT' }]);
  });
  it('skips visibility lookup on an empty page', async () => {
    client.ledgerEntry.findMany.mockResolvedValue([]);
    const res = await request(app.getHttpServer()).get(statement).expect(200);
    expect(res.body).toEqual({ items: [], hasMore: false, nextCursor: null });
    expect(read).not.toHaveBeenCalled();
  });
  it('fails closed for malformed profiles', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts', 'parts']);
    const res = await request(app.getHttpServer()).get(statement).expect(200);
    expect(res.text).not.toContain('TX_PRIVATE');
  });
  it.each([
    { modules: ['parts'], line: 'INSURANCE', owner: 'payer', visible: false },
    { modules: ['parts'], line: null, owner: 'payer', visible: true },
    { modules: ['parts', 'insurance'], line: 'INSURANCE', owner: 'payer', visible: true },
    { modules: ['parts', 'insurance'], line: 'INSURANCE', owner: 'foreign', visible: false },
    { modules: ['insurance'], line: 'INSURANCE', owner: 'payer', visible: false },
  ])(
    'checks $owner order line $line under $modules on a journal and its reversal',
    async ({ modules, line, owner, visible }) => {
      env.RASTA_PROVINCE_PROFILE = profile(modules);
      db.prepare(
        'UPDATE "transaction" SET business_line = ?, organization_id = ? WHERE id = ?',
      ).run(line, owner, hold.transactionId);
      const page = await request(app.getHttpServer()).get(statement).expect(200);
      for (const journal of [hold, reversal]) {
        const detail = await request(app.getHttpServer())
          .get(path + '/journals/' + journal.id)
          .expect(200);
        const metadata = {
          transactionId: visible ? journal.transactionId : null,
          description: visible ? journal.description : journal.journalType,
        };
        expect(detail.body).toMatchObject({
          ...metadata,
          reversalReason: visible ? journal.reversalReason : null,
          entries: journal.entries.map((e) => ({ ...e, amountMinor: amountMinor.toString() })),
        });
        expect(page.body.items).toContainEqual(
          expect.objectContaining({
            journalId: journal.id,
            ...metadata,
            amountMinor: amountMinor.toString(),
          }),
        );
      }
    },
  );
  it('preserves enabled order details and reversal reasons', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts']);
    const res = await request(app.getHttpServer())
      .get(path + '/journals/reverse')
      .expect(200);
    expect(res.body).toMatchObject({
      transactionId: hold.transactionId,
      reversalReason: reversal.reversalReason,
      description: reversal.description,
    });
    const page = await request(app.getHttpServer()).get(statement).expect(200);
    expect(page.text).not.toMatch(/TX_GROUP|TX_OTHER|TX_LEGACY|legacy shipping|group purchase/);
    expect(page.body.items[0]).toMatchObject({
      transactionId: hold.transactionId,
      description: hold.description,
    });
    expect(page.body.items).toContainEqual(
      expect.objectContaining({
        journalId: 'wrong-owner',
        transactionId: null,
        description: 'FUNDS_HELD',
      }),
    );
  });
  it('refuses foreign objects before the visibility query', async () => {
    organizationId = 'foreign';
    await request(app.getHttpServer())
      .get(path + '/journals/hold')
      .expect(404);
    await request(app.getHttpServer()).get(statement).expect(404);
    expect(client.ledgerEntry.findMany).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it.each([['SUPPLIER'], ['AUDITOR', 'SYSTEM_ADMIN']])(
    'denies %s before any read',
    async (...denied) => {
      roles = denied;
      await request(app.getHttpServer())
        .get(path + '/journals/hold')
        .expect(403);
      await request(app.getHttpServer()).get(statement).expect(403);
      expect(client.journal.findUnique).not.toHaveBeenCalled();
      expect(client.ledgerAccount.findUnique).not.toHaveBeenCalled();
    },
  );
});
