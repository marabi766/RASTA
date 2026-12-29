import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { parseProvinceProfile } from '@rasta/config';
import { runWithContext } from '@rasta/nest-common';
import type { Prisma } from '../generated/prisma';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ORDER_CANCELLED_RULE as cancelled,
  ORDER_CANCELLED_SUPPLIER_RULE as supplierCancelled,
  ORDER_FULFILLED_RULE as fulfilled,
  ORDER_FULFILLED_SUPPLIER_RULE as supplierFulfilled,
  ORDER_RECEIPT_CONFIRMED_RULE as confirmed,
  ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE as supplierConfirmed,
  PAYMENT_CAPTURE_UNRECONCILED_RULE as capture,
  PAYMENT_RECONCILIATION_ESCALATED_RULE as escalated,
  PAYMENT_RECONCILIATION_RESOLVED_RULE as resolved,
  PAYMENT_REFUND_UNRECONCILED_RULE as pending,
  PAYMENT_REFUND_FAILED_RULE as declined,
  PAYMENT_REFUNDED_RULE as refunded,
  rulesForProfile,
  type ActiveRules,
} from '../rules/rules';
import { InAppRepository, type ListPageInput } from './in-app.repository';

const actor = { organizationId: 'ORG_A', userId: 'USR_A' };
const now = new Date('2026-09-10T00:00:00Z');
const parts = rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }));

// Inspect the predicates Prisma receives, including the transactional readbacks.
function harness(rules: ActiveRules) {
  const findFirst = jest.fn().mockResolvedValue(null);
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const query = jest.fn().mockResolvedValue([]);
  const execute = jest.fn().mockResolvedValue(0);
  const client = {
    $queryRaw: query,
    $executeRaw: execute,
    inAppNotification: { findFirst, updateMany },
  };
  const prisma = {
    client,
    transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const repository = new InAppRepository(prisma, { enqueue } as unknown as EventPublisher, rules);
  const asActor = <T>(work: () => Promise<T>) =>
    runWithContext(
      {
        correlationId: 'COR',
        requestId: 'REQ',
        roles: [],
        organizationIds: [actor.organizationId],
        authType: 'USER',
        ...actor,
        startedAt: 0,
      },
      work,
    );
  const listPage = (input: ListPageInput) => asActor(() => repository.listPage(input));
  const unreadCount = (owner: typeof actor, cap: number) =>
    asActor(() => repository.unreadCount(owner, cap, now));
  return {
    repository,
    query,
    execute,
    asActor,
    listPage,
    unreadCount,
    findFirst,
    updateMany,
    enqueue,
  };
}

describe('in-app deployment scope', () => {
  const scope = {
    ...actor,
    expiresAt: { gt: now },
    ruleKey: {
      in: [
        'inspection.expiring',
        'settlement.completed',
        'settlement.completed-payee',
        'settlement.refused',
        'wallet.opened',
        'funds.held',
        'funds.released',
        'payment.authorized',
        'payment.completed',
        'payment.failed',
        'payment.refund-unreconciled',
        'payment.refunded',
        'payment.refund-failed',
        'payment.capture-unreconciled',
        'payment.reconciliation-resolved',
        'payment.reconciliation-escalated',
        'offer.published',
        'offer.updated',
        'order.created',
        'order.created-supplier',
        'order.funds-held',
        'order.funds-held-supplier',
        'order.confirmed',
        'order.confirmed-supplier',
        'order.fulfilled',
        'order.fulfilled-supplier',
        'order.receipt-confirmed',
        'order.receipt-confirmed-supplier',
        'order.cancelled',
        'order.cancelled-supplier',
        'order.completed',
        'order.completed-supplier',
        'review.submitted',
        'order.failed',
        'order.failed-supplier',
        'order.settlement-started',
        'order.settlement-started-supplier',
        'order.settlement-failed',
        'order.settlement-failed-supplier',
        'order.disputed',
        'order.disputed-supplier',
        'order.dispute-resolved',
        'order.dispute-resolved-supplier',
        'return.requested',
        'return.requested-supplier',
        'return.authorized',
        'return.authorized-supplier',
        'return.rejected',
        'return.rejected-supplier',
        'return.cancelled',
        'return.cancelled-supplier',
        'return.in-transit',
        'return.in-transit-supplier',
        'return.received',
        'return.received-supplier',
        'return.inspected',
        'return.inspected-supplier',
        'return.resolved',
        'return.resolved-supplier',
        'supplier.qualified',
        'supplier.rejected',
        'supplier.suspended',
        'supplier.reinstated',
      ],
    },
  };

  it('shows only owned notices including offer receipts behind newer hidden rows', async () => {
    const { unreadCount, query, listPage } = harness(parts);
    // Newest first, all unexpired and unread. Apply the requested scope before take.
    const rows = [
      { ...actor, ruleKey: 'insurance.expiring' },
      { ...actor, userId: 'USR_B', ruleKey: 'inspection.expiring' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'inspection.expiring' },
      { ...actor, ruleKey: 'maintenance.due' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'settlement.completed' },
      { ...actor, userId: 'USR_B', ruleKey: 'settlement.completed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'settlement.completed-payee' },
      { ...actor, userId: 'USR_B', ruleKey: 'settlement.completed-payee' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'settlement.refused' },
      { ...actor, userId: 'USR_B', ruleKey: 'settlement.refused' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'wallet.opened' },
      { ...actor, userId: 'USR_B', ruleKey: 'wallet.opened' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'funds.held' },
      { ...actor, userId: 'USR_B', ruleKey: 'funds.held' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'funds.released' },
      { ...actor, userId: 'USR_B', ruleKey: 'funds.released' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'payment.refund-unreconciled' },
      { ...actor, userId: 'USR_B', ruleKey: 'payment.refund-unreconciled' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'payment.refunded' },
      { ...actor, userId: 'USR_B', ruleKey: 'payment.refund-failed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'payment.capture-unreconciled' },
      { ...actor, userId: 'USR_B', ruleKey: 'payment.capture-unreconciled' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'offer.published' },
      { ...actor, userId: 'USR_B', ruleKey: 'offer.published' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.funds-held' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.funds-held' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.funds-held-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.funds-held-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.confirmed' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.confirmed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.confirmed-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.confirmed-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.fulfilled' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.completed' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.completed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.completed-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.completed-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'review.submitted' },
      { ...actor, userId: 'USR_B', ruleKey: 'review.submitted' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.fulfilled' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.settlement-started' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.settlement-started' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.settlement-started-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.settlement-started-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.settlement-failed' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.settlement-failed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.settlement-failed-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.settlement-failed-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.disputed' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.disputed' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.disputed-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.disputed-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.dispute-resolved' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.dispute-resolved' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'order.dispute-resolved-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'order.dispute-resolved-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'return.resolved-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'return.resolved-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'return.inspected-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'return.inspected-supplier' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'return.received-supplier' },
      { ...actor, userId: 'USR_B', ruleKey: 'return.received-supplier' },
      { ...actor, id: 'NTN_29', ruleKey: 'settlement.completed-payee' },
      { ...actor, id: 'NTN_28', ruleKey: 'order.confirmed-supplier' },
      { ...actor, id: 'NTN_27', ruleKey: 'return.received-supplier' },
      { ...actor, id: 'NTN_26', ruleKey: 'return.inspected-supplier' },
      { ...actor, id: 'NTN_25', ruleKey: 'return.resolved-supplier' },
      { ...actor, id: 'NTN_24', ruleKey: 'order.settlement-started-supplier' },
      { ...actor, id: 'NTN_23', ruleKey: 'order.settlement-failed-supplier' },
      { ...actor, id: 'NTN_22', ruleKey: 'order.funds-held-supplier' },
      { ...actor, id: 'NTN_21', ruleKey: 'order.completed-supplier' },
      { ...actor, id: 'NTN_20', ruleKey: 'order.dispute-resolved-supplier' },
      { ...actor, id: 'NTN_19', ruleKey: 'order.disputed-supplier' },
      { ...actor, id: 'NTN_18', ruleKey: 'review.submitted' },
      { ...actor, id: 'NTN_17', ruleKey: 'offer.published' },
      { ...actor, id: 'NTN_16', ruleKey: 'wallet.opened' },
      { ...actor, id: 'NTN_15', ruleKey: 'funds.held' },
      { ...actor, id: 'NTN_14', ruleKey: 'funds.released' },
      { ...actor, id: 'NTN_13', ruleKey: 'settlement.refused' },
      { ...actor, id: 'NTN_12', ruleKey: 'settlement.completed' },
      { ...actor, id: 'NTN_11', ruleKey: 'order.settlement-started' },
      { ...actor, id: 'NTN_10', ruleKey: 'order.funds-held' },
      { ...actor, id: 'NTN_9', ruleKey: 'order.dispute-resolved' },
      { ...actor, id: 'NTN_8', ruleKey: 'order.disputed' },
      { ...actor, id: 'NTN_7', ruleKey: 'order.settlement-failed' },
      { ...actor, id: 'NTN_6', ruleKey: 'order.fulfilled' },
      { ...actor, id: 'NTN_5', ruleKey: 'payment.capture-unreconciled' },
      { ...actor, id: 'NTN_4', ruleKey: 'payment.refunded' },
      { ...actor, id: 'NTN_3', ruleKey: 'payment.refund-failed' },
      { ...actor, id: 'NTN_2', ruleKey: 'payment.refund-unreconciled' },
      { ...actor, id: 'NTN_1', ruleKey: 'inspection.expiring' },
    ];
    query.mockImplementation(async ({ sql, values }: Prisma.Sql) => {
      const [org, user, expiry, ...rest] = values;
      const take = rest.pop();
      const keys = rest.slice(0, sql.match(/rule_key IN \(([^)]+)\)/)?.[1]?.split(',').length);
      expect(expiry).toBe(now.toISOString());
      return rows
        .filter((r) => r.organizationId === org && r.userId === user && keys.includes(r.ruleKey))
        .slice(0, Number(take));
    });
    const visibleCount = 29;
    expect(await listPage({ actor, now, limit: visibleCount })).toEqual({
      rows: rows.slice(-visibleCount),
      hasMore: false,
    });
    expect(
      (query.mock.lastCall![0] as Prisma.Sql).values.slice(3, 3 + scope.ruleKey.in.length),
    ).toEqual(scope.ruleKey.in);
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'inspection.expiring' })).toEqual({
      rows: rows.slice(-1),
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'settlement.completed' })).toEqual({
      rows: [{ ...actor, id: 'NTN_12', ruleKey: 'settlement.completed' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'settlement.completed-payee' })).toEqual(
      {
        rows: [{ ...actor, id: 'NTN_29', ruleKey: 'settlement.completed-payee' }],
        hasMore: false,
      },
    );
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'settlement.refused' })).toEqual({
      rows: [{ ...actor, id: 'NTN_13', ruleKey: 'settlement.refused' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'funds.released' })).toEqual({
      rows: [{ ...actor, id: 'NTN_14', ruleKey: 'funds.released' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'funds.held' })).toEqual({
      rows: [{ ...actor, id: 'NTN_15', ruleKey: 'funds.held' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'wallet.opened' })).toEqual({
      rows: [{ ...actor, id: 'NTN_16', ruleKey: 'wallet.opened' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'offer.published' })).toEqual({
      rows: [{ ...actor, id: 'NTN_17', ruleKey: 'offer.published' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'review.submitted' })).toEqual({
      rows: [{ ...actor, id: 'NTN_18', ruleKey: 'review.submitted' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'order.disputed-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_19', ruleKey: 'order.disputed-supplier' }],
      hasMore: false,
    });
    expect(
      await listPage({ actor, now, limit: 1, ruleKey: 'order.dispute-resolved-supplier' }),
    ).toEqual({
      rows: [{ ...actor, id: 'NTN_20', ruleKey: 'order.dispute-resolved-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'order.completed-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_21', ruleKey: 'order.completed-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'order.funds-held-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_22', ruleKey: 'order.funds-held-supplier' }],
      hasMore: false,
    });
    expect(
      await listPage({ actor, now, limit: 1, ruleKey: 'order.settlement-failed-supplier' }),
    ).toEqual({
      rows: [{ ...actor, id: 'NTN_23', ruleKey: 'order.settlement-failed-supplier' }],
      hasMore: false,
    });
    expect(
      await listPage({ actor, now, limit: 1, ruleKey: 'order.settlement-started-supplier' }),
    ).toEqual({
      rows: [{ ...actor, id: 'NTN_24', ruleKey: 'order.settlement-started-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'return.resolved-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_25', ruleKey: 'return.resolved-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'return.inspected-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_26', ruleKey: 'return.inspected-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'return.received-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_27', ruleKey: 'return.received-supplier' }],
      hasMore: false,
    });
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'order.confirmed-supplier' })).toEqual({
      rows: [{ ...actor, id: 'NTN_28', ruleKey: 'order.confirmed-supplier' }],
      hasMore: false,
    });
    expect(await unreadCount(actor, visibleCount + 1)).toBe(visibleCount);
  });

  it('cannot expand the deployment scope with a disabled rule', async () => {
    const { listPage, query } = harness(parts);
    await expect(
      listPage({ actor, now, limit: 1, ruleKey: 'insurance.expiring' }),
    ).resolves.toEqual({
      rows: [],
      hasMore: false,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a mismatched tenant or recipient before executing raw SQL', async () => {
    const { listPage, unreadCount, query } = harness(parts);
    for (const other of [
      { ...actor, organizationId: 'ORG_B' },
      { ...actor, userId: 'USR_B' },
    ]) {
      await expect(unreadCount(other, 1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(listPage({ actor: other, now, limit: 1 })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('returns an empty inbox without a query when all rules are paused', async () => {
    const { listPage, unreadCount, query } = harness(new Map());
    await expect(unreadCount(actor, 1)).resolves.toBe(0);
    await expect(listPage({ actor, now, limit: 1 })).resolves.toEqual({ rows: [], hasMore: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('scopes every state and cursor before lookahead and the unread cap', async () => {
    const { unreadCount, query, listPage } = harness(parts);
    const cursor = { createdAtUtc: '2026-09-09T23:59:59.123900Z', id: 'NTN_BOUNDARY' };
    const placeholders = scope.ruleKey.in.map(() => '?').join(',');
    for (const [state, predicate] of [
      [undefined, 'dismissed_at IS NULL'],
      ['UNREAD', 'read_at IS NULL AND dismissed_at IS NULL'],
      ['READ', 'read_at IS NOT NULL AND dismissed_at IS NULL'],
      ['DISMISSED', 'dismissed_at IS NOT NULL'],
    ] as const) {
      await listPage({ actor, now, limit: 1, cursor, state });
      const sql = query.mock.lastCall![0] as Prisma.Sql;
      expect(sql.values.slice(0, 3 + scope.ruleKey.in.length)).toEqual([
        actor.organizationId,
        actor.userId,
        now.toISOString(),
        ...scope.ruleKey.in,
      ]);
      expect(sql.values.slice(-3)).toEqual([cursor.createdAtUtc, cursor.id, 2]);
      expect(sql.sql).toContain(
        `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAtUtc"`,
      );
      expect(sql.sql.replace(/\s+/g, ' ').trim()).toContain(
        `WHERE organization_id = ? AND user_id = ? AND expires_at > ?::timestamptz AND rule_key IN (${placeholders}) AND ${predicate}`,
      );
      expect(sql.sql.replace(/\s+/g, ' ').trim()).toContain(
        'AND (created_at, id COLLATE "C") < (?::timestamptz, ?) ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT ?',
      );
      await listPage({ actor, now, limit: 1, cursor, state, ruleKey: 'inspection.expiring' });
      const filtered = query.mock.lastCall![0] as Prisma.Sql;
      expect(filtered.values).toEqual([
        actor.organizationId,
        actor.userId,
        now.toISOString(),
        'inspection.expiring',
        cursor.createdAtUtc,
        cursor.id,
        2,
      ]);
      expect(filtered.sql).toContain('rule_key IN (?)');
      expect(filtered.sql).not.toContain('NOT EXISTS');
    }
    await unreadCount(actor, 3);
    const count = query.mock.lastCall![0] as Prisma.Sql;
    expect(count.values.slice(0, 3 + scope.ruleKey.in.length)).toEqual([
      actor.organizationId,
      actor.userId,
      now.toISOString(),
      ...scope.ruleKey.in,
    ]);
    expect(count.values.at(-1)).toBe(3);
    expect(count.sql).toContain('read_at IS NULL AND dismissed_at IS NULL');
    expect(count.sql.trim()).toMatch(/LIMIT \?$/);
  });

  it('scopes detail, conditional updates and readbacks without auditing a miss', async () => {
    const { repository, findFirst, updateMany, enqueue, asActor } = harness(parts);
    const id = 'NTN_RETAINED';
    await expect(repository.findOwned(actor, id, now)).resolves.toBeNull();
    await expect(repository.markRead(actor, id, now)).resolves.toBeNull();
    await expect(repository.dismiss(actor, id, now)).resolves.toBeNull();
    await expect(asActor(() => repository.markAllRead(actor, now))).resolves.toBe(0);
    expect(findFirst).toHaveBeenCalledTimes(3);
    for (const [query] of findFirst.mock.calls) {
      expect(query).toEqual({ where: { ...scope, id } });
    }
    expect(updateMany.mock.calls.map(([query]) => query.where)).toEqual([
      { ...scope, id, readAt: null },
      { ...scope, id, readAt: null, dismissedAt: null },
      { ...scope, id, dismissedAt: null },
    ]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('denies all rows for an empty selection and accepts enabled insurance rules', async () => {
    const empty = harness(new Map());
    await empty.repository.findOwned(actor, 'NTN_RETAINED', now);
    expect(empty.findFirst).toHaveBeenCalledWith({
      where: { ...scope, ruleKey: { in: [] }, id: 'NTN_RETAINED' },
    });
    const enabled = harness(
      rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts', 'insurance'] }),
      ),
    );
    await enabled.repository.findOwned(actor, 'NTN_RETAINED', now);
    expect(enabled.findFirst).toHaveBeenCalledWith({
      where: {
        ...scope,
        ruleKey: {
          in: [
            'insurance.expiring',
            'insurance.expired',
            'insurance.recorded',
            'insurance.claim-opened',
            'insurance.claim-document-attached',
            'insurance.claim-review-started',
            'insurance.claim-decided',
            'insurance.claim-settlement-recorded',
            ...scope.ruleKey.in,
          ],
        },
        id: 'NTN_RETAINED',
      },
    });
  });
});

describe('in-app transactional readback', () => {
  const id = 'NTN_RETAINED';
  const original = {
    ...actor,
    id,
    ruleKey: 'inspection.expiring',
    createdAt: now,
    occurredAt: now,
    expiresAt: new Date('2026-09-11T00:00:00Z'),
    readAt: null as Date | null,
    dismissedAt: null as Date | null,
  };
  const earlier = new Date(now.getTime() - 1);
  const retry = new Date(now.getTime() + 1);
  const missing = { status: 404, code: 'NOT_FOUND', message: 'Notification not found' };

  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  // Stage both writes. Only a fulfilled transaction callback commits either one.
  function fixture(readAt: Date | null = null) {
    let stored = { ...original, readAt };
    const outbox: unknown[] = [];
    const reread = jest.fn((row: typeof original): typeof original | null => row);
    const enqueue = jest.fn((tx: { events: unknown[] }, event: unknown) => tx.events.push(event));
    const prisma = {
      async transaction(work: (tx: unknown) => Promise<unknown>) {
        const draft = { ...stored };
        const events: unknown[] = [];
        const result = await work({
          events,
          inAppNotification: {
            updateMany({
              where,
              data,
            }: {
              where: Partial<typeof original>;
              data: Partial<typeof original>;
            }) {
              if (
                (where.readAt === null && draft.readAt) ||
                (where.dismissedAt === null && draft.dismissedAt)
              ) {
                return { count: 0 };
              }
              Object.assign(draft, data);
              return { count: 1 };
            },
            findFirst: () => reread({ ...draft }),
          },
        });
        stored = draft;
        outbox.push(...events);
        return result;
      },
    };
    const repository = new InAppRepository(
      prisma as unknown as PrismaService,
      { enqueue } as unknown as EventPublisher,
      parts,
    );
    return { repository, reread, enqueue, outbox, stored: () => stored };
  }

  describe.each(['markRead', 'dismiss'] as const)('%s', (operation) => {
    it.each([
      ['missing', null],
      ['tenant', { organizationId: 'ORG_B' }],
      ['recipient', { userId: 'USR_B' }],
      ['id', { id: 'NTN_OTHER' }],
      ['paused rule', { ruleKey: 'insurance.expiring' }],
      ['paused policy expiry', { ruleKey: 'insurance.expired' }],
      ['expired', { expiresAt: earlier }],
      ['expiry boundary', { expiresAt: now }],
      ['invalid expiry', { expiresAt: new Date(NaN) }],
      ['invalid creation', { createdAt: new Date(NaN) }],
      ['invalid occurrence', { occurredAt: new Date(NaN) }],
      ['unread', { readAt: null }],
      ['wrong read timestamp', { readAt: earlier }],
      ['wrong dismissal state', { dismissedAt: operation === 'dismiss' ? null : now }],
      ['wrong dismissal timestamp', { dismissedAt: earlier }],
    ] as const)('rolls back before enqueue on %s and permits one clean retry', async (_, patch) => {
      const { repository, reread, enqueue, stored, outbox } = fixture();
      reread.mockImplementationOnce((row) => patch && { ...row, ...patch });
      await expect(repository[operation](actor, id, now)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();
      expect(outbox).toEqual([]);

      const expected = {
        ...original,
        readAt: retry,
        dismissedAt: operation === 'dismiss' ? retry : null,
      };
      await expect(repository[operation](actor, id, retry)).resolves.toEqual({
        row: expected,
        updated: true,
      });
      await expect(
        repository[operation](actor, id, new Date(retry.getTime() + 1)),
      ).resolves.toEqual({ row: expected, updated: false });
      expect(stored()).toEqual(expected);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({
        eventName: operation === 'dismiss' ? 'NOTIFICATION_DISMISSED' : 'NOTIFICATION_READ',
        aggregateId: id,
        payload: { ...actor, notificationId: id, occurredAt: retry.toISOString() },
      });
    });

    it('rejects a stale unread result even if another request won the update', async () => {
      const { repository, reread, stored, outbox } = fixture();
      await repository[operation](actor, id, now);
      const committed = stored();
      reread.mockReturnValueOnce(original);
      await expect(repository[operation](actor, id, retry)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(committed);
      expect(outbox).toHaveLength(1);
    });

    it('rolls back both staged writes if enqueue fails', async () => {
      const { repository, enqueue, stored, outbox } = fixture();
      const failure = new Error('outbox unavailable');
      enqueue.mockImplementationOnce((tx, event) => {
        tx.events.push(event);
        throw failure;
      });
      await expect(repository[operation](actor, id, now)).rejects.toBe(failure);
      expect(stored()).toEqual(original);
      expect(outbox).toEqual([]);
    });

    it('rechecks retention if the row expires during the update', async () => {
      const { repository, reread, enqueue, stored } = fixture();
      reread.mockImplementationOnce((row) => {
        jest.setSystemTime(row.expiresAt);
        return row;
      });
      await expect(repository[operation](actor, id, now)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it('preserves a prior read and never announces it again on dismissal', async () => {
    const { repository, outbox, reread, stored } = fixture(earlier);
    reread.mockImplementationOnce((row) => ({ ...row, dismissedAt: earlier }));
    await expect(repository.dismiss(actor, id, now)).rejects.toMatchObject(missing);
    expect(stored()).toEqual({ ...original, readAt: earlier });
    const dismissed = { ...original, readAt: earlier, dismissedAt: now };
    await expect(repository.dismiss(actor, id, now)).resolves.toEqual({
      row: dismissed,
      updated: true,
    });
    const unchanged = { row: dismissed, updated: false };
    await expect(repository.dismiss(actor, id, retry)).resolves.toEqual(unchanged);
    await expect(repository.markRead(actor, id, retry)).resolves.toEqual(unchanged);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ payload: { markedReadByDismissal: false } });
  });
});

describe('active order prompts and refund warnings', () => {
  let db: DatabaseSync;
  let inbox: ReturnType<typeof harness>;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE notification_intent (
        id PRIMARY KEY, organization_id, source_topic, source_partition_key, subject_type,
        subject_id, source_stream_seq, occurred_at, rule_key, source_event_name, status, context_data TEXT
      );
      CREATE TABLE notification_delivery (
        organization_id, intent_id, user_id, channel, status, suppression_reason
      );
      CREATE TABLE in_app_notification (
        id PRIMARY KEY, intent_id, organization_id, user_id, rule_key, subject_type,
        subject_id, created_at, expires_at, read_at, dismissed_at
      );
    `);
    inbox = harness(parts);
    // Execute the repository's predicates, ordering and limits. Omit only the
    // PostgreSQL projection, timestamp casts and collation for this ID-only fixture.
    inbox.execute.mockImplementation(
      ({ sql, values }: Prisma.Sql) =>
        db.prepare(sql.replaceAll('::timestamptz', '')).run(...(values as SQLInputValue[])).changes,
    );
    inbox.query.mockImplementation(({ sql, values }: Prisma.Sql) =>
      db
        .prepare(
          sql
            .replace(
              /^\s*SELECT [\s\S]*?FROM in_app_notification/,
              'SELECT id FROM in_app_notification',
            )
            .replaceAll('::timestamptz', '')
            .replaceAll(' COLLATE "C"', ''),
        )
        .all(...(values as SQLInputValue[])),
    );
  });

  afterEach(() => db.close());

  function deliver(
    id: string,
    rule:
      | typeof fulfilled
      | typeof cancelled
      | typeof confirmed
      | typeof capture
      | typeof escalated
      | typeof resolved
      | typeof pending
      | typeof declined
      | typeof refunded,
    seq: number | null,
    {
      organizationId = actor.organizationId,
      userId = actor.userId,
      subject = 'PAY_1',
      status = 'SENT',
      suppressionReason = null as string | null,
      occurredAt = '2026-09-01',
      channel = 'IN_APP',
      context = rule === resolved
        ? { resolution: 'UNCREDITED_REFUNDED' }
        : ({} as Record<string, string>),
    } = {},
  ): void {
    db.prepare(`INSERT INTO notification_intent VALUES (?,?,?,?,?,?,?,?,?,?,'DISPATCHED',?)`).run(
      id,
      organizationId,
      rule.topic,
      subject,
      rule.subjectType,
      subject,
      seq,
      occurredAt,
      rule.ruleKey,
      rule.eventName,
      JSON.stringify(context),
    );
    db.prepare('INSERT INTO notification_delivery VALUES (?,?,?,?,?,?)').run(
      organizationId,
      id,
      userId,
      channel,
      status,
      suppressionReason,
    );
    if (status === 'SENT' && channel === 'IN_APP') {
      db.prepare(
        `INSERT INTO in_app_notification VALUES (?,?,?,?,?,?,?,?,'2026-12-01',NULL,NULL)`,
      ).run(
        id,
        id,
        organizationId,
        userId,
        rule.ruleKey,
        rule.subjectType,
        subject,
        now.toISOString(),
      );
    }
  }

  const receiptOutcomes = [
    { prompt: fulfilled, rule: confirmed },
    { prompt: fulfilled, rule: cancelled },
    { prompt: supplierFulfilled, rule: supplierConfirmed },
    { prompt: supplierFulfilled, rule: supplierCancelled },
  ];
  const dispatchOrders = receiptOutcomes.flatMap(({ prompt, rule }) =>
    [true, false].map((first) => ({ prompt, rule, first, key: rule.ruleKey })),
  );

  it.each(dispatchOrders)('$key retires prompt, first=$first', async ({ prompt, rule, first }) => {
    const order = { subject: 'ORD_1' };
    const outcome = (): void => deliver('R', rule, 2, order);
    if (first) outcome();
    deliver('Z', prompt, 1, order);
    deliver('A', prompt, 1, { subject: 'ORD_2' });
    if (!first) outcome();
    expect(await inbox.listPage({ actor, now, limit: 1 })).toEqual({
      rows: [{ id: 'R' }],
      hasMore: true,
    });
    expect(await inbox.listPage({ actor, now, limit: 1, ruleKey: prompt.ruleKey })).toEqual({
      rows: [{ id: 'A' }],
      hasMore: false,
    });
    expect(await inbox.unreadCount(actor, 3)).toBe(2);
    inbox.findFirst.mockResolvedValue({ id: 'Z', ruleKey: prompt.ruleKey });
    await expect(
      inbox.asActor(() => inbox.repository.findOwned(actor, 'Z', now)),
    ).resolves.toBeNull();
    inbox.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      inbox.asActor(() => inbox.repository.markRead(actor, 'Z', now)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      inbox.asActor(() => inbox.repository.dismiss(actor, 'Z', now)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(inbox.enqueue).not.toHaveBeenCalled();
    db.exec("UPDATE in_app_notification SET dismissed_at = '2026-09-10' WHERE id = 'R'");
    expect(await inbox.unreadCount(actor, 3)).toBe(1);
    expect(await inbox.asActor(() => inbox.repository.markAllRead(actor, now))).toBe(1);
    expect(await inbox.asActor(() => inbox.repository.markAllRead(actor, now))).toBe(0);
    expect(inbox.enqueue).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT read_at FROM in_app_notification WHERE id = 'Z'").get()).toEqual({
      read_at: null,
    });
    expect((await inbox.listPage({ actor, now, limit: 3 })).rows).toEqual([{ id: 'A' }]);
  });

  const muted = { status: 'SUPPRESSED', suppressionReason: 'PREFERENCE_OPT_OUT' };

  it.each(dispatchOrders.filter(({ rule }) => rule !== confirmed))(
    'retires only the matching prompt for a muted $key, outcome first = $first',
    async ({ prompt, rule, first }) => {
      const order = { subject: 'ORD_1' };
      const outcome = (): void => deliver('C', rule, 2, { ...order, ...muted });
      if (first) outcome();
      deliver('Z', prompt, 1, order);
      deliver('A', prompt, 1, { subject: 'ORD_2' });
      if (!first) outcome();
      expect(await inbox.listPage({ actor, now, limit: 1 })).toEqual({
        rows: [{ id: 'A' }],
        hasMore: false,
      });
      expect(await inbox.unreadCount(actor, 2)).toBe(1);
      // Repeated evidence for the same order must leave pagination and the count unchanged.
      deliver('C2', rule, 2, { ...order, ...muted });
      expect(await inbox.listPage({ actor, now, limit: 1, state: 'UNREAD' })).toEqual({
        rows: [{ id: 'A' }],
        hasMore: false,
      });
      expect(await inbox.unreadCount(actor, 2)).toBe(1);
      inbox.findFirst.mockResolvedValue({ id: 'Z', ruleKey: prompt.ruleKey });
      await expect(
        inbox.asActor(() => inbox.repository.findOwned(actor, 'Z', now)),
      ).resolves.toBeNull();
      inbox.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        inbox.asActor(() => inbox.repository.markRead(actor, 'Z', now)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        inbox.asActor(() => inbox.repository.dismiss(actor, 'Z', now)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(inbox.enqueue).not.toHaveBeenCalled();
      expect(await inbox.asActor(() => inbox.repository.markAllRead(actor, now))).toBe(1);
      expect(await inbox.unreadCount(actor, 2)).toBe(0);
      expect(db.prepare("SELECT read_at FROM in_app_notification WHERE id = 'Z'").get()).toEqual({
        read_at: null,
      });
    },
  );

  it.each(receiptOutcomes)(
    'rejects unrelated or unsupported $rule.ruleKey evidence',
    async ({ prompt, rule }) => {
      const order = { subject: 'ORD_1' };
      deliver('P', prompt, 1, order);
      deliver('B', rule, 2, { ...order, organizationId: 'ORG_B' });
      deliver('C', rule, 2, { ...order, userId: 'USR_B' });
      deliver('D', rule, 2, { ...order, status: 'SUPPRESSED' });
      deliver('E', rule, 2, { ...order, channel: 'EMAIL' });
      deliver('F', rule, 2, { ...order, ...muted, organizationId: 'ORG_B' });
      deliver('G', rule, 2, { ...order, ...muted, userId: 'USR_B' });
      deliver('H', rule, 2, { ...order, ...muted, channel: 'EMAIL' });
      deliver('I', rule, 2, { ...order, ...muted, suppressionReason: 'NO_ADDRESS' });
      deliver('J', rule, 2, { ...order, status: 'FAILED' });
      deliver('K', confirmed, 2, { ...order, ...muted });
      deliver('L', prompt === fulfilled ? supplierCancelled : cancelled, 2, { ...order, ...muted });
      expect((await inbox.listPage({ actor, now, limit: 1 })).rows).toEqual([{ id: 'P' }]);
      inbox.findFirst.mockResolvedValue({ id: 'P', ruleKey: prompt.ruleKey });
      await expect(
        inbox.asActor(() => inbox.repository.findOwned(actor, 'P', now)),
      ).resolves.toMatchObject({ id: 'P' });
      expect(await inbox.unreadCount(actor, 2)).toBe(1);
      expect(await inbox.asActor(() => inbox.repository.markAllRead(actor, now))).toBe(1);
    },
  );

  it.each([
    ['REFUND', pending, 'REFUND_NOT_REACHED', 'UNCREDITED_REFUNDED'],
    ['UNCREDITED_REFUND', capture, 'UNCREDITED_REFUNDED', 'REFUND_NOT_REACHED'],
  ] as const)(
    'shows one current %s escalation per owner until later matching resolution',
    async (kind, initial, resolution, unrelated) => {
      const context = { kind };
      deliver('initial', initial, 1);
      deliver('old', escalated, 2, { context });
      deliver('current', escalated, 3, { context });
      deliver('other-org', escalated, 4, { context, organizationId: 'ORG_B' });
      deliver('other-user', escalated, 4, { context, userId: 'USR_B' });
      deliver('foreign', resolved, 5, { context: { resolution }, organizationId: 'ORG_B' });
      expect(await inbox.unreadCount(actor, 5)).toBe(1);
      deliver('unrelated', resolved, 4, { context: { resolution: unrelated } });
      const page = () => inbox.listPage({ actor, now, limit: 1, ruleKey: escalated.ruleKey });
      expect(await page()).toEqual({ rows: [{ id: 'current' }], hasMore: false });
      deliver('terminal', resolved, 6, { context: { resolution } });
      deliver('late', escalated, 5, { context });
      expect((await page()).rows).toEqual([]);
      expect(await inbox.unreadCount(actor, 5)).toBe(2);
      expect(inbox.enqueue).not.toHaveBeenCalled();
    },
  );

  it('keeps only the new pending refund after a recipient-specific resolution', async () => {
    const context = { resolution: 'REFUND_NOT_REACHED' };
    const warnings = () => inbox.listPage({ actor, now, limit: 1, ruleKey: pending.ruleKey });
    deliver('first', pending, 1);
    deliver('closed', resolved, 2, { context });
    expect((await warnings()).rows).toEqual([]);
    deliver('next', pending, 3);
    deliver('other-user', resolved, 4, { context, userId: 'USR_B' });
    deliver('other-org', resolved, 4, { context, organizationId: 'ORG_B' });
    expect(await warnings()).toEqual({ rows: [{ id: 'next' }], hasMore: false });
    expect(await inbox.unreadCount(actor, 5)).toBe(2);
  });

  it.each([
    [pending, declined],
    [pending, refunded],
    [capture, resolved],
  ] as const)(
    'hides only the resolved warning for %s and %s in either dispatch order',
    async (warning, terminal) => {
      deliver('A', warning, 1, { subject: 'PAY_2' });
      deliver('Z', warning, 1);
      expect((await inbox.listPage({ actor, now, limit: 3 })).rows).toHaveLength(2);
      deliver('B', terminal, 2);
      deliver('C', terminal, 2, { subject: 'PAY_3' });
      deliver('Y', warning, 1, { subject: 'PAY_3' });
      expect(await inbox.listPage({ actor, now, limit: 1, ruleKey: warning.ruleKey })).toEqual({
        rows: [{ id: 'A' }],
        hasMore: false,
      });
      expect(await inbox.listPage({ actor, now, limit: 3, state: 'UNREAD' })).toEqual({
        rows: [{ id: 'C' }, { id: 'B' }, { id: 'A' }],
        hasMore: false,
      });
      expect(await inbox.unreadCount(actor, 4)).toBe(3);
      expect(await inbox.unreadCount(actor, 2)).toBe(2);
      expect(
        db
          .prepare(
            'SELECT read_at, dismissed_at FROM in_app_notification WHERE organization_id = ? AND id = ?',
          )
          .get(actor.organizationId, 'Z'),
      ).toEqual({ read_at: null, dismissed_at: null });
      expect(inbox.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([
    [pending, resolved],
    [capture, refunded],
    [capture, declined],
  ] as const)(
    'keeps %s after an unrelated outcome %s on the same payment',
    async (warning, other) => {
      deliver('A', warning, 1);
      deliver('B', other, 2);
      expect(await inbox.unreadCount(actor, 5)).toBe(2);
      expect(
        (await inbox.listPage({ actor, now, limit: 2, ruleKey: warning.ruleKey })).rows,
      ).toEqual([{ id: 'A' }]);
    },
  );

  it.each([
    [pending, refunded, declined],
    [capture, resolved, resolved],
  ] as const)(
    'keeps %s across tenants, recipients, other attempts and undelivered outcomes',
    async (warning, success, failure) => {
      deliver('W', warning, 2);
      deliver('A', success, 3, { organizationId: 'ORG_B' });
      deliver('B', failure, 3, { userId: 'USR_B' });
      deliver('C', failure, 1, { occurredAt: '2026-09-02' });
      deliver('D', success, 3, { status: 'SUPPRESSED' });
      deliver('E', failure, 3, { status: 'FAILED' });
      deliver('F', success, 3, { channel: 'EMAIL' });
      deliver('G', success, 2);
      expect((await inbox.listPage({ actor, now, limit: 5 })).rows).toEqual([
        { id: 'W' },
        { id: 'G' },
        { id: 'C' },
      ]);
      expect(await inbox.unreadCount(actor, 5)).toBe(3);
    },
  );

  it('requires later source time for unsequenced evidence and retains dismissed history', async () => {
    deliver('A', pending, null);
    deliver('B', declined, null);
    expect(await inbox.unreadCount(actor, 5)).toBe(2);
    deliver('C', refunded, null, { occurredAt: '2026-09-02' });
    db.prepare(
      'UPDATE in_app_notification SET dismissed_at = ? WHERE organization_id = ? AND id <> ?',
    ).run(now.toISOString(), actor.organizationId, 'A');
    expect(await inbox.unreadCount(actor, 5)).toBe(0);
    db.prepare(
      'UPDATE in_app_notification SET read_at = ? WHERE organization_id = ? AND id = ?',
    ).run(now.toISOString(), actor.organizationId, 'A');
    expect((await inbox.listPage({ actor, now, limit: 5, state: 'READ' })).rows).toEqual([]);
    db.prepare(
      'UPDATE in_app_notification SET dismissed_at = ? WHERE organization_id = ? AND id = ?',
    ).run(now.toISOString(), actor.organizationId, 'A');
    expect(
      (await inbox.listPage({ actor, now, limit: 5, state: 'DISMISSED', ruleKey: pending.ruleKey }))
        .rows,
    ).toEqual([{ id: 'A' }]);
  });
});
