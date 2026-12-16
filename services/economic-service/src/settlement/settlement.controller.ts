import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AllowService,
  RastaError,
  Roles,
  getContext,
  getOrganizationId,
  runUnscoped,
  zodPipe,
} from '@rasta/nest-common';

import { SettlementService, type SettlementResult } from './settlement.service';
import { TransactionService, type ReplayTransaction } from '../transaction/transaction.service';
import { RewardService } from '../reward/reward.service';
import { PrismaService } from '../prisma/prisma.service';
import { matchesView } from '../shared/views';
import { IdempotencyStore } from '../shared/idempotency';
import { canonicalBodyPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { assertNotAuditor, canActFinanciallyFor } from '../access/access';
import { OrganizationHierarchy } from '../organization/organization-hierarchy';
import { settleTransactionSchema, type SettleTransactionDto } from '../transaction/dto';
import {
  settlementIdSchema,
  returnIdSchema,
  type ReturnReversal,
  listSettlementsQuerySchema,
  type ListSettlementsQuery,
} from './dto';
import { SERVICE_NAME } from '../config/env';

/**
 * The settlement API (docs/04 § 4.14, docs/10 § 10.10).
 *
 * ## Why settlement is its own endpoint
 *
 * Releasing money is a different decision from recording that it may be
 * released. `POST /v1/transactions/{id}/authorise-settlement` says the goods
 * arrived; this says pay for them. In an organization those are often two
 * people and always two moments, and collapsing them would make the product
 * document's "تأیید دریافت" control indistinguishable from the payment itself.
 *
 * ## What happens after the response
 *
 * The settlement itself is one ACID transaction and is complete when this
 * returns (ADR-031). The **reward evaluation is not part of it** — docs/10 §
 * 10.10 is explicit that a failed reward must leave the settlement valid, so
 * it runs afterwards, in its own transactions, and its failure is logged
 * rather than propagated. It is **not** retried: no durable retry exists for
 * this hook, unlike the reward consumer's redelivery (global audit L7-13).
 * Harmless today because no rule targets `SETTLEMENT_COMPLETED`; whoever
 * configures one must build that retry first.
 */
@ApiTags('settlements')
@Controller({ path: 'settlements', version: '1' })
export class SettlementController {
  private readonly logger = new Logger(SettlementController.name);

  constructor(
    private readonly settlements: SettlementService,
    private readonly transactions: TransactionService,
    private readonly rewards: RewardService,
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyStore,
    private readonly hierarchy: OrganizationHierarchy,
  ) {}

  @Post()
  @HttpCode(201)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service')
  @ApiOperation({
    summary: 'Settle an authorised transaction',
    description:
      'Releases escrow to the payee net of commission, recognises the commission as platform ' +
      'revenue, and closes the hold — in **one database transaction**, so a failure leaves ' +
      'nothing partially done and nothing to compensate. ' +
      'Refused for a DISPUTED transaction: an objection stops settlement completely and only ' +
      'a human decision reopens it. Refused for one that has not been authorised: settlement ' +
      'without confirmed receipt is impossible by construction, not by check. ' +
      'On failure the funds stay held — this platform never moves money automatically to ' +
      'compensate for a failure it has not diagnosed (docs/08 § 8.6). ' +
      'Refused with 422 NO_ACTIVE_RULE when no active commission rule covers the ' +
      'transaction’s business line and settlement fails closed (docs/24 Q-29): nothing moves, ' +
      'the refusal is recorded (SETTLEMENT_REFUSED), and the same settlement succeeds once a ' +
      'rule for the line — a 0% rule included (Q-08) — is in force. ' +
      'Requires an `Idempotency-Key`. Access is checked before key lookup and again ' +
      'before returning a stored response.',
  })
  async settle(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(settleTransactionSchema)) dto: SettleTransactionDto,
  ): Promise<ReturnType<typeof toSettlementView>> {
    assertNotAuditor();
    const key = requireIdempotencyKey(idempotencyKey);
    const actor = getContext().userId ?? SERVICE_NAME;

    // Even a conflict reveals key use. Check access before claiming the key.
    // Fresh settlements recheck payer authority and availability under the row lock.
    await this.authorizeSettlement(dto.transactionId);

    return this.idempotency.run<
      ReturnType<typeof toSettlementView>,
      SettlementResult & { settledBy: string }
    >(
      'POST /v1/settlements',
      key,
      dto,
      HttpStatus.CREATED,
      async (answer) => {
        // The response is stored with the settlement, in its transaction: a
        // failure after that commit replays it, never frees the key.
        const result = await this.settlements.settle(
          dto.transactionId,
          actor,
          answer.map(toSettlementView),
        );

        // Deliberately after the settlement's transaction has committed, and
        // deliberately not awaited into it. docs/10 § 10.10: a reward never rolls
        // a settlement back.
        await this.grantSettlementRewards(result.payeeOrganizationId, result.transactionId);
      },
      {
        bindResponse: { recordedActor: (evidence) => evidence.settledBy },
        mayReplay: async () =>
          this.settlements.replayEvidence(
            dto.transactionId,
            await this.authorizeSettlement(dto.transactionId),
          ),
        stored: (body, status, evidence) => {
          const expected = toSettlementView(evidence);
          if (status !== HttpStatus.CREATED || !matchesView(body, expected)) {
            throw RastaError.internal('Inconsistent settlement response');
          }
          return expected;
        },
      },
    );
  }

  /**
   * Whether the caller may settle this transaction: a party, entitled to commit
   * its payer — or, for another organization's, a system administrator, or a
   * union administrator for an organization within its union's subtree
   * (`canActFinanciallyFor`, docs/24 Q-136). Asked of a replay too, the same way.
   */
  private async authorizeSettlement(transactionId: string): Promise<ReplayTransaction> {
    const transaction = await this.transactions.get(transactionId);
    await canActFinanciallyFor('SETTLE', transaction.organizationId, this.hierarchy);
    this.settlements.assertSettlementEnabled(transaction.transactionType);
    return transaction;
  }

  /**
   * Reward evaluation triggered by a settlement.
   *
   * A no-op today: no rule in this platform is configured against a settlement,
   * because docs/10 § 10.8's list of point-earning behaviours does not include
   * "was paid" — and inventing one would be inventing an incentive the product
   * document does not describe. The hook exists so that when the steering group
   * defines one, it is a configuration row rather than a code change (ADR-023).
   *
   * Its failure is logged and swallowed, which is the whole reason it is here
   * rather than inside the settlement transaction — and it is not retried
   * (see the class comment).
   */
  private async grantSettlementRewards(
    payeeOrganizationId: string,
    transactionId: string,
  ): Promise<void> {
    try {
      await this.rewards.grantFor({
        organizationId: payeeOrganizationId,
        userId: getContext().userId ?? null,
        triggerEvent: 'SETTLEMENT_COMPLETED',
        sourceReference: transactionId,
        occurredAt: new Date(),
        payload: { transactionId },
      });
    } catch (error) {
      // Swallowed, not hidden. A settlement that has committed must not be
      // reported as failed because a reward rule threw.
      this.logger.error(
        `Settlement reward evaluation failed for ${transactionId}; not retried`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @AllowService('marketplace-service', 'contract-service')
  @ApiOperation({
    summary: 'Settlements this organization paid, or was paid',
    description:
      'Set `incoming=true` for the payee view. Cursor-paginated: `cursor` is the id of the last ' +
      'settlement of the previous page of the same view. One that is not a row of that view — ' +
      'unknown, another organization’s, or from the other view — is refused with 400 ' +
      'VALIDATION_FAILED, identically in every case.',
  })
  async list(@Query(zodPipe(listSettlementsQuerySchema)) query: ListSettlementsQuery) {
    assertNotAuditor();
    const rows = await this.settlements.list(getOrganizationId(), query);

    return {
      items: rows.map((row) => ({
        id: row.id,
        transactionId: row.transactionId,
        journalId: row.journalId,
        payerOrganizationId: row.payerOrganizationId,
        payeeOrganizationId: row.payeeOrganizationId,
        grossAmountMinor: row.grossAmountMinor.toString(),
        commissionAmountMinor: row.commissionAmountMinor.toString(),
        netAmountMinor: row.netAmountMinor.toString(),
        currency: row.currency,
        settledAt: row.settledAt.toISOString(),
      })),
    };
  }

  @Get(':id/returns/:returnRequestId')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Return-linked settlement reversal for the payer',
    description:
      'Simulated economic record only. Neither return eligibility nor a refund command. No proposed amounts or review details.',
  })
  returnReversal(
    @Param('id', zodPipe(settlementIdSchema)) id: string,
    @Param('returnRequestId', zodPipe(returnIdSchema)) returnRequestId: string,
  ): Promise<ReturnReversal> {
    assertNotAuditor();
    return this.settlements.returnReversal(getOrganizationId(), id, returnRequestId);
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'One settlement',
    description:
      'Visible to the organization that paid and to the one that was paid. Anyone else gets ' +
      '404, never 403.',
  })
  async get(@Param('id') id: string) {
    assertNotAuditor();
    const organizationId = getOrganizationId();

    // Read across the guard and then check explicitly, for the same reason as
    // the list above: a settlement names two organizations and both are
    // entitled to it, which a single-tenant filter cannot express.
    const row = await runUnscoped(
      'a settlement is visible to both the paying and the paid organization',
      () => this.prisma.client.settlement.findUnique({ where: { id } }),
    );

    // "Not found" covers both absent and belonging to someone else —
    // deliberately indistinguishable, so identifiers cannot be walked to map
    // who trades with whom (docs/09).
    if (
      !row ||
      (row.organizationId !== organizationId && row.payeeOrganizationId !== organizationId)
    ) {
      throw RastaError.notFound('Settlement', id);
    }
    return {
      id: row.id,
      transactionId: row.transactionId,
      journalId: row.journalId,
      payerOrganizationId: row.payerOrganizationId,
      payeeOrganizationId: row.payeeOrganizationId,
      grossAmountMinor: row.grossAmountMinor.toString(),
      commissionAmountMinor: row.commissionAmountMinor.toString(),
      netAmountMinor: row.netAmountMinor.toString(),
      currency: row.currency,
      settledAt: row.settledAt.toISOString(),
      settledBy: row.settledBy,
    };
  }
}

/** The settlement response, built inside the settlement's own transaction. */
function toSettlementView(result: SettlementResult) {
  return {
    settlementId: result.settlementId,
    transactionId: result.transactionId,
    journalId: result.journalId,
    grossAmountMinor: result.grossAmountMinor.toString(),
    commissionAmountMinor: result.commissionAmountMinor.toString(),
    netAmountMinor: result.netAmountMinor.toString(),
    currency: result.currency,
    /**
     * False means no active commission rule matched, so nothing was
     * charged. Reported explicitly because "zero because unconfigured" and
     * "zero because the rate is zero" are different facts (ADR-023): the
     * pilot's explicit 0% rule per line answers true with a zero commission
     * (docs/24 Q-08), and false is what a line-less transaction — or any, where
     * settlement does not fail closed (Q-29) — answers without a rule.
     */
    commissionRuleMatched: result.commissionMatched,
    /** The same fact by name, as the commission row records it (ADR-045 § 2). */
    commissionOutcome: result.commissionOutcome,
    businessLine: result.businessLine,
    settledAt: result.settledAt.toISOString(),
  };
}
