import type { Journal, LedgerAccount, LedgerEntry } from '../src/generated/prisma';

type Leg = Pick<
  LedgerEntry,
  'amountMinor' | 'currency' | 'accountId' | 'organizationId' | 'direction'
> & {
  account: Pick<LedgerAccount, 'organizationId' | 'currency' | 'purpose' | 'accountType'>;
};
type TopUpJournal = Pick<
  Journal,
  'organizationId' | 'id' | 'transactionId' | 'journalType' | 'reversesId' | 'reversalReason'
> & {
  reversedBy: null;
  _count: { entries: number };
  entries: readonly [Leg, Leg];
};

export const platformId = 'sample-platform';

export function topUpJournal(
  organizationId: string,
  accountId: string,
  transactionId: string,
  id: string,
): TopUpJournal {
  const value = { amountMinor: 2500n, currency: 'IRR' };
  const credit: Leg = {
    ...value,
    organizationId,
    accountId,
    direction: 'CREDIT',
    account: {
      organizationId,
      currency: value.currency,
      purpose: 'WALLET',
      accountType: 'LIABILITY',
    },
  };
  const debit: Leg = {
    ...value,
    organizationId: platformId,
    accountId: 'sample-clearing',
    direction: 'DEBIT',
    account: {
      organizationId: platformId,
      currency: value.currency,
      purpose: 'PAYMENT_CLEARING',
      accountType: 'ASSET',
    },
  };
  return {
    organizationId,
    id,
    transactionId,
    journalType: 'WALLET_TOP_UP',
    reversesId: null,
    reversalReason: null,
    reversedBy: null,
    _count: { entries: 2 },
    entries: [credit, debit] as const,
  };
}

export function refundJournal(
  source: TopUpJournal,
  id: string,
  reversalReason: string,
): TopUpJournal {
  const [credit, debit] = source.entries;
  return {
    ...source,
    id,
    journalType: 'REVERSAL',
    reversesId: source.id,
    reversalReason,
    entries: [
      { ...debit, direction: 'CREDIT' },
      { ...credit, direction: 'DEBIT' },
    ],
  };
}
