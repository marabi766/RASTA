import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AllowService, RastaError, Roles, zodPipe } from '@rasta/nest-common';
import { refusesUnfencedOrderHold } from './recorded-sources';
import { TransactionService, type TransactionDetail } from './transaction.service';
import { IdempotencyStore, targeted, type TerminalRefusals } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { assertNotAuditor } from '../access/access';
import {
  matchesView,
  storedDisputeView,
  storedSettlementAuthorisationView,
  storedTerminalTransactionView,
  storedTransactionDetailView,
  toTransactionDetailView,
  toTransactionView,
  type TransactionRowLike,
} from '../shared/views';
import {
  cancelTransactionSchema,
  createTransactionSchema,
  disputeTransactionSchema,
  listTransactionsQuerySchema,
  refundTransactionSchema,
  resolveDisputeSchema,
  type CancelTransactionDto,
  type CreateTransactionDto,
  type DisputeTransactionDto,
  type ListTransactionsQuery,
  type RefundTransactionDto,
  type ResolveDisputeDto,
  type TransactionDetailView,
} from './dto';

const COMMAND_SELECTION =
  'Commands and replays return 403 FORBIDDEN if the deployment disables the transaction type or any recorded business line. ';

/**
 * The transaction API (docs/06 § 6.10).
 *
 * ## Why the lifecycle is four verbs rather than one PATCH
 *
 * `authorise`, `dispute`, `resolve-dispute` and `refund` are domain acts with
 * different authority behind them, not field updates. docs/06 § 6.10 asks for
 * explicit verbs precisely here: a `PATCH { "status": "SETTLED" }` would make
 * settling a transaction look like editing a record, and would put the state
 * machine's rules in the hands of whoever composed the body.
 *
 * Settlement itself is **not** here. It lives at `POST /v1/settlements`
 * (docs/04 § 4.14), because releasing money is a different decision from
 * recording that it may be released — often taken by a different person.
 *
 * ## Every unsafe route here requires an `Idempotency-Key`
 *
 * Including the four that move no money — `authorise-settlement`, `dispute`,
 * `resolve-dispute` and `cancel`. Two reasons, and the second is the one that
 * settled it:
 *
 *   - each is an **irreversible effect** in docs/06 § 6.8's sense: authorising
 *     settlement is what lets money move afterwards, and a dispute halts it
 *     indefinitely.
 *   - the gateway applies `requiresIdempotencyKey` to a whole prefix, because
 *     teaching it which verb under `transactions` moves money would put domain
 *     knowledge in the routing layer — the "hidden monolith" ADR-009 exists to
 *     prevent. So the service accepting a key on some routes and refusing it
 *     on others would make the gateway's rule wrong rather than coarse.
 *
 * Live verification found this: the gateway rejected `authorise-settlement`
 * for a missing key that this controller had no way to accept.
 *
 * ## Service callers
 *
 * `@AllowService('marketplace-service', 'contract-service')` on the paths
 * docs/08 § 8.6 calls as Saga Activities. That is the documented integration
 * for the order flow, and it is what lets the whole hold → settle → commission
 * → reward cycle be exercised today without marketplace-service existing
 * (ADR-032).
 */
@ApiTags('transactions')
@Controller({ path: 'transactions', version: '1' })
export class TransactionController {
  constructor(
    private readonly transactions: TransactionService,
    private readonly idempotency: IdempotencyStore,
  ) {}

  // ---- Reads ---------------------------------------------------------------

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service', 'procurement-service')
  @ApiOperation({
    summary: 'List transactions, newest first',
    description:
      'By default the transactions this organization owes. Set `includeIncoming=true` for the ' +
      'payee view — what it is owed. Filter by status, type, source type, source reference and an ' +
      '`occurredAt` window. Results and cursors require an enabled transaction type and, ' +
      'when present, an enabled business line.',
  })
  async list(@Query(zodPipe(listTransactionsQuerySchema)) query: ListTransactionsQuery) {
    assertNotAuditor();
    const result = await this.transactions.list({
      ...query,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
    return {
      items: result.items.map((row) => toTransactionView(row as TransactionRowLike)),
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    };
  }

  /** Before `:id`, which an older release answers this path with: a 404, so not capable. */
  @Get('capabilities')
  @Header('Cache-Control', 'no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service')
  @ApiOperation({
    summary: 'What this release proves about a transaction',
    description:
      '`heldProven`: every transaction view says whether HELD is proven. The order saga starts ' +
      'no order until this answers true (ADR-040). `orderHoldDeadlineRequired`: an `ORDER` ' +
      'hold without `holdNotAfter` is refused (D-150); the saga takes its order row as proof ' +
      'that no hold can land only while this answers true (FU-233). No tenant data.',
  })
  capabilities(): { heldProven: boolean; simulated: boolean; orderHoldDeadlineRequired: boolean } {
    return {
      heldProven: true,
      simulated: this.transactions.isSimulated(),
      orderHoldDeadlineRequired: refusesUnfencedOrderHold(),
    };
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service', 'procurement-service')
  @ApiOperation({
    summary: 'One transaction, with its legs, commission and settlement',
    description:
      'Visible to the payer, payee and authorized platform administrators. Unrelated tenants ' +
      'get 404. Authorized readers get 403 for a disabled transaction type or business ' +
      'line. The dispute fields describe the latest dispute: ' +
      'who raised it and why, and who resolved it, when and how. `resolvedDisputeId` names ' +
      'the dispute that resolution decided: equal to `disputeId`, it is the latest dispute’s; ' +
      'different, an earlier one’s. Null on a transaction resolved before it was kept and not ' +
      'attributable for certain — there the record does not say which dispute the resolution ' +
      'decided, and the instants do not either: a re-dispute can be dated before a resolution ' +
      'it waited behind. A transaction resolved before the resolution had a field of its own ' +
      'holds the resolution text in `disputeReason`, with `disputeResolution` null and ' +
      '`disputeResolvedAt` set (docs/23 D-060).',
  })
  async get(@Param('id') id: string) {
    const transaction = await this.transactions.get(id);
    return detailView(transaction);
  }

  // ---- Writes --------------------------------------------------------------

  @Post()
  @HttpCode(201)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service', 'procurement-service')
  @ApiOperation({
    summary: 'Record an obligation, optionally holding the funds for it',
    description:
      COMMAND_SELECTION +
      'Creation and creation replay for PROCUREMENT_ORDER are disabled (403 FORBIDDEN) ' +
      'pending verification of approved purchase order terms. Marketplace orders require ' +
      'parts, marketplace-service and an ORDER source with its order reference. ' +
      'With `holdFunds=true` the money is moved into escrow in the same transaction, so there ' +
      'is no window in which the obligation exists and the funds are still spendable. ' +
      'Refused with 422 INSUFFICIENT_BALANCE if the wallet cannot cover it — and the whole ' +
      'request rolls back, leaving no orphaned obligation. Requires an `Idempotency-Key`. ' +
      '`sourceType` `MAINTENANCE_REQUEST`, `PAYMENT_INTENT` and `STATEMENT` are refused to every ' +
      'caller, and `ORDER` to everyone but marketplace-service recording a `MARKETPLACE_ORDER` ' +
      '(400 VALIDATION_FAILED on `sourceType`). Where settlement fails closed without a ' +
      'commission rule (docs/24 Q-29, on outside development and test), `businessLine` is ' +
      'required — 422 BUSINESS_LINE_REQUIRED, nothing recorded — except for marketplace-service ' +
      'recording its own `ORDER` (docs/24 Q-130). With `holdNotAfter`, past that instant by this ' +
      "service's clock, 422 HOLD_DEADLINE_PASSED requires no transaction for this payer and key. " +
      'A retained success replays. If a transaction survives its receipt, a late request returns ' +
      '500 INTERNAL_ERROR and requires reconciliation. An `ORDER` without `holdNotAfter` gets ' +
      '422 HOLD_DEADLINE_REQUIRED with the key left free unless a stored answer replays.',
  })
  async create(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(createTransactionSchema)) dto: CreateTransactionDto,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    // Even a terminal refusal can replay without a transaction row.
    this.transactions.assertCanCreate(dto);
    const key = requireIdempotencyKey(idempotencyKey);

    return this.idempotency.run(
      'POST /v1/transactions',
      key,
      dto,
      HttpStatus.CREATED,
      (answer) => this.transactions.create({ ...dto, idempotencyKey: key }, answer.map(detailView)),
      {
        // A success must have a transaction. A deadline refusal must have none.
        mayReplay: async (stored) =>
          stored === undefined ? undefined : this.transactions.creationReplayEvidence(key, dto),
        bindResponse: {
          recordedActor: (row) => {
            if (!row) throw RastaError.internal('Missing transaction creation evidence');
            return row.createdBy;
          },
        },
        stored: storedCreationView,
        ...(dto.holdNotAfter === undefined
          ? {}
          : {
              terminalRefusals: CREATE_REFUSALS,
              notAfter: {
                at: new Date(dto.holdNotAfter),
                refusal: 'HOLD_DEADLINE_PASSED',
                verifyRefusal: (client) => this.transactions.assertNoCreationForKey(key, client),
              },
            }),
      },
    );
  }

  // A conflict reveals that a key exists. Check access before even looking it up,
  // then check again on replay. Fresh writes still authorize under the row lock.
  private async preauthorize(id: string, dto: DisputeTransactionDto | ResolveDisputeDto) {
    const command = 'reason' in dto ? 'DISPUTE' : 'RESOLVE_DISPUTE';
    await this.transactions.assertMayReplay(id, command);
    return {
      mayReplay: async (body: TransactionDetailView | undefined) => {
        const transaction = await this.transactions.disputeReplayEvidence(id, command);
        const actor = command === 'DISPUTE' ? body?.disputedBy : body?.disputeResolvedBy;
        if (typeof actor !== 'string' || !actor || transaction.id !== id) {
          throw RastaError.internal('Inconsistent dispute attribution');
        }
        return { transaction, actor };
      },
      bindResponse: { recordedActor: (evidence: DisputeEvidence) => evidence.actor },
      stored: (
        body: TransactionDetailView,
        status: number | null,
        evidence: DisputeEvidence,
        verified?: true,
      ) => storedDisputeView(body, status, evidence.transaction, dto, verified),
    };
  }

  @Post(':id/authorise-settlement')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service')
  @ApiOperation({
    summary: 'Confirm receipt — authorise the transaction to be settled',
    description:
      COMMAND_SELECTION +
      'The product document control: settlement happens after the user confirms receipt ' +
      '(docs/10 § 10.5). Separate from settlement itself, because confirming that goods ' +
      'arrived and releasing the money are two decisions, often by two people.',
  })
  async authorise(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    await this.transactions.assertMayReplay(id, 'AUTHORISE_SETTLEMENT');

    return this.idempotency.run(
      'POST /v1/transactions/:id/authorise-settlement',
      key,
      targeted(id),
      HttpStatus.OK,
      (answer) => this.transactions.authoriseSettlement(id, answer.map(detailView), key),
      {
        bindResponse: true,
        mayReplay: () => this.transactions.settlementReplayEvidence(id, key),
        stored: (body, status, transaction, verified) => {
          if (status !== HttpStatus.OK) {
            throw RastaError.internal('Unexpected settlement authorisation response status');
          }
          return storedSettlementAuthorisationView(body, transaction, verified);
        },
      },
    );
  }

  @Post(':id/dispute')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service')
  @ApiOperation({
    summary: 'Register an objection — settlement stops completely',
    description:
      COMMAND_SELECTION +
      'A registered objection halts settlement entirely and indefinitely (docs/10 § 10.5). ' +
      'There is no timeout that clears it and no automatic resolution: the state machine has ' +
      'no path from DISPUTED to SETTLED. A human resolves it, or the funds are refunded. ' +
      'A MARKETPLACE_ORDER transaction is disputed only through its order ' +
      '(`POST /v1/orders/{id}/disputes`), whose saga mirrors the dispute here as ' +
      'marketplace-service; anyone else is refused with 422 BUSINESS_RULE_VIOLATION ' +
      '(docs/24 Q-138).',
  })
  async dispute(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(disputeTransactionSchema)) dto: DisputeTransactionDto,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    const guards = await this.preauthorize(id, dto);

    return this.idempotency.run(
      'POST /v1/transactions/:id/dispute',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => this.transactions.dispute(id, dto, answer.map(detailView)),
      guards,
    );
  }

  @Post(':id/resolve-dispute')
  @HttpCode(200)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN')
  @AllowService('marketplace-service')
  @ApiOperation({
    summary: 'Resolve a dispute back to where its settlement authority stands',
    description:
      COMMAND_SELECTION +
      'Records who decided and what they decided, and lifts the dispute. It does not settle, ' +
      'and it does not authorise: the transaction returns to PENDING_SETTLEMENT when its ' +
      'settlement was authorised (or nothing was ever held), and to HELD when its funds are ' +
      'escrowed and no authorisation is recorded — an order’s obligation disputed before its ' +
      'buyer confirmed receipt waits for that receipt again (D-083). Releasing the money stays ' +
      'a separate, deliberate act. ' +
      'A retry with the retained key returns the original resolution, even after settlement, ' +
      'when the receipt or the recorded evidence for the named dispute proves that outcome. ' +
      'Reachable by marketplace-service, whose order saga mirrors a dispute onto the ' +
      'transaction and must be able to mirror the resolution back — otherwise a dispute ' +
      'decided in the supplier’s favour could never settle. The decision itself is still a ' +
      'platform-operator act: marketplace-service only reaches here after its own ' +
      '`assertDisputeResolver` has required a platform role of the person who decided. ' +
      'A MARKETPLACE_ORDER transaction is resolved only that way: anyone else is refused ' +
      'with 422 BUSINESS_RULE_VIOLATION (docs/24 Q-138). The resolution is kept in ' +
      '`disputeResolution`, beside the reason the dispute was raised for.',
  })
  async resolveDispute(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(resolveDisputeSchema)) dto: ResolveDisputeDto,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    const guards = await this.preauthorize(id, dto);

    return this.idempotency.run(
      'POST /v1/transactions/:id/resolve-dispute',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => this.transactions.resolveDispute(id, dto, answer.map(detailView)),
      guards,
    );
  }

  @Post(':id/refund')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service')
  @ApiOperation({
    summary: 'Return escrowed funds to the payer',
    description:
      COMMAND_SELECTION +
      'The cancellation branch of the hold cycle (docs/10 § 10.5). Posts a refund journal ' +
      'rather than reversing the hold: the hold really happened and was then cancelled, and an ' +
      'auditor needs to be able to tell those apart. Requires an `Idempotency-Key`. ' +
      'Never available to the payer, from any state (403): a payer that could refund its own ' +
      'escrow could step around the dispute resolution. Available to a system administrator, ' +
      'to a union administrator for a payer within its union’s subtree (docs/24 Q-136), to ' +
      'marketplace-service as its order saga, and to the payee’s financial administrator — ' +
      'except while DISPUTED, which needs one of the first two (docs/24 Q-62). A caller that ' +
      'is not a party gets 404. An approved contract statement’s obligation ' +
      '(`sourceType = STATEMENT`) is never refunded, by anyone (422, docs/24 Q-97).',
  })
  async refund(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(refundTransactionSchema)) dto: RefundTransactionDto,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    await this.transactions.assertMayReplay(id, 'REFUND');

    return this.idempotency.run(
      'POST /v1/transactions/:id/refund',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => this.transactions.refund(id, dto.reason, answer.map(detailView)),
      {
        mayReplay: () => this.transactions.terminalReplayEvidence(id, 'REFUND', dto.reason),
        bindResponse: { recordedActor: (evidence) => evidence.actor },
        stored: (body, status, evidence, verified) =>
          storedTerminalTransactionView(body, status, evidence.transaction, verified),
      },
    );
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service')
  @ApiOperation({
    summary: 'Abandon a transaction nothing has moved against',
    description:
      COMMAND_SELECTION +
      'Only from CREATED. Once funds are held the correct act is a refund, which returns them ' +
      'explicitly rather than leaving them in escrow behind a cancelled obligation. An ' +
      'approved contract statement’s obligation (`sourceType = STATEMENT`) is never ' +
      'cancelled, by anyone (422, docs/24 Q-97).',
  })
  async cancel(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(cancelTransactionSchema)) dto: CancelTransactionDto,
  ): Promise<TransactionDetailView> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    await this.transactions.assertMayReplay(id, 'CANCEL');

    return this.idempotency.run(
      'POST /v1/transactions/:id/cancel',
      key,
      targeted(id, dto),
      HttpStatus.OK,
      (answer) => this.transactions.cancel(id, dto.reason, answer.map(detailView)),
      {
        mayReplay: () => this.transactions.terminalReplayEvidence(id, 'CANCEL', dto.reason),
        bindResponse: { recordedActor: (evidence) => evidence.actor },
        stored: (body, status, evidence, verified) =>
          storedTerminalTransactionView(body, status, evidence.transaction, verified),
      },
    );
  }
}

interface DisputeEvidence {
  transaction: Awaited<ReturnType<TransactionService['disputeReplayEvidence']>>;
  actor: string;
}

function detailRow(transaction: TransactionDetail): Parameters<typeof toTransactionDetailView>[0] {
  // The service returns the full repository row but declares a narrower detail type.
  return transaction as TransactionDetail & Parameters<typeof toTransactionDetailView>[0];
}

/**
 * The response every transaction command answers with. Built by the service
 * inside the command's own transaction, from the row it wrote, and stored
 * there as the key's answer (`IdempotentAnswer`).
 */
function detailView(transaction: TransactionDetail): TransactionDetailView {
  return toTransactionDetailView(detailRow(transaction));
}

/** What a creation records as its key's answer. Everything else frees the key. */
const CREATE_REFUSALS: TerminalRefusals = {
  HOLD_DEADLINE_PASSED: {
    code: 'HOLD_DEADLINE_PASSED',
    message: 'The deadline for placing this hold has passed; nothing was recorded or held',
  },
};

/** Return only the public projection, including for keys predating receipt binding. */
function storedCreationView(
  stored: TransactionDetailView,
  status: number | null,
  row: TransactionRowLike | undefined,
  verified?: true,
): TransactionDetailView {
  const invalid = () => RastaError.internal('Inconsistent transaction creation receipt');
  if (status !== HttpStatus.CREATED || !row || !stored || typeof stored !== 'object') {
    throw invalid();
  }
  const legs = [{ role: 'PAYER', organizationId: row.organizationId }];
  if (row.counterpartyOrganizationId) {
    legs.push({ role: 'PAYEE', organizationId: row.counterpartyOrganizationId });
    // The database does not guarantee relation order.
    if (Array.isArray(stored.legs) && stored.legs[0]?.role === 'PAYEE') legs.reverse();
  }
  const expected = toTransactionDetailView({
    ...row,
    heldProven: row.status === 'HELD',
    legs: legs.map((leg) => ({
      ...leg,
      amountMinor: row.grossAmountMinor,
      currency: row.currency,
    })),
    settlementAuthorisedAt: null,
    disputeId: null,
    resolvedDisputeId: null,
    commission: null,
    settlement: null,
  });
  if (!matchesView(verified ? stored : storedTransactionDetailView(stored), expected)) {
    throw invalid();
  }
  return expected;
}
