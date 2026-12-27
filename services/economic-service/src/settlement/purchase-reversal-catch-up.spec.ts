import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';
import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RewardService } from '../reward/reward.service';
import { PurchaseReversalCatchUp } from './purchase-reversal-catch-up';

const organizationId = 'ORG-PAYER';
const other = 'ORG-OTHER';
const actor = createSystemContext({
  organizationId,
  callerService: SERVICE_NAME,
  correlationId: 'sweep',
});
const first = 'SRV_' + 'C'.repeat(26);
const second = 'SRV_' + 'B'.repeat(26);
const third = 'SRV_' + 'A'.repeat(26);
const row = (reversalId: string): { reversalId: string } => ({ reversalId });
type Reconcile = RewardService['reconcilePurchaseReversalInTransaction'];

function fixture(useRootClient = false) {
  const query = jest.fn<Promise<ReturnType<typeof row>[]>, [TemplateStringsArray, ...unknown[]]>();
  const client = { $queryRaw: query, $transaction: jest.fn() } as unknown as ExtendedPrismaClient;
  const commit = jest.fn();
  const rollback = jest.fn();
  const transactions: ExtendedPrismaClient[] = [];
  const prisma = {
    client,
    async transaction<T>(work: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> {
      const tx = useRootClient ? client : ({} as ExtendedPrismaClient);
      transactions.push(tx);
      try {
        const status = await work(tx);
        commit(tx);
        return status;
      } catch (error) {
        rollback(tx);
        throw error;
      }
    },
  };
  // Compile against the actual reward method without constructing the module.
  const reconcile = jest.fn<ReturnType<Reconcile>, Parameters<Reconcile>>();
  const scan = new PurchaseReversalCatchUp(prisma, {
    reconcilePurchaseReversalInTransaction: reconcile,
  });
  const run = (options = {}) =>
    runWithContext(actor, () => scan.runPage({ organizationId, ...options }));
  return { scan, query, run, transactions, commit, rollback, reconcile };
}

describe('purchase reversal catch-up', () => {
  it('refuses missing, delegated, foreign and non-SYSTEM actors before discovery', async () => {
    const { scan, query, run } = fixture();
    const read = () => scan.runPage({ organizationId });
    await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const override of [
      { authType: 'USER' as const },
      { userId: 'USR-ADMIN' },
      { callerService: 'marketplace-service' },
      { roles: ['ADMIN'] },
      { organizationId: other },
      { correlationId: '' },
    ]) {
      await expect(runWithContext({ ...actor, ...override }, read)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await expect(
      run({ cursor: { organizationId: other, reversalId: first } }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects event claims, malformed checkpoints and unbounded work', async () => {
    const { run, query } = fixture();
    for (const input of [
      { reversalId: first, status: 'APPLIED' },
      { eventType: 'PAYMENT_REFUNDED' },
      { cursor: { organizationId, reversalId: 'invalid' } },
      { limit: 0 },
      { limit: 1.5 },
      { limit: 26 },
    ]) {
      await expect(run(input)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('binds the payer and exact IDs to separate transactions, leaving the lookahead for the next page', async () => {
    const { query, run, transactions, commit, reconcile } = fixture();
    query
      .mockResolvedValueOnce([row(first), row(second), row(third)])
      .mockResolvedValueOnce([row(third)]);
    reconcile
      .mockResolvedValueOnce('PARTIALLY_APPLIED')
      .mockResolvedValueOnce('COMPENSATED')
      .mockResolvedValueOnce('ALREADY_COMPENSATED');
    const page = await run({ limit: 2 });
    expect(page).toEqual({
      results: [
        { reversalId: first, status: 'PARTIALLY_APPLIED' },
        { reversalId: second, status: 'COMPENSATED' },
      ],
      nextCursor: { organizationId, reversalId: second },
    });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(await run({ cursor: page.nextCursor, limit: 2 })).toEqual({
      results: [{ reversalId: third, status: 'ALREADY_COMPENSATED' }],
      nextCursor: null,
    });
    expect(new Set(transactions).size).toBe(3);
    for (const [index, reversalId] of [first, second, third].entries()) {
      expect(reconcile.mock.calls[index]?.[0]).toBe(transactions[index]);
      expect(reconcile.mock.calls[index]?.[1]).toEqual({ organizationId, reversalId });
      expect(commit.mock.calls[index]?.[0]).toBe(transactions[index]);
    }
    const sql = Prisma.sql(...query.mock.calls[1]!);
    expect(sql.text).toContain('ORDER BY r.created_at DESC, r.id DESC');
    expect(sql.text).toContain('(r.created_at, r.id) <');
    expect(sql.text).toContain("r.status = 'APPLIED'");
    expect(sql.text).toContain('s.id = r.settlement_id AND s.transaction_id = r.transaction_id');
    expect(sql.text).toContain('j.id = r.journal_id');
    expect(sql.text).toContain('j.transaction_id = t.id');
    expect(sql.text).toContain("j.journal_type = 'SETTLEMENT_REVERSAL'");
    for (const column of [
      'r.organization_id',
      's.organization_id',
      's.payer_organization_id',
      't.organization_id',
      'j.organization_id',
      'c.organization_id',
    ]) {
      const index = sql.strings.findIndex((part) => part.endsWith(`${column} = `));
      expect(sql.values[index]).toBe(organizationId);
    }
    expect(sql.values).toContain('MARKETPLACE_ORDER');
    expect(sql.values.slice(-3)).toEqual([organizationId, second, 3]);
    expect(sql.text).not.toContain(second);
  });

  it('rolls back refusals and exceptions, advancing past a failed page for retry on the next sweep', async () => {
    const { query, run, reconcile, commit, rollback } = fixture();
    query
      .mockResolvedValueOnce([row(first), row(second), row(third)])
      .mockResolvedValueOnce([row(third)])
      .mockResolvedValueOnce([row(first)]);
    reconcile
      .mockResolvedValueOnce('SOURCE_UNCONFIRMED')
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce('NO_GRANTS')
      .mockResolvedValueOnce('DISABLED');
    const page = await run({ limit: 2 });
    expect(page.results).toEqual([
      { reversalId: first, status: 'SOURCE_UNCONFIRMED' },
      { reversalId: second, status: 'UPSTREAM_UNAVAILABLE' },
    ]);
    expect(rollback).toHaveBeenCalledTimes(2);
    expect(commit).not.toHaveBeenCalled();
    expect(page.nextCursor).toEqual({ organizationId, reversalId: second });
    const tail = await run({ cursor: page.nextCursor });
    expect(tail).toEqual({
      results: [{ reversalId: third, status: 'NO_GRANTS' }],
      nextCursor: null,
    });
    expect(await run({ cursor: tail.nextCursor })).toEqual({
      results: [{ reversalId: first, status: 'DISABLED' }],
      nextCursor: null,
    });
  });

  it('replays the same case after an uncertain commit, without reporting a second compensation', async () => {
    const { run, query, reconcile, commit, rollback } = fixture();
    query.mockResolvedValue([row(first)]);
    reconcile.mockResolvedValueOnce('COMPENSATED').mockResolvedValueOnce('ALREADY_COMPENSATED');
    commit.mockImplementationOnce(() => {
      throw new Error('private');
    });
    expect(await run()).toEqual({
      results: [{ reversalId: first, status: 'UPSTREAM_UNAVAILABLE' }],
      nextCursor: null,
    });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(await run()).toEqual({
      results: [{ reversalId: first, status: 'ALREADY_COMPENSATED' }],
      nextCursor: null,
    });
    expect(reconcile.mock.calls.map(([, request]) => request)).toEqual([
      { organizationId, reversalId: first },
      { organizationId, reversalId: first },
    ]);
  });

  it.each([true, false])(
    'aborts on a root client or a missing port decision (root=%s)',
    async (root) => {
      const { run, query, reconcile, commit, rollback } = fixture(root);
      query.mockResolvedValueOnce([row(first)]);
      // The unconfigured port deliberately violates the result contract at runtime.
      expect(await run()).toEqual({
        results: [{ reversalId: first, status: 'UPSTREAM_UNAVAILABLE' }],
        nextCursor: null,
      });
      expect(reconcile).toHaveBeenCalledTimes(root ? 0 : 1);
      expect(commit).not.toHaveBeenCalled();
      expect(rollback).toHaveBeenCalledTimes(1);
    },
  );

  it('distinguishes a failed discovery from an empty page without leaking query details', async () => {
    const { query, run, reconcile } = fixture();
    query.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce([]);
    await expect(run()).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
      message: expect.not.stringContaining('private'),
    });
    expect(await run()).toEqual({ results: [], nextCursor: null });
    expect(reconcile).not.toHaveBeenCalled();
  });
});
