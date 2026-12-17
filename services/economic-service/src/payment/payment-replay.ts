import { z } from 'zod';
import { amountMinorSchema } from '@rasta/contracts';
import { getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import type { PaymentIntent, Wallet } from '../generated/prisma';
import { PURPOSE_TYPE } from '../ledger/accounts';
import type { LedgerService } from '../ledger/ledger.service';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { hashRequestBody } from '../shared/idempotency';
import { formatMinor, parseMinor } from '../shared/money';
import { matchesView } from '../shared/views';
import { ECONOMIC_RECORDED_SOURCE_TYPES } from '../transaction/recorded-sources';
import { isConsistent, type Balances } from '../wallet/balances';
import { WALLET_BALANCE_LIMIT } from '../wallet/wallet.repository';
import type { TopUpDto } from './dto';
import {
  isMockReference,
  mockAuthorizationTerms,
  mockCaptureFailureCode,
  mockRefundTerms,
} from './mock.provider';
import { REFUND_MARKERS } from './payment-reconciliation.decision';
import type { RefundResultView, TopUpResult } from './payment.service';
import type { PaymentProvider } from './provider';

// Claims can expire, be purged or predate actor binding. Only the exact
// verified issuer/subject pair on the durable intent proves who may retry.
// The platform user id can change and cannot substitute for either field.
export function assertTopUpCreator(intent: PaymentIntent): void {
  const { authType, issuer, subject, userId } = getContext();
  if (
    authType !== 'USER' ||
    !userId?.trim() ||
    !issuer?.trim() ||
    !subject?.trim() ||
    intent.createdByIssuer !== issuer ||
    intent.createdBySubject !== subject
  ) {
    throw RastaError.idempotencyKeyReused();
  }
}

export function topUpRequestHash(
  walletId: string,
  amountMinor: bigint,
  currency: string,
  instrument?: string,
): string {
  return hashRequestBody({
    walletId,
    amountMinor: formatMinor(amountMinor),
    currency,
    instrument: instrument ?? null,
  });
}

export function refundReason(intentId: string, reason: string): string {
  return `Refund of payment ${intentId}: ${reason}`;
}

function invalid(): RastaError {
  return RastaError.internal('Inconsistent payment replay');
}

// The store authorizes the owned records before checking the response receipt.
// Defer reading the snapshot until the store supplies its verification result.
export type PaymentReplay<T> = (body: unknown, verified?: true) => T;

const minor = amountMinorSchema.transform((value) => BigInt(value));
const snapshot = z.object({
  balances: z.object({
    ledgerBalanceMinor: minor,
    pendingBalanceMinor: minor,
    availableBalanceMinor: minor,
  }),
});

function balances(body: unknown, verified?: true): Balances {
  // Neither the journal leg nor the current wallet proves all three historical
  // figures. Never infer them for an unbound legacy response.
  if (!verified) throw invalid();
  const result = snapshot.safeParse(body);
  if (!result.success || !isConsistent(result.data.balances)) throw invalid();
  return result.data.balances;
}

export function verifiedPaymentView<T>(
  body: unknown,
  status: number | null,
  expectedStatus: number,
  view: T | undefined,
): T {
  if (status !== expectedStatus || !view || !matchesView(body, view)) throw invalid();
  return view;
}

type PaymentWallet = Pick<Wallet, 'id' | 'organizationId' | 'currency'>;
type ProviderIdentity = Pick<PaymentProvider, 'name' | 'simulated'>;

// A receipt and its intent can agree on the wrong provider.
export function matchesPaymentProvider(intent: PaymentIntent, provider: ProviderIdentity): boolean {
  return intent.provider === provider.name && intent.simulated === provider.simulated;
}

export function matchesSimulatedProvider(
  intent: PaymentIntent,
  provider: ProviderIdentity,
): boolean {
  return intent.simulated === true && matchesPaymentProvider(intent, provider);
}

export function matchesPaymentWallet(intent: PaymentIntent, wallet: PaymentWallet): boolean {
  return (
    intent.organizationId === wallet.organizationId &&
    intent.walletId === wallet.id &&
    intent.currency === wallet.currency
  );
}

// Status and markers may advance while a provider call is in flight. Its
// answer can only be used for the same attempt and the same financial terms.
export function sameRefundTarget(row: PaymentIntent, expected: PaymentIntent): boolean {
  return isMockReference(row.id, row.providerReference) && samePaymentTarget(row, expected);
}

// An authorization decline has no provider reference on either row.
export function samePaymentTarget(row: PaymentIntent, expected: PaymentIntent): boolean {
  return (
    row.id === expected.id &&
    row.organizationId === expected.organizationId &&
    row.walletId === expected.walletId &&
    row.currency === expected.currency &&
    row.amountMinor === expected.amountMinor &&
    row.transactionId === expected.transactionId &&
    row.idempotencyKey === expected.idempotencyKey &&
    row.providerReference === expected.providerReference &&
    row.provider === expected.provider &&
    row.simulated === expected.simulated
  );
}

function terms(wallet: PaymentWallet, intent: PaymentIntent, provider: ProviderIdentity) {
  if (
    !matchesPaymentWallet(intent, wallet) ||
    intent.amountMinor <= 0n ||
    !matchesSimulatedProvider(intent, provider)
  ) {
    throw invalid();
  }
  return {
    paymentIntentId: intent.id,
    amountMinor: intent.amountMinor,
    currency: intent.currency,
    provider: intent.provider,
    simulated: intent.simulated,
  };
}

// A matching journal proves a posting, but the original instrument also
// determines whether the mock could have reached that stage at all.
export function assertTopUpOutcome(
  intent: PaymentIntent,
  authorization: ReturnType<typeof mockAuthorizationTerms>,
): void {
  if (!intent.id) throw invalid();
  const { status, failureReason, providerReference } = intent;
  if (status !== 'REFUNDED' && intent.refundedAt !== null) throw invalid();
  if (status === 'CREATED') {
    if (providerReference !== null || failureReason !== null) throw invalid();
    return;
  }

  // A declined authorization never persisted a reference. Every later
  // stage retains the exact one issued for this intent and instrument.
  if (authorization.failureCode !== undefined) {
    if (
      status !== 'FAILED' ||
      providerReference !== null ||
      failureReason !== authorization.failureCode
    )
      throw invalid();
    return;
  }
  if (providerReference !== authorization.providerReference) throw invalid();
  if (status === 'AUTHORIZED' && failureReason === null) return;

  const decline = mockCaptureFailureCode(providerReference);
  if (decline !== undefined) {
    if (status !== 'FAILED' || failureReason !== decline) throw invalid();
    return;
  }

  const refund = mockRefundTerms(providerReference);
  const canReturnFunds = !refund.hangs && refund.failureCode === undefined;
  const canDeclineRefund =
    !refund.hangs && (!refund.losesReply || refund.failureCode !== undefined);
  switch (status) {
    case 'FAILED':
      // A successful capture can fail locally only after compensation.
      if (
        !canReturnFunds ||
        (failureReason !== 'CAPTURE_NOT_CREDITED' && failureReason !== WALLET_BALANCE_LIMIT)
      )
        throw invalid();
      return;
    case 'REFUNDED':
      if (!canReturnFunds || failureReason !== null) throw invalid();
      return;
    case 'CAPTURED':
      if (failureReason !== null && !REFUND_MARKERS.has(failureReason)) throw invalid();
      if (failureReason === 'REFUNDED_NOT_REVERSED' && !canReturnFunds) throw invalid();
      if (failureReason === 'REFUND_DECLINED_RELEASE_PENDING' && !canDeclineRefund) throw invalid();
      return;
    case 'AUTHORIZED':
      // Recovery can credit only after a definitive refund decline.
      if (failureReason === 'CAPTURED_REFUND_UNKNOWN') return;
      if (failureReason !== 'CAPTURED_NOT_CREDITED' || !canDeclineRefund) throw invalid();
      return;
    default:
      throw invalid();
  }
}

export async function failedTopUpView(
  db: ExtendedPrismaClient,
  wallet: PaymentWallet,
  intent: PaymentIntent,
  provider: ProviderIdentity,
): Promise<TopUpResult> {
  const payment = terms(wallet, intent, provider);
  const { failureReason } = intent;
  if (intent.status !== 'FAILED' || intent.transactionId !== null || failureReason === null) {
    throw invalid();
  }
  // Even a malformed transaction naming this intent contradicts a decline.
  const transaction = await db.transaction.findFirst({
    where: {
      organizationId: intent.organizationId,
      sourceType: ECONOMIC_RECORDED_SOURCE_TYPES.PAYMENT_INTENT,
      sourceReference: intent.id,
    },
    select: { id: true },
  });
  if (transaction !== null) throw invalid();
  return {
    ...payment,
    status: 'FAILED',
    transactionId: null,
    journalId: null,
    balances: null,
    failureReason,
  };
}

async function captureTransactionId(
  db: ExtendedPrismaClient,
  intent: PaymentIntent,
): Promise<string> {
  const { organizationId, transactionId, amountMinor, currency } = intent;
  if (!transactionId) throw invalid();
  const transaction = await db.transaction.findFirst({
    where: {
      organizationId,
      id: transactionId,
      transactionType: 'WALLET_TOP_UP',
      status: 'SETTLED',
      sourceType: ECONOMIC_RECORDED_SOURCE_TYPES.PAYMENT_INTENT,
      sourceReference: intent.id,
      grossAmountMinor: amountMinor,
      netAmountMinor: amountMinor,
      commissionAmountMinor: 0n,
      currency,
    },
    select: { id: true },
  });
  if (transaction?.id !== transactionId) throw invalid();
  return transactionId;
}

type ClearingLedger = Pick<LedgerService, 'ownerOf'>;

// Follow only owned records. No identifier from the stored body selects a row.
export async function captureEvidence(
  db: ExtendedPrismaClient,
  wallet: PaymentWallet & Pick<Wallet, 'ledgerAccountId'>,
  intent: PaymentIntent,
  ledger: ClearingLedger,
  reason?: string,
): Promise<{ transactionId: string; journalId: string; reversalJournalId?: string }> {
  const { organizationId, amountMinor, currency } = intent;
  const refunded = intent.status === 'REFUNDED';
  if (
    organizationId !== getOrganizationId() ||
    !matchesPaymentWallet(intent, wallet) ||
    !wallet.ledgerAccountId ||
    amountMinor <= 0n ||
    (!refunded && intent.status !== 'CAPTURED') ||
    refunded !== Boolean(intent.refundedAt)
  )
    throw invalid();

  const transactionId = await captureTransactionId(db, intent);
  const platformId = ledger.ownerOf('PAYMENT_CLEARING', organizationId);
  const legCount = 2;
  const expectedCount = refunded ? 2 : 1;
  // Holds and releases share the transaction. Count candidate headers before
  // judging legs or links so a malformed duplicate cannot disappear in a filter.
  const journals = await db.journal.findMany({
    where: { organizationId, transactionId, journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] } },
    take: expectedCount + 1,
    select: {
      id: true,
      organizationId: true,
      transactionId: true,
      journalType: true,
      reversesId: true,
      reversalReason: true,
      reversedBy: { select: { id: true } },
      // Count even out-of-scope legs without reading their financial details.
      _count: { select: { entries: true } },
      entries: {
        where: { organizationId: { in: [organizationId, platformId] } },
        take: legCount,
        select: {
          organizationId: true,
          accountId: true,
          direction: true,
          amountMinor: true,
          currency: true,
          account: {
            select: { organizationId: true, currency: true, purpose: true, accountType: true },
          },
        },
      },
    },
  });
  const capture = journals.find((journal) => journal.journalType === 'WALLET_TOP_UP');
  if (
    journals.length !== expectedCount ||
    !capture?.id ||
    capture.reversesId !== null ||
    capture.reversalReason !== null
  )
    throw invalid();

  function clearingAccountId(
    journal: (typeof journals)[number],
    walletDirection: 'CREDIT' | 'DEBIT',
  ): string {
    if (
      journal.organizationId !== organizationId ||
      journal.transactionId !== transactionId ||
      journal._count.entries !== legCount ||
      journal.entries.length !== legCount ||
      !journal.entries.every(
        (leg) =>
          leg.amountMinor === amountMinor &&
          leg.currency === currency &&
          leg.account.organizationId === leg.organizationId &&
          leg.account.currency === currency &&
          leg.account.accountType === PURPOSE_TYPE[leg.account.purpose],
      )
    )
      throw invalid();
    const clearing = journal.entries.find(
      (leg) =>
        leg.direction === (walletDirection === 'CREDIT' ? 'DEBIT' : 'CREDIT') &&
        leg.organizationId === platformId &&
        leg.account.purpose === 'PAYMENT_CLEARING',
    );
    if (
      !clearing?.accountId ||
      clearing.accountId === wallet.ledgerAccountId ||
      !journal.entries.some(
        (leg) =>
          leg.direction === walletDirection &&
          leg.organizationId === organizationId &&
          leg.accountId === wallet.ledgerAccountId &&
          leg.account.purpose === 'WALLET',
      )
    )
      throw invalid();
    return clearing.accountId;
  }

  const clearingId = clearingAccountId(capture, 'CREDIT');
  const journalId = capture.id;
  if (!refunded) {
    if (capture.reversedBy !== null) throw invalid();
    return { transactionId, journalId };
  }

  // A historical capture receipt survives a refund only with its exact inverse.
  const reversal = journals.find((journal) => journal.journalType === 'REVERSAL');
  const prefix = refundReason(intent.id, '');
  if (
    !reversal?.id ||
    reversal.id === journalId ||
    capture.reversedBy?.id !== reversal.id ||
    reversal.reversesId !== journalId ||
    reversal.reversedBy !== null ||
    !reversal.reversalReason?.startsWith(prefix) ||
    !reversal.reversalReason.slice(prefix.length).trim() ||
    (reason !== undefined && reversal.reversalReason !== refundReason(intent.id, reason)) ||
    clearingAccountId(reversal, 'DEBIT') !== clearingId
  )
    throw invalid();
  return { transactionId, journalId, reversalJournalId: reversal.id };
}

export async function replayTopUp(
  db: ExtendedPrismaClient,
  wallet: Wallet,
  dto: TopUpDto,
  provider: ProviderIdentity,
  ledger: ClearingLedger,
): Promise<PaymentReplay<TopUpResult>> {
  const { idempotencyKey } = dto;
  const intent = await db.paymentIntent.findUnique({
    where: {
      organizationId_idempotencyKey: { organizationId: wallet.organizationId, idempotencyKey },
    },
  });
  if (!intent) throw invalid();
  assertTopUpCreator(intent);
  const amount = parseMinor(dto.amountMinor, 'amountMinor');
  if (
    intent.idempotencyKey !== idempotencyKey ||
    intent.amountMinor !== amount ||
    intent.requestHash !== topUpRequestHash(wallet.id, amount, wallet.currency, dto.instrument)
  ) {
    throw invalid();
  }
  assertTopUpOutcome(intent, mockAuthorizationTerms(intent.id, dto.instrument));
  if (intent.status === 'FAILED') {
    const failure = await failedTopUpView(db, wallet, intent, provider);
    return () => failure;
  }
  // Refunds (including unresolved attempts) never rewrite a successful capture.
  if (intent.status !== 'CAPTURED' && intent.status !== 'REFUNDED') throw invalid();
  const payment = terms(wallet, intent, provider);
  const { transactionId, journalId } = await captureEvidence(db, wallet, intent, ledger);
  return (body, verified) => ({
    ...payment,
    status: 'CAPTURED',
    transactionId,
    journalId,
    balances: balances(body, verified),
  });
}

export async function replayRefund(
  db: ExtendedPrismaClient,
  wallet: Wallet,
  intent: PaymentIntent,
  reason: string,
  provider: ProviderIdentity,
  hasResponse: boolean,
  ledger: ClearingLedger,
): Promise<PaymentReplay<RefundResultView> | undefined> {
  const payment = terms(wallet, intent, provider);
  // Terminal refusals are projected separately by the store and have no reversal.
  if (!hasResponse) return undefined;
  if (
    intent.status !== 'REFUNDED' ||
    !intent.refundedAt ||
    !isMockReference(intent.id, intent.providerReference)
  )
    throw invalid();
  const { reversalJournalId } = await captureEvidence(db, wallet, intent, ledger, reason);
  if (!reversalJournalId) throw invalid();
  const { refundedAt } = intent;
  return (body, verified) => ({
    ...payment,
    reversalJournalId,
    refundedAt,
    balances: balances(body, verified),
  });
}
