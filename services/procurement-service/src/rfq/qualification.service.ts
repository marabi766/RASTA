import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { ProcurementAccess, assertOwnedBy } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { Rfq, Quotation } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type IdempotentRequest } from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import { compareRfqIssuer } from './issuer-proof';
import type { RfqKeyProvider } from './key-provider';
import { assertFreshMemberships, OpeningMemberships } from './opening-memberships.client';
import { previousQualification, recordQualification, type OpenBid } from './qualification-record';
import { QUALIFY_ENDPOINT, type Evaluation, type EvaluationResult } from './qualification.dto';
import { recordScoring, replayScoring, scoringHasher } from './scoring-record';
import { RfqRepository } from './rfq.repository';
import {
  assertFreshStanding,
  inviteeVerdictOf,
  withStandingAudit,
  type SupplierStandingSource,
} from './supplier-standing.client';

type Bid = OpenBid & Pick<Quotation, 'organizationId' | 'rfqId' | 'status' | 'withdrawnAt'>;
type Memberships = Awaited<ReturnType<OpeningMemberships['read']>>;

function conflict(): never {
  throw new RastaError('FORBIDDEN', 'Qualification is not permitted', {
    details: [
      { path: 'qualification', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
    ],
  });
}

@Injectable()
export class RfqQualificationService {
  constructor(
    private readonly access: ProcurementAccess,
    private readonly repository: RfqRepository,
    private readonly prisma: PrismaService,
    private readonly memberships: OpeningMemberships,
    @Inject(SUPPLIER_STANDING) private readonly standing: SupplierStandingSource,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: RfqKeyProvider,
    private readonly clock: DatabaseClock,
    private readonly publisher: EventPublisher,
    private readonly store: IdempotencyStore,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  async qualify(
    id: string,
    command: Evaluation,
    request: IdempotentRequest,
  ): Promise<EvaluationResult> {
    this.access.assertProcurementEnabled();
    const context = getContext();
    const { organizationId } = context;
    if (context.authType === 'SERVICE' || !organizationId) throw RastaError.notFound('Rfq', id);
    const { userId: actorId } = currentActor({ requirePlatformUserId: true });
    const { quotationId } = command;
    const rfq = await this.owned(id, organizationId);
    const audit = { rfqId: id, organizationId, actorId, rfqVersion: rfq.version };
    try {
      // Reject conflicts before even an idempotency collision can be observed.
      this.access.assertRfqCaller();
      await this.authorize(rfq, actorId);
      const bid = await this.bid(this.prisma.client, rfq, quotationId);
      this.assertOpen(rfq, bid);
      const { result } = await this.store.execute<EvaluationResult>(
        QUALIFY_ENDPOINT,
        request,
        { id, actorId, command },
        201,
        async (fence) => {
          const live = await this.authorize(rfq, actorId);
          const prior =
            command.kind === 'QUALIFICATION' &&
            (await previousQualification(
              this.prisma.client,
              this.keys,
              rfq,
              bid,
              actorId,
              command,
            ));
          const eligibleAsOf =
            command.kind === 'QUALIFICATION' && command.qualified && !prior
              ? await this.eligible(id, bid.supplierOrganizationId)
              : null;
          return this.prisma.transaction(async (tx) => {
            await fence.hold(tx);
            const locked = await this.repository.lockRfq(tx, organizationId, id);
            if (!locked || locked.id !== id) throw RastaError.notFound('Rfq', id);
            assertOwnedBy(locked, { organizationId }, 'Rfq');
            const current = await this.bid(tx, locked, quotationId);
            this.assertOpen(locked, current);
            if (locked.version !== rfq.version || !isDeepStrictEqual(current, bid))
              throw RastaError.optimisticLockFailed('Rfq', id);
            this.checkMemberships(locked, await this.repository.bidderIds(locked, tx), live);
            await this.checkIssuer(tx, locked);

            if (command.kind !== 'QUALIFICATION') {
              const decision = await recordScoring(
                tx,
                this.keys,
                locked,
                current,
                command,
                async () => {
                  const now = await this.clock.now(tx);
                  assertFreshMemberships(live.asOf, now, this.env);
                  return now;
                },
              );
              await this.publisher.enqueue(tx, {
                eventName: 'RFQ_SCORING',
                organizationId,
                aggregateId: id,
                occurredAt: new Date(decision.decidedAt),
                payload: { ...audit, quotationId, outcome: decision.decision },
              });
              return fence.complete(tx, decision, quotationId);
            }
            const existing = await previousQualification(
              tx,
              this.keys,
              locked,
              current,
              actorId,
              command,
            );
            const now = await this.clock.now(tx);
            assertFreshMemberships(live.asOf, now, this.env);
            if (existing) return fence.complete(tx, existing, quotationId);
            if (prior) throw RastaError.internal('Missing qualification record');
            if (eligibleAsOf) assertFreshStanding(new Date(eligibleAsOf), now, this.env);
            const decision = await recordQualification(
              tx,
              this.keys,
              locked,
              current,
              { actorId, command, eligibleAsOf },
              now,
            );
            await this.publisher.enqueue(tx, {
              eventName: 'RFQ_QUALIFICATION',
              organizationId,
              aggregateId: id,
              occurredAt: now,
              payload: { ...audit, quotationId, outcome: decision.decision },
            });
            return fence.complete(tx, decision, quotationId);
          });
        },
        {
          project: async (stored, targetId) => {
            const current = await this.owned(id, organizationId);
            const row = await this.bid(this.prisma.client, current, quotationId);
            await this.authorize(current, actorId);
            this.assertOpen(current, row);

            const previous =
              command.kind !== 'QUALIFICATION'
                ? await replayScoring(this.prisma.client, this.keys, current, row, command)
                : await previousQualification(
                    this.prisma.client,
                    this.keys,
                    current,
                    row,
                    actorId,
                    command,
                  );
            if (!previous || targetId !== quotationId || !isDeepStrictEqual(stored, previous))
              throw RastaError.internal('Invalid qualification replay');
            return previous;
          },
        },
        command.kind === 'QUALIFICATION'
          ? undefined
          : scoringHasher(this.keys, organizationId, actorId),
      );
      return result;
    } catch (error) {
      if (error instanceof RastaError && [403, 409, 422, 503, 504].includes(error.status)) {
        await this.prisma.transaction(async (tx) => {
          await this.publisher.enqueue(tx, {
            eventName: command.kind === 'QUALIFICATION' ? 'RFQ_QUALIFICATION' : 'RFQ_SCORING',
            organizationId,
            aggregateId: id,
            occurredAt: await this.clock.now(tx),
            payload: { ...audit, outcome: 'DENIED', refusalCode: error.code },
          });
        });
      }
      throw error;
    }
  }

  private async owned(id: string, organizationId: string): Promise<Rfq> {
    const rfq = await this.repository.findRfq(id);
    if (!rfq || rfq.id !== id) throw RastaError.notFound('Rfq', id);
    assertOwnedBy(rfq, { organizationId }, 'Rfq');
    return rfq;
  }

  private async bid(db: ExtendedPrismaClient, rfq: Rfq, id: string): Promise<Bid> {
    const row = await db.quotation.findFirst({
      where: { organizationId: rfq.organizationId, rfqId: rfq.id, id },
      select: {
        id: true,
        organizationId: true,
        rfqId: true,
        supplierOrganizationId: true,
        revision: true,
        contentCommitment: true,
        status: true,
        withdrawnAt: true,
      },
    });
    if (!row || row.id !== id || row.rfqId !== rfq.id || row.organizationId !== rfq.organizationId)
      throw RastaError.notFound('Quotation', id);
    return row;
  }

  // Opening verifies all envelopes atomically. It advances the RFQ only.
  private assertOpen(rfq: Rfq, bid: Bid): void {
    if (
      rfq.status !== 'EVALUATING' ||
      !rfq.closedAt ||
      rfq.cancelledAt ||
      bid.status !== 'SUBMITTED' ||
      bid.withdrawnAt !== null
    )
      throw new RastaError('CONFLICT', 'Evaluation requires an opened, standing quotation');
  }

  private role(organizationId: string, roles: readonly string[]): void {
    if (
      roles.some((role) => ['SYSTEM_ADMIN', 'AUDITOR', 'UNION_ADMIN', 'SUPPLIER'].includes(role)) ||
      !this.env.PROCUREMENT_RFQ_EVALUATOR_ROLES.some((role) => roles.includes(role))
    )
      throw RastaError.forbidden('RFQ evaluator role required');
    this.access.assertRfqBuyerRole({ organizationId, roles }, 'read');
  }

  private async checkIssuer(db: ExtendedPrismaClient, rfq: Rfq): Promise<void> {
    if (
      this.env.PROCUREMENT_COI_RULES.includes('EVALUATOR_NOT_RFQ_ISSUER') &&
      (await compareRfqIssuer(db, this.keys, rfq)) !== 'DISTINCT'
    )
      conflict();
  }

  private checkMemberships(rfq: Rfq, bidders: Set<string>, live?: Memberships): void {
    const token = getContext();
    this.role(rfq.organizationId, token.roles);
    if (
      token.organizationIds.some((id) => bidders.has(id)) ||
      live?.memberships.some((m) => bidders.has(m.organizationId))
    )
      conflict();
    if (live)
      this.role(
        rfq.organizationId,
        live.memberships.find((m) => m.organizationId === rfq.organizationId)?.roles ?? [],
      );
  }

  private async authorize(rfq: Rfq, userId: string): Promise<Memberships> {
    const bidders = await this.repository.bidderIds(rfq);
    this.checkMemberships(rfq, bidders);
    await this.checkIssuer(this.prisma.client, rfq);
    const live = await this.memberships.read(userId).catch(() => {
      throw RastaError.upstreamUnavailable('identity-service');
    });
    assertFreshMemberships(live.asOf, await this.clock.now(this.prisma.client), this.env);
    this.checkMemberships(rfq, bidders, live);
    return live;
  }

  private eligible(rfqId: string, supplier: string): Promise<string> {
    return withStandingAudit('qualify', rfqId, async () => {
      const view = await this.standing.fetchStanding(supplier);
      if (view.organizationId !== supplier)
        throw RastaError.upstreamUnavailable('supplier-service');
      if (inviteeVerdictOf(view, await this.clock.now(this.prisma.client), this.env) !== 'ELIGIBLE')
        throw ruleRefusal('Qualification refused', 'qualification', ['SUPPLIER_NOT_ELIGIBLE'], {
          rfqId,
          correlationId: getContext().correlationId,
        });
      return view.asOf;
    });
  }
}
