import { DatabaseSync } from 'node:sqlite';
import { parseProvinceProfile } from '@rasta/config';
import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { ResolutionWorker } from '../resolution/resolution.worker';
import { rulesForProfile } from '../rules/rules';
import { NotificationRepository } from './notification.repository';

describe('provincial notification claims', () => {
  it.each([
    { modules: ['parts'], keys: ['inspection.expiring'] },
    { modules: ['parts', 'insurance'], keys: ['insurance.expiring', 'inspection.expiring'] },
    { modules: [], keys: [] },
  ])('limits both candidate sets before leasing rows for $modules', async ({ modules, keys }) => {
    const query = jest.fn().mockResolvedValue([]);
    const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
    const rules = modules.length
      ? rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules }))
      : new Map();
    const repository = new NotificationRepository(prisma, rules);
    await repository.claimPending('resolution', 1, 60);
    await repository.claimSendable('email', 1, 60);

    expect(query).toHaveBeenCalledTimes(2);
    const candidates = query.mock.calls.map(([sql, boundKeys]) => {
      expect(boundKeys).toEqual(keys);
      const [beforeLimit] = (sql as TemplateStringsArray).join('?').split('LIMIT');
      expect(beforeLimit).toContain('"rule_key" = ANY(?::text[])');
      return beforeLimit;
    });
    expect(candidates[0]).toContain('"status" = \'PENDING\'');
    expect(candidates[1]).toContain("\"status\" IN ('QUEUED', 'SENDING')");
    expect(candidates[1]).toContain('"i"."id" = "notification_delivery"."intent_id"');
    expect(candidates[1]).toContain(
      '"i"."organization_id" = "notification_delivery"."organization_id"',
    );
  });

  it('resolves only the still-owned pending intent after takeover and completion in a batch', async () => {
    const claimed = [
      { id: 'a', organizationId: 'org-a', claimToken: 'first' },
      { id: 'b', organizationId: 'org-b', claimToken: 'second' },
      { id: 'c', organizationId: 'org-a', claimToken: 'third' },
      { id: 'd', organizationId: 'org-b', claimToken: 'fourth' },
      { id: 'e', organizationId: 'org-b', claimToken: 'fifth' },
    ];
    // State at reload. Reuse another lease's token to catch independent IN filters.
    const current = [
      { id: 'a', organizationId: 'org-a', claimToken: 'third', status: 'PENDING' },
      { id: 'b', organizationId: 'org-a', claimToken: 'second', status: 'PENDING' },
      { id: 'c', organizationId: 'org-a', claimToken: 'third', status: 'DISPATCHED' },
      { id: 'd', organizationId: 'org-b', claimToken: 'fourth', status: 'PENDING' },
      { id: 'e', organizationId: 'org-b', claimToken: 'replacement', status: 'PENDING' },
      { id: 'other', organizationId: 'org-a', claimToken: 'first', status: 'PENDING' },
    ].map((row) => ({ ...row, correlationId: row.id, ruleKey: 'inspection.expiring' }));

    const query = (strings: TemplateStringsArray) => {
      const returning = strings.join('?').split('RETURNING')[1] ?? '';
      expect(returning).toContain('"i"."id"');
      expect(returning).toContain('"i"."organization_id" AS "organizationId"');
      return /"i"\."claim_token"\s+AS\s+"claimToken"/.test(returning)
        ? claimed
        : claimed.map(({ id, organizationId }) => ({ id, organizationId }));
    };
    type Filter = { status?: string; OR: Partial<(typeof claimed)[number]>[] };
    const findMany = ({ where }: { where: Filter }) =>
      current.filter(
        (row) =>
          (where.status === undefined || row.status === where.status) &&
          where.OR.some((lease) =>
            Object.entries(lease).every(([key, value]) => row[key as keyof typeof row] === value),
          ),
      );
    const prisma = {
      client: { $queryRaw: query, notificationIntent: { findMany } },
    } as unknown as PrismaService;
    const profile = parseProvinceProfile({ provinceId: 'example', modules: ['parts'] });
    const repository = new NotificationRepository(prisma, rulesForProfile(profile));
    const resolve = jest.fn().mockResolvedValue({ recipients: [], truncated: false });
    const suppress = jest.spyOn(repository, 'suppress').mockResolvedValue(true);
    const options = {
      owner: 'resolution',
      batchSize: claimed.length,
      leaseSeconds: 60,
      processingBudgetMs: 1_000,
      pollIntervalMs: 60_000,
      backoffMaxSeconds: 600,
      maxRecipients: 10,
      inAppTtlDays: 60,
    };
    const worker = new ResolutionWorker(repository, { resolve }, options, {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    });

    const batch = await repository.claimPending(
      options.owner,
      options.batchSize,
      options.leaseSeconds,
    );
    for (const intent of batch) await worker.processIntent(intent);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-b', correlationId: 'd' }),
    );
    expect(suppress).toHaveBeenCalledTimes(1);
    expect(suppress).toHaveBeenCalledWith(expect.objectContaining(claimed[3]!), expect.any(String));
  });

  it.each([
    {
      scenario: 'another worker took over the only delivery',
      claimed: [{ id: 'a', organizationId: 'org-a', claimToken: 'first' }],
      current: [['a', 'org-a', 'replacement', 'SENDING']],
      expected: [],
    },
    {
      scenario: 'only one lease in the batch is unchanged',
      claimed: [
        { id: 'a', organizationId: 'org-a', claimToken: 'first' },
        { id: 'b', organizationId: 'org-b', claimToken: 'second' },
        { id: 'c', organizationId: 'org-a', claimToken: 'third' },
        { id: 'd', organizationId: 'org-b', claimToken: 'fourth' },
      ],
      current: [
        ['a', 'org-a', 'third', 'SENDING'],
        ['b', 'org-a', 'second', 'SENDING'],
        ['c', 'org-a', 'third', 'QUEUED'],
        ['d', 'org-b', 'fourth', 'SENDING'],
        ['other', 'org-a', 'first', 'SENDING'],
      ],
      expected: [
        expect.objectContaining({ id: 'd', organizationId: 'org-b', claimToken: 'fourth' }),
      ],
    },
  ])(
    'reloads only its own SENDING leases when $scenario',
    async ({ claimed, current, expected }) => {
      const db = new DatabaseSync(':memory:');
      try {
        // Model the rows visible after UPDATE commits, before the worker reloads them.
        db.exec(`
          CREATE TABLE notification_delivery (
            id, organization_id, claim_token, status, intent_id, user_id, template_key,
            template_version, attempt_count, max_attempts, next_attempt_at, created_at
          );
          CREATE VIEW notification_intent AS
            SELECT intent_id AS id, organization_id, 'INFO' AS severity,
                   'inspection.expiring' AS rule_key, '{}' AS context_data, id AS correlation_id
              FROM notification_delivery;
          CREATE TABLE recipient_resolution (
            intent_id, organization_id, user_id, email_snapshot, locale_snapshot, timezone_snapshot
          );
        `);
        const insert = db.prepare(`
          INSERT INTO notification_delivery (id, organization_id, claim_token, status, intent_id)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const row of current) insert.run(...row, row[0]);

        // Stub PostgreSQL locking, then execute the real parameterized reload without PG casts.
        const query = jest
          .fn()
          .mockResolvedValueOnce(claimed)
          .mockImplementationOnce((strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = Prisma.sql(strings, ...values);
            return db.prepare(sql.sql.replaceAll('::text', '')).all(...(sql.values as string[]));
          });
        const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
        const profile = parseProvinceProfile({ provinceId: 'example', modules: ['parts'] });
        const repository = new NotificationRepository(prisma, rulesForProfile(profile));
        const deliveries = await repository.claimSendable('email', claimed.length, 60);
        expect(deliveries).toEqual(expected);
        const update = (query.mock.calls[0][0] as TemplateStringsArray).join('?');
        expect(update).toMatch(/RETURNING[\s\S]*"d"\."claim_token"\s+AS\s+"claimToken"/);
      } finally {
        db.close();
      }
    },
  );
});
