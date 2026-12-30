import type { Prisma } from '../src/generated/prisma';

import { id, PLATFORM_ORGANIZATION_ID } from './helpers';

type Writer = Pick<Prisma.TransactionClient, '$executeRaw'>;

export async function createPurchaseLedger(tx: Writer): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE wallet ON COMMIT DROP AS TABLE public.wallet WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE wallet_hold ON COMMIT DROP AS TABLE public.wallet_hold WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE ledger_account ON COMMIT DROP AS TABLE public.ledger_account WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE ledger_entry ON COMMIT DROP AS TABLE public.ledger_entry WITH NO DATA`;
}

interface PurchasePosting {
  journalId: string;
  buyer: string;
  supplier: string;
  gross: bigint;
  commission: bigint;
  at: Date;
  walletAccountId?: string;
}

export async function insertPurchasePosting(
  tx: Writer,
  {
    journalId,
    buyer,
    supplier,
    gross,
    commission,
    at,
    walletAccountId = id('ACC'),
  }: PurchasePosting,
): Promise<void> {
  const supplierAccountId = id('ACC');
  const commissionAccountId = id('ACC');
  await tx.$executeRaw`
    INSERT INTO pg_temp.ledger_account (id, organization_id, purpose, account_type, currency) VALUES
      (${walletAccountId}, ${buyer}, 'WALLET', 'LIABILITY', 'IRR'),
      (${supplierAccountId}, ${supplier}, 'WALLET', 'LIABILITY', 'IRR'),
      (${commissionAccountId}, ${PLATFORM_ORGANIZATION_ID}, 'COMMISSION_REVENUE', 'REVENUE', 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction,
      amount_minor, currency, posted_at) VALUES
      (${id('ENT')}, ${journalId}, ${walletAccountId}, ${buyer}, 'DEBIT', ${gross}, 'IRR', ${at}),
      (${id('ENT')}, ${journalId}, ${supplierAccountId}, ${supplier}, 'CREDIT', ${gross - commission}, 'IRR', ${at})
  `;
  if (commission > 0n) {
    await tx.$executeRaw`
      INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction,
        amount_minor, currency, posted_at)
      VALUES (${id('ENT')}, ${journalId}, ${commissionAccountId}, ${PLATFORM_ORGANIZATION_ID},
        'CREDIT', ${commission}, 'IRR', ${at})
    `;
  }
}
