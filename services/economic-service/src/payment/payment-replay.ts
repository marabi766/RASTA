import { z } from 'zod';
import { amountMinorSchema } from '@rasta/contracts';
import { getContext, RastaError } from '@rasta/nest-common';
import type { PaymentIntent, Wallet } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { hashRequestBody } from '../shared/idempotency';
import { formatMinor, parseMinor } from '../shared/money';
import { matchesView } from '../shared/views';
import { ECONOMIC_RECORDED_SOURCE_TYPES } from '../transaction/recorded-sources';
import { isConsistent, type Balances } from '../wallet/balances';
import { WALLET_BALANCE_LIMIT } from '../wallet/wallet.repository';
import type { TopUpDto } from './dto';
import { MOCK_DIRECTIVE_CODES, UNSUPPORTED } from './mock.provider';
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

// Only terminal declines (including legacy DECLINED) and compensated captures
// may be disclosed. Recovery and refund markers also live in failureReason.
const TERMINAL_FAILURE_REASONS: ReadonlySet<string> = new Set([
  ...MOCK_DIRECTIVE_CODES,
  UNSUPPORTED,
  'DECLINED',
  'CAPTURE_DECLINED',
  'CAPTURE_NOT_CREDITED',
  WALLET_BALANCE_LIMIT,
]);

export async function failedTopUpView(
  db: ExtendedPrismaClient,
  wallet: PaymentWallet,
  intent: PaymentIntent,
  provider: ProviderIdentity,
): Promise<TopUpResult> {
  const payment = terms(wallet, intent, provider);
  const { failureReason } = intent;
  if (
    intent.status !== 'FAILED' ||
    intent.transactionId !== null ||
    failureReason === null ||
    !TERMINAL_FAILURE_REASONS.has(failureReason)
  ) {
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

export async function captureTransactionId(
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

// Follow only owned records. No identifier from the stored body selects a row.
export async function captureEvidence(
  db: ExtendedPrismaClient,
  wallet: Pick<Wallet, 'ledgerAccountId'>,
  intent: PaymentIntent,
): Promise<{
  transactionId: string;
  journalId: string;
  leg: Pick<PaymentIntent, 'organizationId' | 'amountMinor' | 'currency'> & { accountId: string };
}> {
  const { organizationId, amountMinor, currency } = intent;
  const transactionId = await captureTransactionId(db, intent);
  const leg = { organizationId, accountId: wallet.ledgerAccountId, amountMinor, currency };
  const journal = await db.journal.findFirst({
    where: {
      organizationId,
      transactionId,
      journalType: 'WALLET_TOP_UP',
      reversesId: null,
      entries: { some: { ...leg, direction: 'CREDIT' } },
    },
    select: { id: true },
  });
  if (!journal) throw invalid();
  return { transactionId, journalId: journal.id, leg };
}

export async function replayTopUp(
  db: ExtendedPrismaClient,
  wallet: Wallet,
  dto: TopUpDto,
  provider: ProviderIdentity,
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
  if (intent.status === 'FAILED') {
    const failure = await failedTopUpView(db, wallet, intent, provider);
    return () => failure;
  }
  // Refunds (including unresolved attempts) never rewrite a successful capture.
  if (intent.status !== 'CAPTURED' && intent.status !== 'REFUNDED') throw invalid();
  const payment = terms(wallet, intent, provider);
  const { transactionId, journalId } = await captureEvidence(db, wallet, intent);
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
): Promise<PaymentReplay<RefundResultView> | undefined> {
  const payment = terms(wallet, intent, provider);
  // Terminal refusals are projected separately by the store and have no reversal.
  if (!hasResponse) return undefined;
  if (intent.status !== 'REFUNDED' || !intent.refundedAt) throw invalid();
  const { transactionId, journalId, leg } = await captureEvidence(db, wallet, intent);
  const reversal = await db.journal.findFirst({
    where: {
      organizationId: intent.organizationId,
      transactionId,
      journalType: 'REVERSAL',
      reversesId: journalId,
      reversalReason: refundReason(intent.id, reason),
      entries: { some: { ...leg, direction: 'DEBIT' } },
    },
    select: { id: true },
  });
  if (!reversal) throw invalid();
  const { refundedAt } = intent;
  return (body, verified) => ({
    ...payment,
    reversalJournalId: reversal.id,
    refundedAt,
    balances: balances(body, verified),
  });
}
