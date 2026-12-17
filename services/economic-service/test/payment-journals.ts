import type { Journal, LedgerAccount, LedgerEntry, PaymentIntent } from '../src/generated/prisma';

export const platformId = 'sample-platform';

type Leg = Pick<
  LedgerEntry,
  'organizationId' | 'accountId' | 'direction' | 'amountMinor' | 'currency'
> & {
  account: Pick<LedgerAccount, 'organizationId' | 'currency' | 'purpose' | 'accountType'>;
};

type Header = Pick<
  Journal,
  'id' | 'organizationId' | 'transactionId' | 'journalType' | 'reversesId' | 'reversalReason'
> & {
  reversedBy: { id: string } | null;
  _count: { entries: number };
  entries: Leg[];
};

export function paymentJournals(
  intent: Pick<
    PaymentIntent,
    'id' | 'organizationId' | 'transactionId' | 'amountMinor' | 'currency'
  >,
  accountId: string,
  journalId: string,
  reversalId: string,
): {
  journal: Header;
  reversal: Header;
  debit: Leg;
  walletCredit: Leg;
  walletDebit: Leg;
  clearingCredit: Leg;
} {
  const { organizationId, currency, amountMinor } = intent;
  const walletCredit: Leg = {
    organizationId,
    accountId,
    direction: 'CREDIT',
    amountMinor,
    currency,
    account: { organizationId, currency, purpose: 'WALLET', accountType: 'LIABILITY' },
  };
  const debit: Leg = {
    organizationId: platformId,
    accountId: 'sample-clearing',
    direction: 'DEBIT',
    amountMinor,
    currency,
    account: {
      organizationId: platformId,
      currency,
      purpose: 'PAYMENT_CLEARING',
      accountType: 'ASSET',
    },
  };
  const journal: Header = {
    id: journalId,
    organizationId,
    // Recovery may create the transaction after the test has set up the wallet.
    get transactionId(): string | null {
      return intent.transactionId;
    },
    journalType: 'WALLET_TOP_UP',
    reversesId: null,
    reversalReason: null,
    reversedBy: null,
    _count: { entries: 2 },
    entries: [debit, walletCredit],
  };
  const walletDebit: Leg = {
    ...walletCredit,
    account: { ...walletCredit.account },
    direction: 'DEBIT',
  };
  const clearingCredit: Leg = { ...debit, account: { ...debit.account }, direction: 'CREDIT' };
  const reversal: Header = {
    id: reversalId,
    organizationId,
    transactionId: intent.transactionId,
    journalType: 'REVERSAL',
    reversesId: journal.id,
    reversalReason: `Refund of payment ${intent.id}: sample refund`,
    reversedBy: null,
    _count: { entries: 2 },
    entries: [walletDebit, clearingCredit],
  };
  return { journal, reversal, debit, walletCredit, walletDebit, clearingCredit };
}
