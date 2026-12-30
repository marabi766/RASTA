import { Inject, Injectable } from '@nestjs/common';
import { ulid } from 'ulid';
import { ERROR_CODES, ID_PREFIXES } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  assertTransactionRefundHold,
  HOLD_NOT_FUNDED,
  WalletService,
} from '../wallet/wallet.service';
import { WalletRepository, type LockedWallet } from '../wallet/wallet.repository';
import {
  TransactionRepository,
  type LockedTransaction,
  type SourceObligation,
  type TransactionFilter,
  type TransactionRow,
} from './transaction.repository';
import { nextStatus } from './state-machine';
import {
  ORDER_OBLIGATION_TYPE,
  assertMayDisputeDirectly,
  assertMayRefund,
  assertTransactionVisible,
  canActFinanciallyFor,
  reconfirmFinancialAuthority,
  recordFinancialCommand,
  type FinancialAuthority,
  type FinancialCommand,
  type RefundableTransaction,
} from '../access/access';
import { OrganizationHierarchy } from '../organization/organization-hierarchy';
import { formatMinor, parseMinor } from '../shared/money';
import { PURPOSE_TYPE } from '../ledger/accounts';
import { isUniqueViolation } from '../ledger/ledger.repository';
import { LedgerService } from '../ledger/ledger.service';
import { CommissionService } from '../commission/commission.service';
import { settlementTransactionEvidence } from '../settlement/settlement-evidence';
import { ECONOMIC_EVENTS } from '../events/events';
import { financialTransactionDuration, transactionsCreatedTotal } from '../observability/metrics';
import { canonicalText } from '../shared/canonical';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import { visibleHistoryDimensions } from '../config/province-profile';
import { ENV, PAYMENT_PROVIDER } from '../tokens';
import {
  assertOrderCommand,
  assertOrderSelection,
  assertTransactionLines,
  type OrderDimensions,
  type ProviderMode,
} from '../transaction/order-provider';
import type { IdempotentAnswer } from '../shared/idempotency';
import { databaseNow } from '../shared/database-clock';
import type {
  BusinessLine,
  Prisma,
  TransactionStatus,
  TransactionType,
  WalletHold,
} from '../generated/prisma';
import {
  BUSINESS_LINE_REQUIRED_MESSAGE,
  mayRecordSource,
  ORDER_SOURCE_TYPE,
  RECORDED_SOURCE_REFUSAL,
  mayRecordWithoutLine,
  refuseUnfencedOrderHold,
} from './recorded-sources';
import {
  STATEMENT_SOURCE_TYPE,
  type CreateTransactionDto,
  type DisputeTransactionDto,
  type ResolveDisputeDto,
} from './dto';

const GROUPED_ORDER_TYPE = 'PROCUREMENT_ORDER' satisfies TransactionType;

/**
 * Transactions — the obligations everything else in this service acts on.
 *
 * A transaction is a *record of what is owed*, and recording one moves no
 * money by itself. Money moves when funds are held against it, when it is
 * settled, or when a hold is refunded — each of which is a separate,
 * explicitly authorised act.
 *
 * That separation is what lets an approved maintenance repair be recorded even
 * when the payer's wallet is empty (ADR-032): the obligation exists, is
 * visible, and waits, rather than the event being dead-lettered and a person's
 * approval being lost.
 */
@Injectable()
export class TransactionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TransactionRepository,
    private readonly wallets: WalletService,
    private readonly walletRepository: WalletRepository,
    @Inject(ENV) private readonly env: EconomicEnv,
    private readonly ledger: LedgerService,
    private readonly commissions: CommissionService,
    private readonly hierarchy: OrganizationHierarchy,
    @Inject(PAYMENT_PROVIDER) private readonly provider: ProviderMode,
  ) {}

  isSimulated(): boolean {
    return this.provider.simulated === true;
  }

  // Recheck the same rules before consulting a retained key and before writing.
  assertCanCreate(dto: CreateTransactionDto): void {
    this.assertCreationEnabled(dto.transactionType, dto.businessLine ?? null);
    if (
      !mayRecordSource(getContext(), dto.sourceType, dto.transactionType) ||
      (dto.transactionType === ORDER_OBLIGATION_TYPE &&
        (dto.sourceType !== ORDER_SOURCE_TYPE || !dto.sourceReference))
    ) {
      throw RastaError.validation([
        { path: 'sourceType', code: 'custom', message: RECORDED_SOURCE_REFUSAL },
      ]);
    }
  }

  // Only the optional HTTP field may be normalized to null. Events must supply both dimensions.
  assertCreationEnabled(transactionType: string, businessLine: BusinessLine | null): void {
    // Neither a caller name nor a PO reference proves the owner's immutable approved terms.
    // Keep creation and its replays closed until those terms can be verified (ADR-061 § 4).
    if (transactionType === GROUPED_ORDER_TYPE) {
      throw RastaError.forbidden('Grouped purchase order origination is disabled');
    }
    this.assertProviderEnabled({ transactionType, businessLine });
  }

  private assertProviderEnabled(transaction: OrderDimensions): void {
    assertOrderCommand(transaction, this.provider, this.env.RASTA_PROVINCE_PROFILE);
  }

  // ==========================================================================
  // Creating
  // ==========================================================================

  /**
   * Records a transaction, optionally holding funds against it in the same
   * breath.
   *
   * `holdFunds` exists because that is what an order needs: `ORDER_CREATED`
   * has to reserve the money at the moment the obligation is created, and
   * splitting it into two calls would leave a window in which the obligation
   * exists and the money is still spendable (docs/10 § 10.5).
   *
   * Both happen in one transaction, so a hold that fails for insufficient
   * balance leaves no orphaned obligation behind.
   */
  async create(
    dto: CreateTransactionDto,
    answer?: IdempotentAnswer<TransactionDetail>,
  ): Promise<TransactionDetail> {
    const organizationId = getOrganizationId();
    this.assertCanCreate(dto);
    const actor = getContext().userId ?? SERVICE_NAME;
    const grossAmountMinor = parseMinor(dto.grossAmountMinor, 'grossAmountMinor');

    refuseUnfencedOrderHold(dto);
    if (dto.counterpartyOrganizationId === organizationId) {
      throw RastaError.businessRule('A transaction cannot have the same payer and payee');
    }
    if (dto.holdFunds && !dto.counterpartyOrganizationId) {
      throw RastaError.businessRule('Funds can only be held against a transaction with a payee');
    }
    // Failing closed at settlement (docs/24 Q-29) means nothing at all if
    // leaving the line out is enough to be charged nothing: a new obligation
    // names its line, but for the source flows `recorded-sources.ts` names,
    // identified by who verifiably records them (review of #364 round 1, F1).
    if (
      this.env.ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE &&
      dto.businessLine === undefined &&
      !mayRecordWithoutLine(getContext(), dto.sourceType, dto.transactionType)
    ) {
      throw new RastaError(ERROR_CODES.BUSINESS_LINE_REQUIRED, BUSINESS_LINE_REQUIRED_MESSAGE);
    }

    // Resolved *before* the transaction opens, and that placement is the fix
    // for a real defect the concurrency suite caught: `getOrOpen` opens its own
    // transaction when the wallet does not exist yet, and Prisma runs a nested
    // interactive transaction on a **different connection** — so the inner one
    // waits on locks the outer one holds, and the pair deadlocks until the
    // timeout. Anything that might open a transaction of its own has to happen
    // before the money-moving one begins.
    const payerWallet = dto.holdFunds ? await this.wallets.getOrOpen(dto.currency ?? 'IRR') : null;

    const stop = financialTransactionDuration.startTimer({
      service: SERVICE_NAME,
      operation: 'create-transaction',
    });

    try {
      const created = await this.prisma.transaction(async (tx) => {
        const id = `${ID_PREFIXES.transaction}_${ulid()}`;
        const occurredAt = dto.occurredAt ? new Date(dto.occurredAt) : new Date();
        const pricing = dto.counterpartyOrganizationId
          ? await this.commissions.pricingOf(tx, {
              organizationId: dto.counterpartyOrganizationId,
              transactionType: dto.transactionType,
              businessLine: dto.businessLine ?? null,
              occurredAt,
              grossAmountMinor,
              currency: dto.currency ?? 'IRR',
            })
          : UNPRICED;

        await this.repository.create(
          tx,
          {
            id,
            organizationId,
            counterpartyOrganizationId: dto.counterpartyOrganizationId ?? null,
            transactionType: dto.transactionType,
            businessLine: dto.businessLine ?? null,
            ...pricing,
            status: 'CREATED',
            grossAmountMinor,
            currency: dto.currency ?? 'IRR',
            occurredAt,
            sourceType: dto.sourceType ?? null,
            sourceReference: dto.sourceReference ?? null,
            idempotencyKey: dto.idempotencyKey ?? null,
            correlationId: getContext().correlationId,
            createdBy: actor,
          },
          this.legsFor(
            id,
            organizationId,
            dto.counterpartyOrganizationId ?? null,
            grossAmountMinor,
            dto.currency ?? 'IRR',
          ),
        );

        if (payerWallet) {
          const [locked] = await this.walletRepository.lock(tx, [payerWallet.id]);
          if (!locked) throw RastaError.internal('Wallet vanished while locking it');

          await this.wallets.placeHold(tx, {
            wallet: locked,
            amountMinor: grossAmountMinor,
            reference: id,
            referenceType: 'TRANSACTION',
            transactionId: id,
            placedBy: actor,
          });

          await this.repository.transition(
            tx,
            id,
            'CREATED',
            nextStatus(id, 'CREATED', 'HOLD_PLACED'),
          );
        }

        // One record of the creation, naming the status the row ends in: a
        // hold placed in the same breath is announced by its own FUNDS_HELD.
        await this.announce(
          tx,
          {
            id,
            organizationId,
            counterpartyOrganizationId: dto.counterpartyOrganizationId ?? null,
            transactionType: dto.transactionType,
            grossAmountMinor,
            currency: dto.currency ?? 'IRR',
          },
          {
            action: 'CREATE',
            from: null,
            to: payerWallet ? 'HELD' : 'CREATED',
            by: actor,
            at: new Date(),
          },
        );

        return this.answered(tx, id, answer);
      });

      transactionsCreatedTotal.inc({
        service: SERVICE_NAME,
        type: dto.transactionType,
        source: 'api',
      });

      return created;
    } catch (error) {
      throw await this.duplicateSourceOr(error, organizationId, dto);
    } finally {
      stop();
    }
  }

  /**
   * A second obligation for a source fact this payer already recorded is a
   * 409, not a 500.
   *
   * Different idempotency keys are different requests, so the idempotency
   * store cannot catch this; `ux_transaction_source_fact` does. Confirmed by
   * reading the row back rather than by parsing the driver's constraint name,
   * so another unique violation is never mislabelled as this one. Nothing is
   * said about the existing row beyond that it exists — the caller is its
   * payer and can list it by `sourceReference`.
   */
  private async duplicateSourceOr(
    error: unknown,
    organizationId: string,
    dto: CreateTransactionDto,
  ): Promise<unknown> {
    if (!isUniqueViolation(error) || !dto.sourceType || !dto.sourceReference) return error;
    const existing = await this.repository.findBySource(
      this.prisma.client,
      organizationId,
      dto.sourceType,
      dto.sourceReference,
    );
    if (!existing) return error;
    return new RastaError(
      'CONFLICT',
      'An obligation for this source is already recorded for this organization',
    );
  }

  /**
   * Records an obligation that arrived as an event, already authorised to
   * settle (ADR-032).
   *
   * Used by the `MAINTENANCE_APPROVED` consumer. No wallet is touched: the
   * work is done and the amount is owed, so refusing to record it because a
   * wallet is empty would lose a person's approval rather than protect
   * anything.
   *
   * Idempotent on `(organizationId, sourceType, sourceReference)` in addition
   * to `processed_event`, because a producer that re-emits the same approval
   * under a new event id would otherwise create a second obligation for one
   * repair. The read below is only the fast path: two such events processed
   * concurrently both miss it, and it is `ux_transaction_source_fact` that
   * decides. Both paths may reuse only an eligible row with the same terms.
   */
  async recordAuthorisedObligation(
    tx: ExtendedPrismaClient,
    input: {
      organizationId: string;
      counterpartyOrganizationId: string;
      transactionType: TransactionType;
      /**
       * Stated by the consumer that knows what the fact is (ADR-045 § 4), or
       * null where the line is an open question (docs/24 Q-130): priced then
       * by the type-only rules alone.
       */
      businessLine: BusinessLine | null;
      grossAmountMinor: bigint;
      currency: string;
      occurredAt: Date;
      sourceType: string;
      sourceReference: string;
      /**
       * The event that authorised it. Required: it, and the absent
       * Idempotency-Key, are how `ck_transaction_recorded_source` tells a row
       * recorded from an event from one written over HTTP.
       */
      causationId: string;
    },
  ): Promise<{ id: string; created: boolean }> {
    this.assertCreationEnabled(input.transactionType, input.businessLine);

    // A redelivery can have a new event id and the obligation may have
    // advanced since recording. Neither changes the authorised source fact.
    const replay = (stored: SourceObligation): { id: string; created: false } => {
      this.assertProviderEnabled(stored);
      if (
        stored.organizationId !== input.organizationId ||
        stored.sourceType !== input.sourceType ||
        stored.sourceReference !== input.sourceReference ||
        stored.transactionType !== input.transactionType ||
        stored.businessLine !== input.businessLine ||
        stored.counterpartyOrganizationId !== input.counterpartyOrganizationId ||
        stored.grossAmountMinor !== input.grossAmountMinor ||
        stored.currency !== input.currency ||
        stored.occurredAt.getTime() !== input.occurredAt.getTime()
      ) {
        throw new RastaError('CONFLICT', 'Inconsistent obligation for this source fact');
      }
      return { id: stored.id, created: false };
    };

    const existing = await this.repository.findBySource(
      tx,
      input.organizationId,
      input.sourceType,
      input.sourceReference,
    );
    if (existing) return replay(existing);

    const id = `${ID_PREFIXES.transaction}_${ulid()}`;
    // At the approval's own time, under the cutover: an approval given before
    // business lines priced anything is priced as it would have been then.
    const pricing = await this.commissions.pricingOf(tx, {
      organizationId: input.counterpartyOrganizationId,
      transactionType: input.transactionType,
      businessLine: input.businessLine,
      occurredAt: input.occurredAt,
      grossAmountMinor: input.grossAmountMinor,
      currency: input.currency,
    });

    const written = await this.repository.createForSource(
      tx,
      {
        id,
        organizationId: input.organizationId,
        counterpartyOrganizationId: input.counterpartyOrganizationId,
        transactionType: input.transactionType,
        businessLine: input.businessLine,
        ...pricing,
        // Straight to PENDING_SETTLEMENT: the authorising fact is the event
        // itself. The state machine permits this edge from CREATED, and the
        // row is written in its post-transition state rather than moved twice.
        status: 'PENDING_SETTLEMENT',
        grossAmountMinor: input.grossAmountMinor,
        currency: input.currency,
        occurredAt: input.occurredAt,
        sourceType: input.sourceType,
        sourceReference: input.sourceReference,
        correlationId: getContext().correlationId,
        causationId: input.causationId,
        createdBy: SERVICE_NAME,
      },
      this.legsFor(
        id,
        input.organizationId,
        input.counterpartyOrganizationId,
        input.grossAmountMinor,
        input.currency,
      ),
    );

    if (!written) {
      const winner = await this.repository.findBySource(
        tx,
        input.organizationId,
        input.sourceType,
        input.sourceReference,
      );
      if (!winner) {
        throw RastaError.internal('An obligation for this source fact conflicted and vanished');
      }
      return replay(winner);
    }

    await this.announce(
      tx,
      {
        id,
        organizationId: input.organizationId,
        counterpartyOrganizationId: input.counterpartyOrganizationId,
        transactionType: input.transactionType,
        grossAmountMinor: input.grossAmountMinor,
        currency: input.currency,
      },
      {
        action: 'RECORD_AUTHORISED_OBLIGATION',
        from: null,
        to: 'PENDING_SETTLEMENT',
        by: SERVICE_NAME,
        at: new Date(),
        causationId: input.causationId,
      },
    );

    return { id, created: true };
  }

  /**
   * The parties to a transaction and what each is owed.
   *
   * At creation both legs carry the gross: the rule is chosen now
   * (`pricing_*`), but the split is computed and posted at settlement, which
   * records it on the transaction and on the `commission` row.
   */
  private legsFor(
    transactionId: string,
    payerOrganizationId: string,
    payeeOrganizationId: string | null,
    grossAmountMinor: bigint,
    currency: string,
  ): Prisma.TransactionLegCreateManyInput[] {
    const legs: Prisma.TransactionLegCreateManyInput[] = [
      {
        id: `TXL_${ulid()}`,
        transactionId,
        organizationId: payerOrganizationId,
        role: 'PAYER',
        amountMinor: grossAmountMinor,
        currency,
      },
    ];
    if (payeeOrganizationId) {
      legs.push({
        id: `TXL_${ulid()}`,
        transactionId,
        organizationId: payeeOrganizationId,
        role: 'PAYEE',
        amountMinor: grossAmountMinor,
        currency,
      });
    }
    return legs;
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Authorises settlement — the "receipt confirmed" step (docs/10 § 10.5).
   *
   * Separated from settlement itself because they are two decisions by
   * potentially two different people: confirming that the goods arrived, and
   * releasing the money. Collapsing them would make the product document's
   * "تأیید دریافت" control indistinguishable from the payment.
   *
   * A service's authorisation also keeps which service asked and under which
   * `idempotencyKey`, on the row, for good. The stored answer expires; this
   * does not. It is how the order saga proves its own authorisation took
   * effect when its retry comes after that expiry and finds the transaction
   * DISPUTED — a state a dispute reaches from HELD too, with no authorisation
   * at all (docs/23 D-053). A person's key is their client's, and the row is
   * shown to the payee, so it is not kept.
   */
  async authoriseSettlement(
    transactionId: string,
    answer?: IdempotentAnswer<TransactionDetail>,
    idempotencyKey?: string,
  ): Promise<TransactionDetail> {
    const context = getContext();
    const actor = context.userId ?? SERVICE_NAME;
    // The signed caller, never a header (ADR-035).
    const service = context.authType === 'SERVICE' ? (context.callerService ?? null) : null;
    return this.move(
      transactionId,
      'AUTHORISE_SETTLEMENT',
      actor,
      (at) => ({
        settlementAuthorisedAt: at,
        settlementAuthorisedBy: actor,
        settlementAuthorisedService: service,
        settlementAuthorisationKey: service ? (idempotencyKey ?? null) : null,
      }),
      answer,
    );
  }

  /**
   * Registers an objection. **Settlement stops completely** (docs/10 § 10.5).
   *
   * There is no timeout that clears it and no automatic resolution: the state
   * machine has no edge from `DISPUTED` to `SETTLED`, only an explicit human
   * decision back to where its authority stands (`resolvedStatus`), or
   * `REFUNDED`.
   *
   * An order's obligation is disputed only by the order saga (docs/24 Q-138,
   * `assertMayDisputeDirectly`).
   */
  async dispute(
    transactionId: string,
    dto: DisputeTransactionDto,
    answer?: IdempotentAnswer<TransactionDetail>,
  ): Promise<TransactionDetail> {
    const actor = getContext().userId ?? SERVICE_NAME;
    return this.move(
      transactionId,
      'DISPUTE',
      actor,
      (at) => ({ disputedAt: at, disputedBy: actor, disputeReason: dto.reason }),
      answer,
    );
  }

  /**
   * Resolves a dispute — back to where the transaction's recorded authority
   * stands, never further (D-083, `resolvedStatus`): an authorised transaction
   * to the settlement queue, an escrowed one never authorised back to `HELD`.
   * A resolution lifts the objection; it is not the authorisation to settle,
   * which for an order's obligation is the buyer's confirmed receipt.
   *
   * With `dto.disputeId`, the decision is about that dispute and no other:
   * refused unless the transaction still holds it (Codex on #318 round 2, N1).
   * The order saga names the dispute its operator decided; without the name,
   * a dispute resolved here and replaced by another meanwhile was the one
   * decided, and the new one was cleared with it.
   *
   * A human decision, recorded with who made it. It does not settle — it only
   * unblocks, so that releasing the money remains a separate, deliberate act.
   *
   * The resolution goes in a column of its own. It used to be written over
   * `disputeReason`, so a resolved transaction no longer said what the dispute
   * had been about; rows resolved before migration
   * `20261016160000_transaction_dispute_resolution` still hold the resolution
   * there, with `disputeResolution` NULL (docs/23 D-060).
   */
  async resolveDispute(
    transactionId: string,
    dto: ResolveDisputeDto,
    answer?: IdempotentAnswer<TransactionDetail>,
  ): Promise<TransactionDetail> {
    const actor = getContext().userId ?? SERVICE_NAME;
    return this.move(
      transactionId,
      'RESOLVE_DISPUTE',
      actor,
      (at) => ({
        disputeResolvedAt: at,
        disputeResolvedBy: actor,
        disputeResolution: dto.resolution,
      }),
      answer,
      dto.disputeId,
    );
  }

  /**
   * Refunds a held transaction to the payer.
   *
   * Posts the refund journal and returns the escrowed funds, then moves the
   * transaction to `REFUNDED` — all in one transaction, so a refund that fails
   * halfway leaves the money exactly where it was.
   *
   * Who may ask is {@link assertMayRefund}: never the payer, and for a
   * disputed transaction only a platform decision or the order saga (docs/24
   * Q-62). Checked under the row lock, against the status the state machine is
   * about to read, so the two cannot disagree.
   */
  async refund(
    transactionId: string,
    reason: string,
    answer?: IdempotentAnswer<TransactionDetail>,
  ): Promise<TransactionDetail> {
    const actor = getContext().userId ?? SERVICE_NAME;
    const stop = financialTransactionDuration.startTimer({
      service: SERVICE_NAME,
      operation: 'refund',
    });

    try {
      const { detail, authority } = await this.prisma.transaction(async (tx) => {
        const transaction = await this.repository.lockForUpdate(tx, transactionId);
        if (!transaction || transaction.id !== transactionId) {
          throw RastaError.notFound('Transaction', transactionId);
        }
        const lockedRowAuthority = await this.authorizeAct(transaction, 'REFUND');

        const target = nextStatus(transactionId, transaction.status, 'REFUND');

        const { locked, hold } = await this.lockPayerHold(tx, transaction);

        // The wallet lock was the last lock this refund takes: ask the
        // hierarchy again, so a union administrator's authority is the one
        // confirmed after that wait, immediately before the refund journal
        // (docs/23 D-054; Codex on #314 round 3, F2).
        const authority = await reconfirmFinancialAuthority(lockedRowAuthority, this.hierarchy);

        if (hold) {
          // The refund journal is the payer's — it moves the payer's escrow back
          // into the payer's wallet — but the caller may be another party: the
          // payee, a platform administrator or the order saga. The journal
          // header is tenant-scoped (`LedgerRepository.createJournal`), so
          // without this crossing any refund not asked for by the payer itself
          // was refused as an implicit cross-tenant write and surfaced as a 500.
          // The authority to make it was decided above, under the row lock.
          const returned = await runUnscoped(
            'a refund posts the payer journal on the authority of another party to the transaction',
            () =>
              this.wallets.refundHold(tx, {
                wallet: locked,
                holdId: hold.id,
                referenceType: 'TRANSACTION',
                transactionId,
                grossAmountMinor: transaction.grossAmountMinor,
                note: reason,
                resolvedBy: actor,
              }),
          );
          if (!returned || returned.amountMinor !== transaction.grossAmountMinor) {
            throw RastaError.internal('The transaction hold was not refunded in full');
          }
        }

        const refundedAt = new Date();
        const moved = await this.repository.transition(
          tx,
          transactionId,
          transaction.status,
          target,
          { failureReason: reason, refundedAt, refundedBy: actor },
        );
        if (moved === 0) throw RastaError.optimisticLockFailed('Transaction', transactionId);

        await this.announce(tx, transaction, {
          action: 'REFUND',
          from: transaction.status,
          to: target,
          by: actor,
          at: refundedAt,
        });

        return { detail: await this.answered(tx, transactionId, answer), authority };
      });
      recordFinancialCommand(transactionId, authority);
      return detail;
    } finally {
      stop();
    }
  }

  /** Cancels a transaction nothing has moved against yet. */
  async cancel(
    transactionId: string,
    reason: string,
    answer?: IdempotentAnswer<TransactionDetail>,
  ): Promise<TransactionDetail> {
    const actor = getContext().userId ?? SERVICE_NAME;
    return this.move(
      transactionId,
      'CANCEL',
      actor,
      (at) => ({ failureReason: reason, cancelledAt: at, cancelledBy: actor }),
      answer,
    );
  }

  /** Both commands lock the transaction first, then its payer's wallet (ADR-031). */
  private async lockPayerHold(
    tx: ExtendedPrismaClient,
    transaction: LockedTransaction,
  ): Promise<{ locked: LockedWallet; hold: WalletHold | null }> {
    const transactionId = transaction.id;
    const wallet = await this.walletRepository.findByOrganizationUnscoped(
      tx,
      transaction.organizationId,
      transaction.currency,
    );
    if (!wallet) throw RastaError.notFound('Wallet', transaction.organizationId);

    const [locked] = await this.walletRepository.lock(tx, [wallet.id], transaction.organizationId);
    if (
      !locked ||
      locked.id !== wallet.id ||
      locked.organizationId !== transaction.organizationId ||
      locked.currency !== transaction.currency
    ) {
      throw RastaError.internal('The locked wallet does not match the transaction');
    }

    const hold = await this.walletRepository.findActiveHold(tx, {
      walletId: wallet.id,
      organizationId: transaction.organizationId,
      reference: transactionId,
      referenceType: 'TRANSACTION',
    });
    // A hold on another wallet cannot back this transaction.
    if (transaction.fundsHeld && !hold) {
      throw RastaError.businessRule('The held funds are not on this transaction’s wallet', {
        transactionId,
        walletId: wallet.id,
      });
    }
    if (hold) {
      assertTransactionRefundHold(hold, locked, transaction.id, transaction.grossAmountMinor);
    }
    return { locked, hold };
  }

  /**
   * One guarded state change, with no money movement.
   *
   * Under the row lock so that the read of the current status and the write of
   * the next one are one decision — and with `assertTransactionVisible` so
   * that a caller who is neither payer nor payee gets a 404 rather than
   * discovering the transaction exists. The actor and the instant go on the
   * row (through `extra`) and on the `TRANSACTION_STATUS_CHANGED` record, in
   * the same transaction as the move — and so does the answer, read from the
   * row the move wrote (see {@link answered}).
   *
   * The instant is the database clock's, read once the row lock is held
   * (`databaseNow`): two moves of one transaction are dated in the order the
   * lock let them happen, whichever host made each. It used to be the
   * caller's clock, read before the wait — a re-dispute that waited behind a
   * resolution was dated before it, and the resolution read as the new
   * dispute's (Codex on #322 round 4, finding 1). Which dispute a resolution
   * decided is now the database's record, `resolvedDisputeId`, not an
   * inference from these instants (docs/23 D-060).
   *
   * `heldDispute`, when given, is the dispute the transaction must hold for
   * the move to happen — read under the same lock, so it cannot be replaced
   * between the check and the write (see {@link resolveDispute}).
   */
  private async move(
    transactionId: string,
    event: 'AUTHORISE_SETTLEMENT' | 'DISPUTE' | 'RESOLVE_DISPUTE' | 'CANCEL',
    actor: string,
    extra: (at: Date) => Prisma.TransactionUncheckedUpdateManyInput,
    answer?: IdempotentAnswer<TransactionDetail>,
    heldDispute?: string,
  ): Promise<TransactionDetail> {
    const { detail, authority } = await this.prisma.transaction(async (tx) => {
      const transaction = await this.repository.lockForUpdate(tx, transactionId);
      if (!transaction || transaction.id !== transactionId) {
        throw RastaError.notFound('Transaction', transactionId);
      }
      // Check visibility and authority on the locked row before reading the payer's wallet.
      let authority = await this.authorizeAct(transaction, event);

      // A resolution goes where the transaction's recorded authority stands,
      // read with the lock above — never further (D-083, `resolvedStatus`).
      const target = nextStatus(transactionId, transaction.status, event, {
        settlementAuthorised: transaction.settlementAuthorised,
        fundsHeld: transaction.fundsHeld,
        settlementBarred: transaction.settlementBarred,
      });
      if (heldDispute !== undefined && transaction.disputeId !== heldDispute) {
        // Fixed words: the identities stay out of the envelope and the log.
        throw RastaError.invalidStateTransition(
          'Transaction',
          transaction.status,
          target,
          'The transaction no longer holds the dispute this decision is about',
        );
      }
      // CANCEL has no wallet movement. It must never strand an existing escrow.
      if (
        event === 'CANCEL' &&
        (transaction.fundsHeld !== false ||
          transaction.settlementBarred !== false ||
          !(await this.isUnfundedCancellation(tx, transaction)))
      ) {
        throw RastaError.businessRule('Only an unfunded transaction can be cancelled', {
          transactionId,
        });
      }
      // A never-held CREATED obligation needs no wallet. A missing hold must
      // not downgrade a HELD or previously escrowed transaction to that path.
      if (
        event === 'AUTHORISE_SETTLEMENT' &&
        (transaction.status === 'HELD' || transaction.fundsHeld || transaction.settlementBarred)
      ) {
        if (!transaction.fundsHeld)
          throw RastaError.businessRule(HOLD_NOT_FUNDED, { transactionId });
        const { hold } = await this.lockPayerHold(tx, transaction);
        if (!hold?.placedJournalId || !(await this.walletRepository.isHoldFunded(tx, hold.id))) {
          throw RastaError.businessRule(HOLD_NOT_FUNDED, { transactionId });
        }
        // The wallet lock can wait. Refresh delegated authority after it (docs/23 D-054).
        authority = await reconfirmFinancialAuthority(authority, this.hierarchy);
      }
      const at = await databaseNow(tx);
      const moved = await this.repository.transition(
        tx,
        transactionId,
        transaction.status,
        target,
        extra(at),
      );
      if (moved === 0) throw RastaError.optimisticLockFailed('Transaction', transactionId);

      await this.announce(tx, transaction, {
        action: event,
        from: transaction.status,
        to: target,
        by: actor,
        at,
      });

      return { detail: await this.answered(tx, transactionId, answer), authority };
    });
    recordFinancialCommand(transactionId, authority);
    return detail;
  }

  /**
   * Who may make one of the five transaction commands on this transaction, and
   * on what authority: a refund by its own rule (docs/24 Q-62), the other four
   * by {@link canActFinanciallyFor} — and both, for acting from another
   * organization, by that one rule of docs/24 Q-136. A non-party learns
   * nothing — `NOT_FOUND` first, always.
   *
   * A statement's obligation is never refunded or cancelled, by anyone
   * ({@link refuseStatementWithdrawal}): judged after visibility and before
   * any role, so every party gets the same refusal.
   *
   * An order's obligation is disputed and resolved only by the order saga
   * ({@link assertMayDisputeDirectly}, docs/24 Q-138): judged after the
   * authority to act at all, so a caller who could not act on the
   * transaction is refused exactly as before.
   */
  private async authorizeAct(
    transaction: ActedTransaction,
    command: TransactionCommand,
  ): Promise<FinancialAuthority> {
    assertTransactionVisible(transaction);
    refuseStatementWithdrawal(transaction, command);
    const authority =
      command === 'REFUND'
        ? await assertMayRefund(
            transaction,
            { payeeMayRefund: this.env.ECONOMIC_REFUND_BY_PAYEE_ENABLED },
            this.hierarchy,
          )
        : await canActFinanciallyFor(command, transaction.organizationId, this.hierarchy);
    if (command === 'DISPUTE' || command === 'RESOLVE_DISPUTE') {
      assertMayDisputeDirectly(transaction);
    }
    // A dispute can still freeze funds if simulation stops. Selection applies to every command.
    if (command === 'DISPUTE') {
      assertOrderSelection(transaction.transactionType, this.env.RASTA_PROVINCE_PROFILE);
      assertTransactionLines(transaction, this.env.RASTA_PROVINCE_PROFILE);
    } else {
      this.assertProviderEnabled(transaction);
    }
    return authority;
  }

  /**
   * The checks of {@link authorizeAct}, against the transaction as it is now,
   * without the command — the replay guard of an idempotent command on it
   * (review of #287, finding 1). A caller who could not make the command now
   * is refused exactly as that command would refuse them: a stored answer
   * shows the transaction, so it goes only to whom the transaction would.
   */
  async assertMayReplay(transactionId: string, act: TransactionAct): Promise<void> {
    await this.authorisedReplayTransaction(transactionId, act);
  }

  /** Authorise and project the same party-scoped record on a retained dispute key. */
  async disputeReplayEvidence(
    transactionId: string,
    command: 'DISPUTE' | 'RESOLVE_DISPUTE',
  ): Promise<ReplayTransaction & { heldProven: boolean; resolvedToPending: boolean }> {
    const transaction = await this.authorisedReplayTransaction(transactionId, command);
    const heldProven =
      transaction.status === 'HELD' &&
      (await this.repository.heldProven([transactionId])).has(transactionId);
    return {
      ...transaction,
      heldProven,
      resolvedToPending: command === 'RESOLVE_DISPUTE' && this.provesPendingResolution(transaction),
    };
  }

  /**
   * Without a bound receipt, SETTLED alone cannot tell HELD from PENDING_SETTLEMENT
   * (D-083). Require the recorded decision for this dispute, authority already in
   * force when it opened, and the matching settlement. Never infer identity from
   * the text or the clock, or assert historical proof of a hold from a release.
   */
  private provesPendingResolution(row: ReplayTransaction): boolean {
    const { settlement, settlementAuthorisedAt } = row;
    return (
      row.status === 'SETTLED' &&
      !!row.disputeId &&
      row.resolvedDisputeId === row.disputeId &&
      !!row.disputedAt &&
      !!row.disputeResolvedAt &&
      !!settlementAuthorisedAt &&
      !!row.settlementAuthorisedBy &&
      settlementAuthorisedAt < row.disputedAt &&
      row.disputedAt <= row.disputeResolvedAt &&
      (row.settlementAuthorisedService === null
        ? row.settlementAuthorisationKey === null
        : !!row.settlementAuthorisedService && !!row.settlementAuthorisationKey) &&
      !!row.settledAt &&
      row.disputeResolvedAt <= row.settledAt &&
      !!settlement &&
      settlementTransactionEvidence(settlement, row) !== null
    );
  }

  /** Even a settled or cancelled creation contradicts a "nothing held" answer. */
  async assertNoCreationForKey(key: string, client: ExtendedPrismaClient): Promise<void> {
    if ((await this.repository.findByIdempotencyKey(getOrganizationId(), key, client)) !== null) {
      throw RastaError.internal('Inconsistent transaction refusal evidence');
    }
  }

  /** Resolve the payer's creation independently of any ID in the cached answer. */
  async creationReplayEvidence(key: string, dto: CreateTransactionDto): Promise<TransactionRow> {
    const organizationId = getOrganizationId();
    this.assertCanCreate(dto);
    const row = await this.repository.findByIdempotencyKey(organizationId, key);
    const invalid = (): RastaError =>
      RastaError.internal('Inconsistent transaction creation evidence');
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.idempotencyKey !== key ||
      !row.createdBy ||
      row.transactionType !== dto.transactionType ||
      row.businessLine !== (dto.businessLine ?? null) ||
      row.sourceType !== (dto.sourceType ?? null) ||
      row.sourceReference !== (dto.sourceReference ?? null) ||
      row.counterpartyOrganizationId !== (dto.counterpartyOrganizationId ?? null) ||
      row.grossAmountMinor !== parseMinor(dto.grossAmountMinor, 'grossAmountMinor') ||
      row.currency !== (dto.currency ?? 'IRR') ||
      (dto.holdFunds &&
        (row.status === 'CREATED' || !row.counterpartyOrganizationId || !row.heldAt)) ||
      (dto.occurredAt !== undefined && row.occurredAt.getTime() !== Date.parse(dto.occurredAt))
    ) {
      throw invalid();
    }
    assertTransactionVisible(row);
    if (dto.holdFunds && !(await this.hasValidReplayFunding(row))) throw invalid();

    // Reconstruct the original snapshot. Settlement can change the amounts on
    // the legs, and a later dispute or refund must never appear in a 201.
    return {
      ...row,
      status: dto.holdFunds ? 'HELD' : 'CREATED',
      commissionAmountMinor: 0n,
      netAmountMinor: 0n,
      settledAt: null,
      disputedAt: null,
      disputedBy: null,
      disputeReason: null,
      disputeResolvedAt: null,
      disputeResolvedBy: null,
      disputeResolution: null,
      failureReason: null,
    };
  }

  /** Release and refund close the hold but preserve its original escrow posting. */
  private async hasValidReplayFunding(
    transaction: TransactionRow & { heldAt: Date | null },
  ): Promise<boolean> {
    const { id: transactionId, organizationId, currency, grossAmountMinor } = transaction;
    if (!transactionId || grossAmountMinor <= 0n) return false;
    const holds = await this.prisma.client.walletHold.findMany({
      where: {
        organizationId,
        wallet: { organizationId },
        reference: transactionId,
        referenceType: 'TRANSACTION',
      },
      take: 2,
      select: {
        id: true,
        organizationId: true,
        reference: true,
        referenceType: true,
        walletId: true,
        wallet: { select: { id: true, organizationId: true, currency: true } },
        amountMinor: true,
        currency: true,
        placedJournalId: true,
      },
    });
    // A never-escrowed authorisation can pay from spendable funds. A surviving
    // placement journal still proves escrow was attempted even if the hold is gone.
    if (transaction.heldAt === null && holds.length === 0) {
      const placement = await this.prisma.client.journal.findFirst({
        where: { organizationId, transactionId, journalType: 'FUNDS_HELD' },
        select: { id: true },
      });
      return placement === null;
    }
    const [hold] = holds;
    if (
      holds.length !== 1 ||
      !hold?.id ||
      hold.organizationId !== organizationId ||
      hold.reference !== transactionId ||
      hold.referenceType !== 'TRANSACTION' ||
      !hold.walletId ||
      hold.wallet?.id !== hold.walletId ||
      hold.wallet.organizationId !== organizationId ||
      hold.wallet.currency !== currency ||
      hold.amountMinor !== grossAmountMinor ||
      hold.currency !== currency ||
      !hold.placedJournalId
    )
      return false;
    return this.walletRepository.isHoldFunded(this.prisma.client, hold.id);
  }

  /**
   * Both callers hold the transaction lock. Even a resolved hold or an orphan
   * placement contradicts a cancellation, regardless of the current balance.
   */
  private async isUnfundedCancellation(
    tx: ExtendedPrismaClient,
    { id: transactionId, organizationId }: Pick<TransactionRow, 'id' | 'organizationId'>,
  ): Promise<boolean> {
    const [hold, placement] = await runUnscoped(
      'check only the authorised transaction payer for cancellation funding',
      () =>
        Promise.all([
          tx.walletHold.findFirst({
            where: {
              organizationId,
              wallet: { organizationId },
              reference: transactionId,
              referenceType: 'TRANSACTION',
            },
            select: { id: true },
          }),
          tx.journal.findFirst({
            where: { organizationId, transactionId, journalType: 'FUNDS_HELD' },
            select: { id: true },
          }),
        ]),
    );
    return hold === null && placement === null;
  }

  private async lockedCancellationReplay(
    transactionId: string,
    authorised: ReplayTransaction,
  ): Promise<ReplayTransaction> {
    const invalid = (): RastaError =>
      RastaError.internal('Inconsistent terminal transaction evidence');
    if (authorised.id !== transactionId) throw invalid();
    const { organizationId } = authorised;
    return this.prisma.transaction(async (tx) => {
      const [locked] = await runUnscoped(
        'lock the authorised payer transaction for replay',
        () =>
          tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "transaction"
           WHERE id = ${transactionId} AND organization_id = ${organizationId}
             AND NOT transaction_settlement_barred(id)
           FOR SHARE
        `,
      );
      if (locked?.id !== transactionId) throw invalid();
      // A concurrent command may have committed while we waited. Refresh the
      // terminal row and its children before trusting any part of the answer.
      const current = await runUnscoped('refresh the locked payer transaction for replay', () =>
        tx.transaction.findFirst({
          where: { id: transactionId, organizationId },
          include: { legs: true, commission: true, settlement: true },
        }),
      );
      if (!current || current.id !== transactionId || current.organizationId !== organizationId)
        throw invalid();
      await this.authorizeAct(current, 'CANCEL');
      if (
        current.status !== 'CANCELLED' ||
        current.heldAt !== null ||
        !(await this.isUnfundedCancellation(tx, current))
      )
        throw invalid();
      return current;
    });
  }

  /** Both outcomes are terminal. The authorised row still records the original command. */
  async terminalReplayEvidence(
    transactionId: string,
    command: 'REFUND' | 'CANCEL',
    reason: string,
  ): Promise<{ transaction: ReplayTransaction; actor: string }> {
    const authorised = await this.authorisedReplayTransaction(transactionId, command);
    const refund = command === 'REFUND';
    const transaction = refund
      ? authorised
      : await this.lockedCancellationReplay(transactionId, authorised);
    const actor = refund ? transaction.refundedBy : transaction.cancelledBy;
    const at = refund ? transaction.refundedAt : transaction.cancelledAt;
    const contradictory = refund
      ? transaction.cancelledAt || transaction.cancelledBy
      : transaction.refundedAt ||
        transaction.refundedBy ||
        transaction.settlementAuthorisedAt ||
        transaction.disputedAt;
    if (
      transaction.id !== transactionId ||
      transaction.status !== (refund ? 'REFUNDED' : 'CANCELLED') ||
      !actor ||
      !at ||
      contradictory ||
      canonicalText(transaction.failureReason) !== canonicalText(reason) ||
      transaction.settledAt ||
      transaction.settlement ||
      transaction.commission ||
      transaction.commissionAmountMinor !== 0n ||
      transaction.netAmountMinor !== 0n
    ) {
      throw RastaError.internal('Inconsistent terminal transaction evidence');
    }
    if (refund) await this.verifyRefundReplay(transaction, actor);
    return { transaction, actor };
  }

  private async verifyRefundReplay(transaction: ReplayTransaction, actor: string): Promise<void> {
    const { id: transactionId, organizationId, currency, grossAmountMinor } = transaction;
    const invalid = (): RastaError =>
      RastaError.internal('Inconsistent transaction refund evidence');
    const legCount = 2;
    // The authorised caller can be the payee or the order saga. Both records belong
    // to the payer. Read one past each expected count to catch ambiguous evidence.
    const [holds, journals] = await runUnscoped(
      'verify the authorised transaction’s payer hold and refund journal on replay',
      () =>
        Promise.all([
          this.prisma.client.walletHold.findMany({
            where: {
              organizationId,
              wallet: { organizationId },
              reference: transactionId,
              referenceType: 'TRANSACTION',
            },
            take: 2,
            select: {
              id: true,
              organizationId: true,
              reference: true,
              referenceType: true,
              walletId: true,
              wallet: { select: { id: true, organizationId: true, currency: true } },
              status: true,
              amountMinor: true,
              currency: true,
              resolvedJournalId: true,
              resolvedAt: true,
              resolvedBy: true,
              resolutionNote: true,
            },
          }),
          this.prisma.client.journal.findMany({
            where: { organizationId, transactionId, journalType: 'FUNDS_REFUNDED' },
            take: 2,
            select: {
              id: true,
              organizationId: true,
              transactionId: true,
              journalType: true,
              postedBy: true,
              postedAt: true,
              reversesId: true,
              reversedBy: { select: { id: true } },
              entries: {
                take: legCount + 1,
                select: {
                  organizationId: true,
                  direction: true,
                  amountMinor: true,
                  currency: true,
                  account: {
                    select: {
                      organizationId: true,
                      currency: true,
                      purpose: true,
                      accountType: true,
                    },
                  },
                },
              },
            },
          }),
        ]),
    );

    // A refund without escrow moves no funds. A resolved hold is no longer
    // ACTIVE, but heldAt survives the transition and rules out that shortcut.
    if (transaction.heldAt === null && holds.length === 0 && journals.length === 0) return;
    const [hold] = holds;
    const [journal] = journals;
    if (
      holds.length !== 1 ||
      !hold?.id ||
      hold.organizationId !== organizationId ||
      hold.reference !== transactionId ||
      hold.referenceType !== 'TRANSACTION' ||
      !hold.walletId ||
      hold.wallet?.id !== hold.walletId ||
      hold.wallet.organizationId !== organizationId ||
      hold.wallet.currency !== currency ||
      hold.status !== 'REFUNDED' ||
      grossAmountMinor <= 0n ||
      hold.amountMinor !== grossAmountMinor ||
      hold.currency !== currency ||
      !hold.resolvedJournalId ||
      !hold.resolvedAt ||
      hold.resolvedBy !== actor ||
      canonicalText(hold.resolutionNote) !== canonicalText(transaction.failureReason)
    )
      throw invalid();
    if (
      journals.length !== 1 ||
      journal?.id !== hold.resolvedJournalId ||
      journal.organizationId !== organizationId ||
      journal.transactionId !== transactionId ||
      journal.journalType !== 'FUNDS_REFUNDED' ||
      !journal.postedAt ||
      journal.postedBy !== actor ||
      journal.reversesId !== null ||
      journal.reversedBy !== null ||
      journal.entries?.length !== legCount
    )
      throw invalid();

    const hasLeg = (direction: 'DEBIT' | 'CREDIT', purpose: 'ESCROW' | 'WALLET'): boolean =>
      journal.entries.some(
        (entry) =>
          entry.direction === direction &&
          entry.organizationId === organizationId &&
          entry.currency === currency &&
          entry.amountMinor === grossAmountMinor &&
          entry.account?.purpose === purpose &&
          entry.account.accountType === PURPOSE_TYPE[purpose] &&
          entry.account.organizationId === organizationId &&
          entry.account.currency === currency,
      );
    if (!hasLeg('DEBIT', 'ESCROW') || !hasLeg('CREDIT', 'WALLET')) throw invalid();

    // The refund legs prove the return. Verify the original escrow deposit for this payer hold.
    if (!(await this.walletRepository.isHoldFunded(this.prisma.client, hold.id))) throw invalid();
  }

  /** Permanent evidence of the original confirmation, even after settlement or dispute (D-053). */
  async settlementReplayEvidence(transactionId: string, key: string): Promise<ReplayTransaction> {
    const transaction = await this.authorisedReplayTransaction(
      transactionId,
      'AUTHORISE_SETTLEMENT',
    );
    const context = getContext();
    const service = context.authType === 'SERVICE' ? context.callerService : null;
    if (
      transaction.id !== transactionId ||
      !transaction.settlementAuthorisedAt ||
      // The store binds issuer + subject. The displayed user id can change on token refresh.
      !transaction.settlementAuthorisedBy ||
      (context.authType === 'SERVICE' && !service) ||
      transaction.settlementAuthorisedService !== service ||
      transaction.settlementAuthorisationKey !== (service ? key : null) ||
      !(await runUnscoped(
        'verify the authorised transaction’s payer funding on settlement replay',
        () => this.hasValidReplayFunding(transaction),
      ))
    ) {
      throw RastaError.internal('Settlement authorisation evidence is inconsistent');
    }
    return transaction;
  }

  private async authorisedReplayTransaction(
    transactionId: string,
    act: TransactionAct,
  ): Promise<ReplayTransaction> {
    const transaction = await this.repository.findByIdForParty(transactionId);
    if (!transaction) throw RastaError.notFound('Transaction', transactionId);
    if (act === 'READ') {
      assertTransactionVisible(transaction);
      this.assertProviderEnabled(transaction);
    } else {
      await this.authorizeAct(transaction, act);
    }
    return transaction;
  }

  /**
   * The transaction as the command that just changed it leaves it, read in
   * that command's own transaction `tx` — and, for an idempotent request,
   * stored there as its key's answer.
   *
   * It used to be read after the commit, and that read was a failure point
   * after the effect: inside the idempotency store's work, a read that failed
   * released the key of a state change that had happened, and the same-key
   * retry was refused `INVALID_STATE_TRANSITION` against the state it had
   * itself moved (review of #283, finding 2). Read here, a failure rolls the
   * change back with it; once this commits, the key is COMPLETED.
   */
  private async answered(
    tx: ExtendedPrismaClient,
    transactionId: string,
    answer: IdempotentAnswer<TransactionDetail> | undefined,
  ): Promise<TransactionDetail> {
    const detail = await this.get(transactionId, tx);
    await answer?.respond(tx, detail);
    return detail;
  }

  /**
   * The audit record of one lifecycle step (`TRANSACTION_STATUS_CHANGED`,
   * AGENTS.md S-06), written into the outbox by the transaction that makes
   * the step, so the step and its record commit together or not at all
   * (ADR-021).
   */
  private announce(
    tx: ExtendedPrismaClient,
    transaction: {
      id: string;
      organizationId: string;
      counterpartyOrganizationId: string | null;
      transactionType: string;
      grossAmountMinor: bigint;
      currency: string;
    },
    change: {
      action: StatusChangeAction;
      from: TransactionStatus | null;
      to: TransactionStatus;
      by: string;
      at: Date;
      causationId?: string;
    },
  ): Promise<void> {
    return this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.TRANSACTION_STATUS_CHANGED,
      aggregateId: transaction.id,
      organizationId: transaction.organizationId,
      ...(change.causationId ? { causationId: change.causationId } : {}),
      payload: {
        transactionId: transaction.id,
        organizationId: transaction.organizationId,
        counterpartyOrganizationId: transaction.counterpartyOrganizationId,
        transactionType: transaction.transactionType,
        action: change.action,
        fromStatus: change.from,
        toStatus: change.to,
        grossAmountMinor: formatMinor(transaction.grossAmountMinor),
        currency: transaction.currency,
        changedBy: change.by,
        changedAt: change.at.toISOString(),
      },
    });
  }

  // ==========================================================================
  // Reads
  // ==========================================================================

  /**
   * One transaction, visible to its payer and its payee.
   *
   * Read unscoped and then checked explicitly, because a row that names two
   * organizations cannot be authorised by a tenant filter alone — the guard
   * would hide it from the payee, who is legitimately a party to it. The
   * explicit check refuses everyone else with a 404 (docs/09).
   */
  async get(
    id: string,
    client?: ExtendedPrismaClient,
  ): Promise<ReplayTransaction & { heldProven: boolean }> {
    const transaction = await this.repository.findByIdForParty(id, client);
    // Not logged: a settlement passes the client's body text here, and one that
    // names nothing is just that text (S-09). A path id is in the logged path.
    if (!transaction) throw RastaError.notFound('Transaction');
    assertTransactionVisible(transaction);
    if (transaction.transactionType !== 'WALLET_TOP_UP') {
      assertOrderSelection(transaction.transactionType, this.env.RASTA_PROVINCE_PROFILE);
    }
    assertTransactionLines(transaction, this.env.RASTA_PROVINCE_PROFILE);
    const proven =
      transaction.status === 'HELD' ? await this.repository.heldProven([id], client) : null;
    return { ...transaction, heldProven: proven?.has(id) === true };
  }

  /** Asked only of what reads as HELD: a page is at most 100, and no other status claims escrow. */
  async list(filter: TransactionFilter): Promise<{
    items: (TransactionRow & { heldProven: boolean })[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const dimensions = visibleHistoryDimensions(this.env.RASTA_PROVINCE_PROFILE);
    const page = await this.repository.list(getOrganizationId(), filter, dimensions);
    const heldIds = page.items.filter((row) => row.status === 'HELD').map((row) => row.id);
    const proven = heldIds.length ? await this.repository.heldProven(heldIds) : new Set<string>();
    return {
      ...page,
      items: page.items.map((row) => ({ ...row, heldProven: proven.has(row.id) })),
    };
  }
}

/**
 * A transaction without a payee — a top-up — attracts no commission and never
 * settles, so there is nothing to price.
 */
const UNPRICED = { pricingOutcome: null, pricingRuleId: null } as const;

/**
 * Refuses a refund or a cancellation of a contract statement's obligation —
 * to every caller, from every state (docs/24 Q-97, temporary decision of
 * 2026-10-17).
 *
 * Nothing was held for such an obligation, so either command moves no money
 * and only ends it: `REFUNDED` and `CANCELLED` are terminal, and a replay of
 * the approval finds the ended row and records nothing. The statement would
 * stay approved and never be paid — a waiver of an approved payable, where
 * ADR-068 § 6 (I3) corrects an approved statement only by a compensating
 * statement, never by withdrawing it (review of #329 round 1, finding 1).
 * Until a statement-specific policy exists, neither command applies.
 *
 * A dispute still does: it only freezes. `DISPUTED` leaves by
 * `RESOLVE_DISPUTE` back to `PENDING_SETTLEMENT`, or by `REFUND` — refused
 * here — so for this obligation it is a freeze a platform decision lifts.
 *
 * Fixed words, no identifiers (S-09).
 */
function refuseStatementWithdrawal(
  transaction: { sourceType: string | null },
  command: TransactionCommand,
): void {
  if (transaction.sourceType !== STATEMENT_SOURCE_TYPE) return;
  if (command !== 'REFUND' && command !== 'CANCEL') return;
  throw RastaError.businessRule(STATEMENT_WITHDRAWAL_REFUSED);
}

export const STATEMENT_WITHDRAWAL_REFUSED =
  "An approved statement's obligation is not refunded or cancelled; the statement is corrected only by a compensating statement";

/** What a caller asks to do to a transaction — see `TransactionService.authorizeAct`. */
export type TransactionAct = 'READ' | TransactionCommand;
export type ReplayTransaction = NonNullable<
  Awaited<ReturnType<TransactionRepository['findByIdForParty']>>
>;

/** The facts `authorizeAct` reads off a transaction. */
type ActedTransaction = RefundableTransaction &
  OrderDimensions & {
    sourceType: string | null;
  };

/** The five financial commands made on `/v1/transactions/:id` (settlement is its own resource). */
export type TransactionCommand = Exclude<FinancialCommand, 'SETTLE'>;

type StatusChangeAction =
  | 'CREATE'
  | 'RECORD_AUTHORISED_OBLIGATION'
  | 'AUTHORISE_SETTLEMENT'
  | 'DISPUTE'
  | 'RESOLVE_DISPUTE'
  | 'CANCEL'
  | 'REFUND';

export interface TransactionDetail {
  id: string;
  organizationId: string;
  counterpartyOrganizationId: string | null;
  transactionType: string;
  status: string;
  grossAmountMinor: bigint;
  commissionAmountMinor: bigint;
  netAmountMinor: bigint;
  currency: string;
  occurredAt: Date;
  sourceType: string | null;
  sourceReference: string | null;
  disputedAt: Date | null;
  disputedBy: string | null;
  disputeReason: string | null;
  disputeResolvedAt: Date | null;
  disputeResolvedBy: string | null;
  disputeResolution: string | null;
  settledAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
  createdBy: string;
  /** What `HELD` says, proven (`transaction_held_proven`). */
  heldProven: boolean;
  settlementAuthorisedAt: Date | null;
  settlementAuthorisedService: string | null;
  settlementAuthorisationKey: string | null;
  disputeId: string | null;
  resolvedDisputeId: string | null;
  legs: {
    id: string;
    organizationId: string;
    role: string;
    amountMinor: bigint;
    currency: string;
  }[];
  commission: { id: string; rateBasisPoints: number; amountMinor: bigint } | null;
  settlement: { id: string; journalId: string; settledAt: Date } | null;
}
