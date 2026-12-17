import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { RastaError, currentActor, getContext } from '@rasta/nest-common';
import { SealingError, generateSealingKeyPair } from '@rasta/sealing';
import type { DemandAggregation, Rfq } from '../generated/prisma';
import { ProcurementAccess, assertOwnedBy, type RfqCaller } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { DatabaseClock } from '../shared/clock';
import type { ClaimFence } from '../shared/idempotency';
import { isGuardRefusal, isUniqueViolationOf, type UniqueIndex } from '../shared/prisma-errors';
import { ruleRefusal } from '../shared/refusal';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { rfqCommandsTotal } from '../observability/metrics';
import { DemandRepository } from '../demand/demand.repository';
import type { CursorPage } from '../demand/dto';
import {
  criteriaDigest,
  type CancelRfqDto,
  type IssueRfqDto,
  type ListRfqsQuery,
  type RfqView,
} from './dto';
import { recordIssuer } from './issuer-proof';
import type { RfqKeyProvider, WrappedKey } from './key-provider';
import { assertFreshMemberships, OpeningMemberships } from './opening-memberships.client';
import { closeProof, projectRfqReplay, type BuyerCommand } from './replay';
import { RfqClose } from './rfq-close';
import { RfqRepository, type NewRfq, type RfqPageFilter } from './rfq.repository';
import {
  CLOSED_RFQ_STATES,
  INITIAL_RFQ_STATE,
  deadlinePassed,
  rfqTransition,
  type RfqStateName,
} from './rfq.state-machine';
import {
  assertFreshStanding,
  inviteeVerdictOf,
  withStandingAudit,
  type SupplierStandingSource,
} from './supplier-standing.client';
import { toRfqView } from './views';

/** How many invitees' standings are asked of supplier-service at once. */
export const STANDING_CONCURRENCY = 10;
const IDENTITY_SERVICE = 'identity-service';
const ISSUE_VERSION = 1;
type BuyerAction = 'list' | 'read' | 'close' | 'cancel' | 'issueReplay' | 'issue';

/** Buyer receipts omit actor IDs. Verify the persisted actor only after current access checks. */
function assertReplayActor(persisted: string | null, userId: string): void {
  if (persisted !== userId) throw RastaError.internal('RFQ response is inconsistent');
}

/** Check the issued row before its identity can scope any buyer-only reads. */
function assertIssuedRfq(row: Rfq | null, expected: NewRfq): asserts row is Rfq {
  const { key } = expected;
  if (
    !row ||
    row.id !== expected.id ||
    row.organizationId !== expected.organizationId ||
    row.aggregationId !== expected.aggregationId ||
    row.issuedBy !== expected.issuedBy ||
    row.issuedCorrelationId !== expected.issuedCorrelationId ||
    row.issuedAt?.getTime() !== expected.issuedAt.getTime() ||
    row.status !== INITIAL_RFQ_STATE ||
    row.version !== ISSUE_VERSION ||
    row.closedAt !== null ||
    row.closedBy !== null ||
    row.cancelledAt !== null ||
    row.cancelledBy !== null ||
    row.cancelReasonCode !== null ||
    row.cancelReason !== null ||
    row.productId !== expected.productId ||
    row.totalQuantity !== expected.totalQuantity ||
    row.procurementNature !== expected.procurementNature ||
    row.quotationClosingAt?.getTime() !== expected.quotationClosingAt.getTime() ||
    row.criteriaCount !== expected.criteria.length ||
    row.criteriaDigest !== expected.criteriaDigest ||
    row.invitationCount !== expected.invitedSupplierOrganizationIds.length ||
    row.keyId !== key.keyId ||
    row.publicKeyPem !== key.publicKeyPem ||
    row.kekId !== key.kekId ||
    !key.nonce.equals(row.wrapNonce) ||
    !key.ciphertext.equals(row.wrappedPrivateKey) ||
    !key.tag.equals(row.wrapTag)
  ) {
    throw RastaError.internal('RFQ issue is inconsistent');
  }
}

/**
 * RFQs: issued from a READY aggregation, closed at their deadline, cancelled (ADR-070 § 3, plan
 * PR 6).
 *
 * ## The issue: every remote read first, then one transaction
 *
 * Issuing is a human command (`docs/08` § 8.6 is overruled: nothing is issued automatically, ADR-043).
 * Before any lock and outside any transaction (ADR-070 § 7): the aggregation is read as the caller
 * saw it — missing, stale, not READY end here, before any remote call; each invited organization's
 * standing is asked of supplier-service, fail closed (503/504 when unavailable, and nothing is
 * written); the RFQ's sealing key pair is made and its private half wrapped (503 with no KEK). Then
 * one transaction: the locked aggregation must match the authorized buyer, window and frozen
 * demand. Recheck version and status and judge the deadline against the database clock after
 * the lock. Write the RFQ, its frozen criteria and invitations, the aggregation's READY → RFQ_ISSUED
 * and `RFQ_ISSUED` together.
 *
 * ## A version that moved is 409, whichever command won
 *
 * Every command that names a version — the issue (the aggregation's), the cancel (the RFQ's) —
 * judges `expectedVersion` before the status: a caller whose aggregation or RFQ another command
 * moved since it read it is told its view is stale (409 OPTIMISTIC_LOCK_FAILED), whichever command
 * won — not the rule the winner's state would break (the lesson of PR-348 r1 F1). A caller that
 * read the current version and still asks for a transition the lifecycle does not have is 422. The
 * close names no version, so it is never stale: one that finds the RFQ already closed answers it as
 * it is (idempotent), one that finds it cancelled is 422 RFQ_CANCELLED — the one interleaving
 * whose loser is not 409. The aggregation's and the RFQ's row locks serialise every pair of
 * commands, the close sweeper's included; should an issue ever race past them, the database's own
 * refusal of the loser is answered the same 409 ({@link isLostIssueRace}).
 */
@Injectable()
export class RfqService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: RfqRepository,
    private readonly demands: DemandRepository,
    private readonly access: ProcurementAccess,
    private readonly publisher: EventPublisher,
    private readonly clock: DatabaseClock,
    private readonly closing: RfqClose,
    @Inject(SUPPLIER_STANDING) private readonly standing: SupplierStandingSource,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: RfqKeyProvider,
    @Inject(ENV) private readonly env: ProcurementEnv,
    private readonly memberships: OpeningMemberships,
  ) {}

  private async ownedAggregation(id: string): Promise<DemandAggregation> {
    const organizationId = this.requireOrganization();
    const aggregation = await this.demands.findAggregation(id);
    if (!aggregation || aggregation.id !== id) throw RastaError.notFound('DemandAggregation', id);
    assertOwnedBy(aggregation, { organizationId }, 'DemandAggregation');
    return aggregation;
  }

  /** Authorize before a key conflict can disclose an earlier request. */
  async assertIssueVisible(id: string): Promise<void> {
    const aggregation = await this.ownedAggregation(id);
    await this.withBuyerAccess('issue', { aggregation }, async (caller, userId) => {
      const rfq = await this.linkedRfq(aggregation);
      if (rfq) {
        await this.verifyUnlockedAccess('issue', caller, userId, rfq);
        return;
      }

      const { asOf, check } = await this.verifyMemberships('issue', caller, userId, new Set());
      // Another request may have issued the RFQ during the identity lookup.
      const issued = await this.linkedRfq(await this.ownedAggregation(id));
      if (issued) check(await this.repository.bidderIds(issued));
      assertFreshMemberships(asOf, await this.clock.now(this.prisma.client), this.env);
    });
  }

  async issue(
    aggregationId: string,
    dto: IssueRfqDto,
    fence: ClaimFence<RfqView>,
  ): Promise<RfqView> {
    // Keep the authorized facts stable across the membership, standing and key-provider calls.
    const aggregation = { ...(await this.ownedAggregation(aggregationId)) };
    return this.withBuyerAccess('issue', { aggregation }, async (caller, userId) => {
      assertIssuable(aggregation, dto.expectedVersion);
      // A READY aggregation has no quotations. Invitees are not bidders (ADR-070 § 5).
      const { asOf } = await this.verifyMemberships('issue', caller, userId, new Set());
      return withStandingAudit('issue', aggregationId, () =>
        this.issueAuthorized(aggregation, dto, fence, {
          organizationId: caller.organizationId,
          userId,
          asOf,
        }),
      );
    });
  }

  private async issueAuthorized(
    authorized: Readonly<DemandAggregation>,
    dto: IssueRfqDto,
    fence: ClaimFence<RfqView>,
    acting: { organizationId: string; userId: string; asOf: string },
  ): Promise<RfqView> {
    const aggregationId = authorized.id;
    const correlationId = getContext().correlationId;
    const invitees = [...dto.invitedSupplierOrganizationIds];

    if (invitees.includes(acting.organizationId)) {
      throw ruleRefusal('The buyer is never invited to its own RFQ', 'rfqIssue', [
        'INVITEE_IS_BUYER',
      ]);
    }
    if (invitees.length > this.env.PROCUREMENT_RFQ_MAX_INVITEES) {
      throw ruleRefusal(
        'An RFQ invites at most PROCUREMENT_RFQ_MAX_INVITEES organizations',
        'rfqIssue',
        ['INVITEE_LIMIT_EXCEEDED'],
        { invitees: invitees.length, limit: this.env.PROCUREMENT_RFQ_MAX_INVITEES },
      );
    }

    // Outside any transaction, fail closed (ADR-070 § 7).
    const standingTimes = await this.assertInviteesEligible(invitees);

    const rfqId = newId(ID_PREFIX.rfq);
    const keyId = newId(ID_PREFIX.rfqKey);
    const key = await this.makeKey(rfqId, keyId);
    const quotationClosingAt = new Date(dto.quotationClosingAt);
    const digest = criteriaDigest(dto.criteria);

    let view: RfqView;
    try {
      view = await this.prisma.transaction(async (tx) => {
        await fence.hold(tx);

        const window = await this.demands.lockWindow(tx, acting.organizationId, aggregationId);
        if (!window || window.id !== aggregationId) {
          throw RastaError.notFound('DemandAggregation', aggregationId);
        }
        assertOwnedBy(window, acting, 'DemandAggregation');

        // Judge membership, standing and the deadline at the same instant after all waits.
        const now = await this.clock.now(tx);
        assertFreshMemberships(acting.asOf, now, this.env);
        assertIssuable(window, authorized.version);
        if (
          window.productId !== authorized.productId ||
          window.totalQuantity !== authorized.totalQuantity ||
          window.demandIdsSha256 !== authorized.demandIdsSha256
        ) {
          throw RastaError.internal('Inconsistent aggregation at RFQ issue');
        }
        for (const asOf of standingTimes) assertFreshStanding(asOf, now, this.env);
        if (quotationClosingAt.getTime() <= now.getTime()) {
          throw ruleRefusal(
            'The quotation deadline must be after the moment of the issue',
            'rfqIssue',
            ['QUOTATION_CLOSING_NOT_IN_FUTURE'],
            { aggregationId },
          );
        }

        const demand = {
          aggregationId,
          productId: authorized.productId,
          totalQuantity: Number(authorized.totalQuantity),
        };
        const issuance = {
          id: rfqId,
          organizationId: acting.organizationId,
          issuedAt: now,
          issuedBy: acting.userId,
        };
        const expected: NewRfq = {
          ...issuance,
          ...demand,
          procurementNature: dto.procurementNature,
          quotationClosingAt,
          criteria: dto.criteria,
          criteriaDigest: digest,
          invitedSupplierOrganizationIds: invitees,
          key: {
            keyId,
            publicKeyPem: key.publicKeyPem,
            kekId: key.wrapped.kekId,
            nonce: key.wrapped.nonce,
            ciphertext: key.wrapped.ciphertext,
            tag: key.wrapped.tag,
          },
          issuedCorrelationId: correlationId,
        };
        await this.repository.insertRfq(tx, {
          ...expected,
          // Keep the bytes used for read-back verification independent of the write.
          key: {
            ...expected.key,
            nonce: Buffer.from(expected.key.nonce),
            ciphertext: Buffer.from(expected.key.ciphertext),
            tag: Buffer.from(expected.key.tag),
          },
          issuedAt: new Date(expected.issuedAt),
          quotationClosingAt: new Date(expected.quotationClosingAt),
          invitedSupplierOrganizationIds: [...invitees],
        });
        await recordIssuer(tx, this.keys, { ...issuance, kekId: key.wrapped.kekId });
        await this.demands.issueRfq(tx, window, rfqId, now);

        const receipt = await this.issuedBuyerView(tx, expected);
        await this.publisher.enqueue(tx, {
          eventName: 'RFQ_ISSUED',
          aggregateId: rfqId,
          organizationId: acting.organizationId,
          occurredAt: now,
          payload: {
            rfqId,
            organizationId: acting.organizationId,
            ...demand,
            rfqVersion: ISSUE_VERSION,
            procurementNature: dto.procurementNature,
            quotationClosingAt: quotationClosingAt.toISOString(),
            invitedSupplierOrganizationIds: [...invitees],
            criteriaCount: dto.criteria.length,
            criteriaDigest: digest,
            keyId,
            issuedBy: acting.userId,
            issuedAt: now.toISOString(),
          },
        });

        assertFreshMemberships(acting.asOf, await this.clock.now(tx), this.env);
        return fence.complete(tx, receipt);
      });
    } catch (error) {
      if (isLostIssueRace(error)) {
        throw RastaError.optimisticLockFailed('DemandAggregation', aggregationId);
      }
      throw error;
    }
    rfqCommandsTotal.inc({ service: SERVICE_NAME, command: 'issue' });
    return view;
  }

  /**
   * PUBLISHED → CLOSED by a person of the buyer, at or after the deadline: the sweeper's command
   * (`RfqClose`). Idempotent: an RFQ already closed — CLOSED or any status only a close leads to —
   * answers as it is, with no second event. A cancelled one is final (422).
   */
  async close(id: string, key: string, fence: ClaimFence<RfqView>): Promise<RfqView> {
    const done = { closed: false };
    const view = await this.withCommandLock('close', id, fence, async (tx, rfq, actor) => {
      const { userId, now, asOf } = actor;
      let current = rfq;
      if (rfq.status === 'PUBLISHED') {
        if (!deadlinePassed(rfq.quotationClosingAt, now)) {
          throw ruleRefusal(
            'An RFQ is closed only at or after its quotation deadline',
            'rfqClose',
            ['QUOTATION_DEADLINE_NOT_REACHED'],
            { rfqId: id },
          );
        }
        current = await this.closing.close(tx, rfq, now, userId);
        done.closed = true;
      } else if (!CLOSED_RFQ_STATES.includes(rfq.status as RfqStateName)) {
        throw ruleRefusal('A cancelled RFQ is never closed', 'rfqClose', ['RFQ_CANCELLED'], {
          rfqId: id,
        });
      }
      const result = await this.lockedBuyerView(current, asOf, tx);
      return fence.complete(tx, result, closeProof(this.keys, key, userId, result));
    });
    if (done.closed) rfqCommandsTotal.inc({ service: SERVICE_NAME, command: 'close' });
    return view;
  }

  /**
   * Any status but AWARDED → CANCELLED, for a code from the configured closed list
   * (`PROCUREMENT_RFQ_CANCELLATION_CODES`) and an optional text (ADR-070 § 3, the planned
   * `CancelRfq`). The aggregation stays RFQ_ISSUED (Q-121 (4)): its requesters register new
   * demands. The text stays here; RFQ_CANCELLED carries the code.
   *
   * Once the RFQ is found to be the caller's (404/403 first): a code not on the list is 422 in any
   * state of the RFQ — it does not depend on what another command did — then the version (409),
   * then the transition (422).
   */
  async cancel(id: string, dto: CancelRfqDto, fence: ClaimFence<RfqView>): Promise<RfqView> {
    const view = await this.withCommandLock('cancel', id, fence, async (tx, rfq, actor) => {
      const { userId, now, asOf } = actor;
      if (!this.env.PROCUREMENT_RFQ_CANCELLATION_CODES.includes(dto.reasonCode)) {
        throw ruleRefusal(
          'This reason code is not one an RFQ may be cancelled for',
          'rfqCancellation',
          ['CANCELLATION_CODE_NOT_ALLOWED'],
        );
      }
      if (rfq.version !== dto.expectedVersion) throw RastaError.optimisticLockFailed('Rfq', id);
      const previousStatus = rfq.status as RfqStateName;
      if (rfqTransition(previousStatus, 'cancel') === null) {
        throw ruleRefusal('An AWARDED or CANCELLED RFQ is final', 'rfqCancellation', [
          'RFQ_NOT_CANCELLABLE',
        ]);
      }

      // Empty after trimming is no text at all.
      const cancelReason = dto.reason || null;
      const cancelled = await this.repository.moveRfq(tx, rfq, 'CANCELLED', {
        cancelledAt: now,
        cancelledBy: userId,
        cancelReasonCode: dto.reasonCode,
        cancelReason,
        updatedAt: now,
      });
      // Check the read-back before it can scope buyer reads or attest the cancellation.
      if (
        !cancelled ||
        cancelled.id !== rfq.id ||
        cancelled.organizationId !== rfq.organizationId ||
        cancelled.aggregationId !== rfq.aggregationId ||
        cancelled.status !== 'CANCELLED' ||
        cancelled.version !== rfq.version + 1 ||
        cancelled.cancelledBy !== userId ||
        !(cancelled.cancelledAt instanceof Date) ||
        cancelled.cancelledAt.getTime() !== now.getTime() ||
        cancelled.cancelReasonCode !== dto.reasonCode ||
        cancelled.cancelReason !== cancelReason
      ) {
        throw RastaError.internal('Persisted RFQ cancellation is inconsistent');
      }

      await this.publisher.enqueue(tx, {
        eventName: 'RFQ_CANCELLED',
        aggregateId: rfq.id,
        organizationId: rfq.organizationId,
        occurredAt: now,
        payload: {
          rfqId: rfq.id,
          organizationId: rfq.organizationId,
          aggregationId: rfq.aggregationId,
          rfqVersion: cancelled.version,
          previousStatus,
          reasonCode: dto.reasonCode,
          cancelledBy: userId,
          cancelledAt: now.toISOString(),
        },
      });
      return fence.complete(tx, await this.lockedBuyerView(cancelled, asOf, tx));
    });
    rfqCommandsTotal.inc({ service: SERVICE_NAME, command: 'cancel' });
    return view;
  }

  /**
   * One RFQ: its buyer's, by the buyer's read roles; or an RFQ that invites the caller's
   * organization, by its supplier roles. Anything else — an RFQ of a third organization, one that
   * does not invite the caller, one that does not exist — is the same 404.
   */
  async getRfq(id: string): Promise<RfqView> {
    this.requireOrganization();
    const own = await this.repository.findRfq(id);
    if (own) {
      if (own.id !== id) throw RastaError.notFound('Rfq', id);
      return this.withBuyerAccess('read', own, (caller, userId) =>
        this.unlockedBuyerView('read', caller, userId, own),
      );
    }
    const caller = this.access.assertRfqCaller();
    if (this.access.mayReadAsSupplier(caller)) {
      const invited = await this.repository.invitedRecord(caller.organizationId, id);
      if (invited) return toRfqView(invited, 'SUPPLIER');
    }
    throw RastaError.notFound('Rfq', id);
  }

  async listRfqs(query: ListRfqsQuery): Promise<CursorPage<RfqView>> {
    const filter = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    };
    if (query.side === 'SUPPLIER') {
      const acting = this.access.assertRfqSupplierReader();
      const rows = await this.repository.listInvited(acting.organizationId, filter);
      const shown = rows.slice(0, query.limit);
      const criteria = await this.repository.criteriaOf(shown, true);
      return page(rows, query.limit, (rfq) =>
        toRfqView({ rfq, criteria: criteria.get(rfq.id) ?? [] }, 'SUPPLIER'),
      );
    }
    return this.withBuyerAccess('list', undefined, async (acting, userId) => {
      this.access.assertProcurementEnabled();
      const rows = await this.repository.listRfqs(filter);
      assertBuyerPage(rows, acting, filter);
      const shown = rows.slice(0, query.limit);
      const recheck = await this.verifyUnlockedAccess('list', acting, userId, {
        organizationId: acting.organizationId,
        ids: shown.map((row) => row.id),
      });
      const [criteria, invitations] = await Promise.all([
        this.repository.criteriaOf(shown, false),
        this.repository.invitationsOf(shown),
      ]);
      await recheck();
      return page(rows, query.limit, (rfq) =>
        toRfqView(
          {
            rfq,
            criteria: criteria.get(rfq.id) ?? [],
            invitations: invitations.get(rfq.id) ?? [],
          },
          'BUYER',
        ),
      );
    });
  }

  private async linkedRfq(aggregation: DemandAggregation): Promise<Rfq | null> {
    if (!aggregation.rfqId && aggregation.status !== 'RFQ_ISSUED') return null;
    if (!aggregation.rfqId || aggregation.status !== 'RFQ_ISSUED')
      throw RastaError.internal('RFQ issue is inconsistent');
    const rfq = await this.repository.findRfq(aggregation.rfqId);
    if (!rfq) throw RastaError.notFound('Rfq', aggregation.rfqId);
    assertOwnedBy(rfq, aggregation, 'Rfq');
    if (rfq.id !== aggregation.rfqId || rfq.aggregationId !== aggregation.id)
      throw RastaError.internal('RFQ issue is inconsistent');
    return rfq;
  }

  /** Resolve the target from the buyer's aggregation after the claim wait, never from stored JSON. */
  async replayIssue(aggregationId: string, dto: IssueRfqDto, stored: unknown): Promise<RfqView> {
    const aggregation = await this.ownedAggregation(aggregationId);
    if (aggregation.version !== dto.expectedVersion + 1)
      throw RastaError.internal('RFQ issue is inconsistent');
    const rfq = await this.linkedRfq(aggregation);
    if (!rfq) throw RastaError.internal('RFQ issue is inconsistent');
    return this.withBuyerAccess('issueReplay', rfq, async (caller, userId) => {
      const view = await this.unlockedBuyerView('issueReplay', caller, userId, rfq);
      assertReplayActor(rfq.issuedBy, userId);
      return projectRfqReplay(view, { command: 'issue', dto }, stored);
    });
  }

  async replayCommand(rfqId: string, command: BuyerCommand, stored: unknown): Promise<RfqView> {
    return this.withCommandLock(
      command.command,
      rfqId,
      undefined,
      async (tx, rfq, { asOf, userId }) => {
        const view = await this.lockedBuyerView(rfq, asOf, tx);
        if (command.command === 'cancel') assertReplayActor(rfq.cancelledBy, userId);
        return projectRfqReplay(view, { ...command, keys: this.keys, userId }, stored);
      },
    );
  }

  private requireOrganization(): string {
    const { organizationId } = getContext();
    if (!organizationId) throw RastaError.forbidden('RFQ access requires an organization');
    return organizationId;
  }

  private async commandRfq(id: string): Promise<Rfq> {
    this.requireOrganization();
    const rfq = await this.repository.findRfq(id);
    if (!rfq || rfq.id !== id) throw RastaError.notFound('Rfq', id);
    return rfq;
  }

  /** Conflicting and in-flight keys can bypass both the command and replay callbacks. */
  async assertCommandVisible(id: string, action: 'close' | 'cancel'): Promise<void> {
    const rfq = await this.commandRfq(id);
    await this.withBuyerAccess(action, rfq, (caller, userId) =>
      this.verifyUnlockedAccess(action, caller, userId, rfq),
    );
  }

  private assertBuyerRole(caller: RfqCaller, action: BuyerAction): void {
    this.access.assertRfqBuyerRole(
      caller,
      action === 'read' || action === 'list' ? 'read' : 'command',
    );
  }

  /** Ownership precedes role checks. A denial must survive a rolled-back command (ADR-070 § 5). */
  private async withBuyerAccess<T>(
    action: BuyerAction,
    target: Rfq | { aggregation: DemandAggregation } | undefined,
    work: (caller: RfqCaller, userId: string) => Promise<T>,
  ): Promise<T> {
    const context = getContext();
    const organizationId = this.requireOrganization();
    if (target && !('aggregation' in target)) assertOwnedBy(target, { organizationId }, 'Rfq');
    try {
      this.access.assertProcurementEnabled();
      const caller = this.access.assertRfqCaller();
      this.assertBuyerRole(caller, action);
      const actor = currentActor({ requirePlatformUserId: true });
      return await work(caller, actor.userId);
    } catch (error) {
      // Issue also consults supplier standing and the key provider. Their outages are not access denials.
      if (
        error instanceof RastaError &&
        (error.status === 403 ||
          (error.status === 503 &&
            (action !== 'issue' || error.internalContext?.service === IDENTITY_SERVICE)))
      ) {
        const payload = {
          organizationId,
          actorId: context.userId ?? context.callerService,
          refusalCode: error.code,
        };
        await this.prisma.transaction(async (tx) => {
          const occurredAt = await this.clock.now(tx);
          if (target && 'aggregation' in target) {
            const aggregationId = target.aggregation.id;
            return this.publisher.enqueue(tx, {
              eventName: 'RFQ_ISSUE_DENIED',
              aggregateId: aggregationId,
              organizationId,
              occurredAt,
              payload: { ...payload, aggregationId },
            });
          }
          const rfq = target;
          if (!rfq) {
            return this.publisher.enqueue(tx, {
              eventName: 'RFQ_BUYER_LIST_DENIED',
              aggregateId: organizationId,
              organizationId,
              occurredAt,
              payload,
            });
          }
          return this.publisher.enqueue(tx, {
            eventName: action === 'cancel' ? 'RFQ_CANCELLATION_DENIED' : 'RFQ_BUYER_ACCESS_DENIED',
            aggregateId: rfq.id,
            organizationId,
            occurredAt,
            payload: {
              ...payload,
              rfqId: rfq.id,
              rfqVersion: rfq.version,
              ...(action === 'cancel' ? {} : { action }),
            },
          });
        });
      }
      throw error;
    }
  }

  /** Check both membership snapshots against every bidder, including withdrawn quotations. */
  private async verifyMemberships(
    action: BuyerAction,
    caller: RfqCaller,
    userId: string,
    bidders: Set<string>,
  ): Promise<{ asOf: string; check: (scope: Set<string>) => void }> {
    const organizations = new Set(getContext().organizationIds);
    const check = (scope: Set<string>): void => {
      if ([...organizations].some((org) => scope.has(org))) {
        throw new RastaError(ERROR_CODES.FORBIDDEN, 'Buyer RFQ access is not permitted', {
          details: [
            {
              path: action === 'cancel' ? 'rfqCancellation' : 'rfq',
              code: 'CONFLICT_OF_INTEREST',
              message: 'Conflict of interest',
            },
          ],
        });
      }
    };
    check(bidders);
    // Commands repeat this lookup after any claim wait and before acquiring locks (§ 7).
    const { memberships: live, asOf } = await this.memberships.read(userId).catch(() => {
      throw RastaError.upstreamUnavailable(IDENTITY_SERVICE);
    });
    assertFreshMemberships(asOf, await this.clock.now(this.prisma.client), this.env);
    for (const membership of live) organizations.add(membership.organizationId);
    check(bidders);
    const roles = live.find((m) => m.organizationId === caller.organizationId)?.roles ?? [];
    this.assertBuyerRole({ organizationId: caller.organizationId, roles }, action);
    return { asOf, check };
  }

  private async verifyUnlockedAccess(
    action: BuyerAction,
    caller: RfqCaller,
    userId: string,
    scope: Rfq | { organizationId: string; ids: string[] },
  ): Promise<() => Promise<void>> {
    const { asOf, check } = await this.verifyMemberships(
      action,
      caller,
      userId,
      await this.repository.bidderIds(scope),
    );
    // A first bid can arrive during identity verification or the private read. Reuse the
    // same tenant scope and both membership snapshots, checking freshness after each query.
    const recheck = async (): Promise<void> => {
      check(await this.repository.bidderIds(scope));
      assertFreshMemberships(asOf, await this.clock.now(this.prisma.client), this.env);
    };
    await recheck();
    return recheck;
  }

  private async unlockedBuyerView(
    action: 'read' | 'issueReplay',
    caller: RfqCaller,
    userId: string,
    rfq: Rfq,
  ): Promise<RfqView> {
    const recheck = await this.verifyUnlockedAccess(action, caller, userId, rfq);
    const record = await this.repository.buyerRecord(rfq, this.prisma.client);
    await recheck();
    return toRfqView(record, 'BUYER');
  }

  private async issuedBuyerView(tx: ExtendedPrismaClient, expected: NewRfq): Promise<RfqView> {
    const rfq = await this.repository.findRfq(expected.id, tx);
    assertIssuedRfq(rfq, expected);
    const record = await this.repository.buyerRecord(rfq, tx);
    assertIssuedRfq(record.rfq, expected);

    // The projection checks scoped rows, the recomputed criteria digest and invitation uniqueness.
    const receipt = toRfqView(record, 'BUYER');
    const invited = new Set(receipt.invitedSupplierOrganizationIds);
    const requested = expected.invitedSupplierOrganizationIds;
    if (invited.size !== requested.length || !requested.every((id) => invited.has(id))) {
      throw RastaError.internal('RFQ invitations are inconsistent');
    }
    return receipt;
  }

  /** The transaction excludes new bidders, but membership can still expire during the read. */
  private async lockedBuyerView(
    rfq: Rfq,
    asOf: string,
    tx: ExtendedPrismaClient,
  ): Promise<RfqView> {
    const record = await this.repository.buyerRecord(rfq, tx);
    assertFreshMemberships(asOf, await this.clock.now(tx), this.env);
    return toRfqView(record, 'BUYER');
  }

  private async withCommandLock<T>(
    action: 'close' | 'cancel',
    id: string,
    fence: ClaimFence<RfqView> | undefined,
    work: (
      tx: ExtendedPrismaClient,
      rfq: Rfq,
      actor: { userId: string; now: Date; asOf: string },
    ) => Promise<T>,
  ): Promise<T> {
    const rfq = await this.commandRfq(id);
    return this.withBuyerAccess(action, rfq, async (caller, userId) => {
      const { asOf, check } = await this.verifyMemberships(
        action,
        caller,
        userId,
        await this.repository.bidderIds(rfq),
      );
      return this.prisma.transaction(async (tx) => {
        await fence?.hold(tx);
        const locked = await this.lockOwnRfq(tx, caller, id);
        // Quotation writers take FOR SHARE on this RFQ. A new bidder may have arrived.
        check(await this.repository.bidderIds(locked, tx));
        const now = await this.clock.now(tx);
        assertFreshMemberships(asOf, now, this.env);
        return work(tx, locked, { userId, now, asOf });
      });
    });
  }

  /**
   * The RFQ of the caller's own organization, locked; then the caller's role in it. A supplier and
   * a third organization find nothing here — the same 404 as a missing id (ADR-070 § 3); another
   * role of the buyer is 403.
   */
  private async lockOwnRfq(tx: ExtendedPrismaClient, caller: RfqCaller, id: string) {
    const rfq = await this.repository.lockRfq(tx, caller.organizationId, id);
    if (!rfq || rfq.id !== id) throw RastaError.notFound('Rfq', id);
    assertOwnedBy(rfq, caller, 'Rfq');
    this.access.assertRfqBuyerRole(caller, 'command');
    return rfq;
  }

  /**
   * Every invitee's standing, asked of supplier-service now (ADR-070 § 3): an approved GOODS_SUPPLY
   * qualification and no open suspension. One that is not eligible refuses the whole issue (422);
   * one that cannot be asked refuses it as unavailable (503/504) — nobody is invited unconfirmed.
   */
  private async assertInviteesEligible(invitees: readonly string[]): Promise<Date[]> {
    const standingTimes: Date[] = [];
    let refused = 0;
    for (let start = 0; start < invitees.length; start += STANDING_CONCURRENCY) {
      const batch = invitees.slice(start, start + STANDING_CONCURRENCY);
      const standings = await Promise.all(batch.map((id) => this.standing.fetchStanding(id)));
      const now = await this.clock.now(this.prisma.client);
      for (const standing of standings) {
        if (inviteeVerdictOf(standing, now, this.env) !== 'ELIGIBLE') refused++;
        standingTimes.push(new Date(standing.asOf));
      }
    }
    if (refused > 0) {
      throw ruleRefusal(
        'Every invited organization must hold an approved GOODS_SUPPLY qualification and no open suspension',
        'rfqIssue',
        ['INVITEE_NOT_ELIGIBLE'],
        { refusedInvitees: refused },
      );
    }
    return standingTimes;
  }

  /**
   * A fresh key pair, its private half wrapped and then zeroised. Without a configured KEK this is
   * 503, and nothing is issued.
   */
  private async makeKey(
    rfqId: string,
    keyId: string,
  ): Promise<{ publicKeyPem: string; wrapped: WrappedKey }> {
    const pair = await generateSealingKeyPair();
    try {
      return {
        publicKeyPem: pair.publicKeyPem,
        wrapped: this.keys.wrap(pair.privateKeyDer, { rfqId, keyId }),
      };
    } catch (error) {
      if (error instanceof SealingError) throw RastaError.upstreamUnavailable('rfq-key-provider');
      throw error;
    } finally {
      pair.privateKeyDer.fill(0);
    }
  }
}

/**
 * The aggregation as the issue requires it, judged before the lock and again under it: the version
 * the caller read first (409 when it moved), then READY (422), then its end recorded — its digest,
 * and so its DEMAND_AGGREGATED, out (409 CONFLICT with Retry-After while the sweeper finishes it).
 */
function assertIssuable(window: DemandAggregation, expectedVersion: number): void {
  if (window.version !== expectedVersion) {
    throw RastaError.optimisticLockFailed('DemandAggregation', window.id);
  }
  if (window.status !== 'READY') {
    throw ruleRefusal('An RFQ is issued only from a READY aggregation', 'rfqIssue', [
      'AGGREGATION_NOT_READY',
    ]);
  }
  if (window.demandIdsSha256 === null) {
    throw new RastaError('CONFLICT', 'The end of this aggregation is still being recorded; retry', {
      retryAfterSeconds: 1,
    });
  }
}

/** One RFQ per aggregation (migration `20261022120000_rfq_issue`). */
const UX_RFQ_AGGREGATION: UniqueIndex = {
  name: 'ux_rfq_aggregation',
  model: 'Rfq',
  columns: ['organization_id', 'aggregation_id'],
};

/**
 * The database refusing an issue whose aggregation another command moved after this one's checks:
 * the RFQ's unique aggregation (`ux_rfq_aggregation`, P2002), an RFQ born of an aggregation no
 * longer READY (`ck_rfq_from_ready_aggregation`), or the aggregation's own transition guard. The
 * aggregation's row lock makes each unreachable for this service's writes; should one be reached,
 * it means the caller's precondition no longer holds — 409, never 500. Nothing else is: another
 * unique violation in the issue's transaction (the RFQ's key id, an outbox id, an idempotency
 * record) or any other refusal stays the failure it is (PR-349 r1 F1).
 */
export function isLostIssueRace(error: unknown): boolean {
  return (
    isUniqueViolationOf(error, UX_RFQ_AGGREGATION) ||
    isGuardRefusal(error, 'ck_rfq_from_ready_aggregation') ||
    isGuardRefusal(error, 'ck_demand_aggregation_transition')
  );
}

/** The lookahead controls nextCursor, so it must satisfy the same query as every visible RFQ. */
function assertBuyerPage(rows: readonly Rfq[], acting: RfqCaller, filter: RfqPageFilter): void {
  if (rows.length > filter.limit + 1) throw RastaError.internal('RFQ page is inconsistent');
  let upperBound = filter.cursor;
  for (const row of rows) {
    assertOwnedBy(row, acting, 'Rfq');
    if (
      !row.id?.trim() ||
      (upperBound !== undefined && row.id >= upperBound) ||
      (filter.status !== undefined && row.status !== filter.status)
    ) {
      throw RastaError.internal('RFQ page is inconsistent');
    }
    upperBound = row.id;
  }
}

function page<T, V>(rows: readonly (T & { id: string })[], limit: number, view: (row: T) => V) {
  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  return {
    items: shown.map(view),
    nextCursor: more ? (shown[shown.length - 1]?.id ?? null) : null,
  };
}
