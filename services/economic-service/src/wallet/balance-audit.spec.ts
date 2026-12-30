import { Prisma } from '../generated/prisma';
import { walletLedgerDeviationsTotal } from '../observability/metrics';
import type { PrismaService } from '../prisma/prisma.service';
import { LedgerBalanceAudit } from './balance-audit';
import { WalletRepository } from './wallet.repository';

const wallet = Object.freeze({
  id: 'WLT_a',
  organizationId: 'payer-a',
  currency: 'IRR',
  ledgerAccountId: 'account-a',
  ledgerBalanceMinor: 80_000n,
  availableBalanceMinor: 60_000n,
  pendingBalanceMinor: 20_000n,
});
const matching = { totalMatches: true, funded: true, termsMatch: true };

function setup(rows: unknown[]) {
  const queries: Prisma.Sql[] = [];
  const snapshot = {
    $executeRawUnsafe: jest.fn(async () => 0),
    wallet: { findMany: jest.fn(async () => [wallet]) },
    ledgerAccount: { findUnique: jest.fn(async () => ({ id: 'escrow-a' })) },
    $queryRaw: async (strings: TemplateStringsArray, ...values: Prisma.Sql[]) => {
      queries.push(Prisma.sql(strings, ...values));
      return rows;
    },
  };
  const client = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(snapshot)),
  };
  const ledger = {
    balanceOf: jest.fn(async (id: string) =>
      id === wallet.ledgerAccountId ? wallet.availableBalanceMinor : wallet.pendingBalanceMinor,
    ),
  };
  const audit = new LedgerBalanceAudit(
    new WalletRepository({ client } as unknown as PrismaService),
    ledger as never,
    { ECONOMIC_BALANCE_AUDIT_BATCH_SIZE: 2 } as never,
  );
  const errors = jest.spyOn(audit['logger'], 'error').mockImplementation();
  const gauge = jest.spyOn(walletLedgerDeviationsTotal, 'set').mockImplementation();
  return { audit, client, snapshot, queries, errors, gauge };
}

describe('LedgerBalanceAudit transaction escrow', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reconciles a funded match in the same read-only snapshot as the wallet', async () => {
    const { audit, client, snapshot, queries, errors, gauge } = setup([matching]);
    await expect(audit.run()).resolves.toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    expect(gauge).toHaveBeenCalledWith(expect.anything(), 0);
    expect(client.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
    );
    expect(snapshot.$executeRawUnsafe.mock.calls).toEqual([['SET TRANSACTION READ ONLY']]);
    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query!.values).toEqual([wallet.id, wallet.organizationId]);
    expect(query!.text).toMatch(/w\.id = \$1 AND w\.organization_id = \$2/);
    expect(query!.text).toContain('h.wallet_id = w.id');
    expect(query!.text).toContain('h.organization_id = w.organization_id');
    expect(query!.text).toContain('t.organization_id = w.organization_id');
    expect(query!.text).toContain('wallet_hold_funded(h.id)');
  });

  it.each([
    [{ ...matching, funded: false }, 'UNFUNDED_TRANSACTION_HOLD'],
    [{ ...matching, termsMatch: false }, 'TRANSACTION_HOLD_MISMATCH'],
    [{ ...matching, funded: null }, 'UNFUNDED_TRANSACTION_HOLD'],
    [{ ...matching, termsMatch: null }, 'TRANSACTION_HOLD_MISMATCH'],
  ] as const)('rejects equal totals with incomplete proof %j', async (proof, kind) => {
    const { audit, errors, gauge } = setup([proof]);
    await expect(audit.run()).resolves.toEqual([{ walletId: wallet.id, kind }]);
    expect(gauge).toHaveBeenCalledWith(expect.anything(), 1);
    expect(errors.mock.calls).toEqual([
      [`Wallet ${wallet.id} disagrees with its ledger (${kind})`],
    ]);
  });

  it('preserves the aggregate deviation when both the total and the funding disagree', async () => {
    const { audit } = setup([{ ...matching, totalMatches: false, funded: false }]);
    await expect(audit.run()).resolves.toEqual([{ walletId: wallet.id, kind: 'PENDING_VS_HOLDS' }]);
  });

  it('cannot reconcile a wallet when the scoped hold query returns no row', async () => {
    const { audit, gauge } = setup([]);
    await expect(audit.run()).resolves.toEqual([{ walletId: wallet.id, kind: 'PENDING_VS_HOLDS' }]);
    expect(gauge).toHaveBeenCalledWith(expect.anything(), 1);
  });
});
