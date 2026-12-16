import { ERROR_CODES, type ErrorCode } from '@rasta/contracts';
import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { compareActors, currentActor, getContext, RastaError } from '@rasta/nest-common';
import { ProcurementAccess, assertOwnedBy } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { Quotation, Rfq } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  integrityFailure,
  lockOpeningRows,
  openingRows,
  openingSnapshot,
  verifyEnvelopes,
} from '../quotation/opening';
import { assertLocalReceipts, checkReceipts } from '../quotation/receipt-check';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type IdempotentRequest, type ClaimFence } from '../shared/idempotency';
import { ENV, RFQ_KEY_PROVIDER } from '../tokens';
import type { RfqKeyProvider } from './key-provider';
import {
  assertOpeningEvidence,
  closedAtProposal,
  invalidOpeningResult,
  proposalEvidence,
  recordOpeningDecision,
} from './opening-replay';
import { assertFreshMemberships, OpeningMemberships } from './opening-memberships.client';
import {
  OPEN_ENDPOINT,
  openedSchema,
  openingProposalSchema,
  type OpenQuotations,
  type OpeningProposal,
  type OpeningResult,
} from './opening.dto';
import { RfqEvidenceClient, type RfqEvidenceSource } from './rfq-evidence.client';
import { RfqRepository } from './rfq.repository';
import { rfqTransition, type RfqStateName } from './rfq.state-machine';

function conflict(): never {
  throw new RastaError(ERROR_CODES.FORBIDDEN, 'Opening is not permitted', {
    details: [{ path: 'opening', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' }],
  });
}
const EXCLUDED = ['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR', 'SUPPLIER'];
type Actor = ReturnType<typeof currentActor>;
type ProposalFields = Omit<OpeningProposal, 'digest'>;

function hash(salt: string, value: string | null): string {
  if (!value) throw RastaError.forbidden('Opening requires a verifiable identity');
  return createHash('sha256')
    .update(JSON.stringify([salt, value]))
    .digest('hex');
}

// Fixed order and domain separation from quotation idempotency MACs.
function proofData(p: ProposalFields, snapshot: string): string {
  return JSON.stringify([
    'rasta.rfq.open.v1',
    p.rfqId,
    p.version,
    p.proposedBy,
    p.proposedAt,
    p.salt,
    p.issuerHash,
    p.subjectHash,
    snapshot,
  ]);
}

function assertClosed(rfq: Rfq, expectedVersion: number): void {
  if (rfq.version !== expectedVersion) throw RastaError.optimisticLockFailed('Rfq', rfq.id);
  if (rfqTransition(rfq.status as RfqStateName, 'openQuotations') !== 'EVALUATING')
    throw RastaError.invalidStateTransition('Rfq', rfq.status, 'EVALUATING');
}

@Injectable()
export class RfqOpeningService {
  constructor(
    private readonly access: ProcurementAccess,
    private readonly repository: RfqRepository,
    private readonly prisma: PrismaService,
    private readonly memberships: OpeningMemberships,
    @Inject(RfqEvidenceClient) private readonly evidence: RfqEvidenceSource,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: RfqKeyProvider,
    private readonly clock: DatabaseClock,
    private readonly publisher: EventPublisher,
    private readonly store: IdempotencyStore,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  async open(id: string, dto: OpenQuotations, request: IdempotentRequest): Promise<OpeningResult> {
    this.access.assertProcurementEnabled();
    const context = getContext();
    if (context.authType === 'SERVICE') throw RastaError.notFound('Rfq', id);
    const actor = currentActor({ requirePlatformUserId: true });
    if (!context.organizationId) throw RastaError.notFound('Rfq', id);
    const rfq = await this.repository.findRfq(id);
    if (!rfq || rfq.id !== id) throw RastaError.notFound('Rfq', id);
    assertOwnedBy(rfq, { organizationId: context.organizationId }, 'Rfq');
    try {
      if (context.roles.some((role) => ['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'].includes(role)))
        throw RastaError.notFound('Rfq', id);
      const caller = this.access.assertRfqCaller();
      this.access.assertRfqBuyerRole(caller, 'read');
      this.requireRole(caller.roles);
      const identity = [actor.userId, hash(id, actor.issuer), hash(id, actor.subject)];
      // Even a rejected claim can reveal key reuse. Check only bidder IDs here, then
      // authorize again against the opening rows after any idempotency wait.
      await this.live(
        actor.userId,
        rfq,
        await this.repository.bidderIds(rfq),
        context.organizationIds,
      );
      const { result } = await this.store.execute<OpeningResult>(
        OPEN_ENDPOINT,
        request,
        { id, identity, dto },
        dto.proposal ? 200 : 202,
        (fence) => this.execute(rfq, dto, actor, fence),
        {
          project: async (stored, targetId) => {
            const current = await this.repository.findRfq(id);
            if (!current || current.id !== id) throw RastaError.notFound('Rfq', id);
            assertOwnedBy(current, caller, 'Rfq');
            const { rows, membershipTimes } = await this.authorize(current, actor);
            const checked = (dto.proposal ? openedSchema : openingProposalSchema).safeParse(stored);
            if (
              !checked.success ||
              checked.data.version !== dto.expectedVersion + (dto.proposal ? 1 : 0)
            )
              invalidOpeningResult();
            if (checked.data.rfqId !== id) throw RastaError.notFound('Rfq', id);
            const proposal = 'proposedBy' in checked.data ? checked.data : dto.proposal;
            // Older completions have no independent salt binding. Always verify the signed
            // proposal and both committed actors, even when the binding matches.
            if (
              !proposal ||
              proposal.version !== dto.expectedVersion ||
              (targetId !== undefined && targetId !== proposal.salt)
            )
              invalidOpeningResult();
            const closed = closedAtProposal(current, proposal, !!dto.proposal);
            const audit = await this.receipts(closed);
            const snapshot = await openingSnapshot(
              this.prisma.client,
              closed,
              rows,
              audit,
              this.keys,
            );
            if (!this.validProposal(closed, proposal, snapshot)) invalidOpeningResult();
            if (dto.proposal) {
              membershipTimes.push(await this.requireConfirmer(current, proposal, actor, rows));
            } else if (
              proposal.proposedBy !== actor.userId ||
              proposal.issuerHash !== hash(proposal.salt, actor.issuer) ||
              proposal.subjectHash !== hash(proposal.salt, actor.subject)
            )
              invalidOpeningResult();
            await assertOpeningEvidence(
              this.prisma.client,
              { keys: this.keys, clock: this.clock },
              current,
              proposal,
              dto.proposal
                ? {
                    actorId: actor.userId,
                    quotationCount: rows.filter((row) => row.status === 'SUBMITTED').length,
                  }
                : undefined,
            );
            const now = await this.clock.now(this.prisma.client);
            for (const asOf of membershipTimes) assertFreshMemberships(asOf, now, this.env);
            return checked.data;
          },
        },
      );
      return result;
    } catch (error) {
      if (error instanceof RastaError && [403, 404, 409, 422, 503].includes(error.status)) {
        await this.prisma.transaction(async (tx) =>
          this.audit(tx, rfq, await this.clock.now(tx), {
            outcome: 'DENIED',
            refusalCode: error.code,
          }),
        );
      }
      throw error;
    }
  }

  private requireRole(roles: readonly string[]): void {
    if (
      roles.some((role) => EXCLUDED.includes(role)) ||
      !this.env.PROCUREMENT_RFQ_OPEN_ROLES.some((role) => roles.includes(role))
    )
      throw RastaError.forbidden('RFQ opening role required');
  }

  private async live(
    userId: string,
    rfq: Rfq,
    suppliers: Set<string>,
    tokenOrganizations: readonly string[],
  ): Promise<string> {
    if (tokenOrganizations.some((id) => suppliers.has(id))) conflict();
    const { memberships, asOf } = await this.memberships.read(userId).catch(() => {
      throw RastaError.upstreamUnavailable('identity-service');
    });
    // A first bid can arrive while identity responds on a still-published RFQ.
    if (rfq.status === 'PUBLISHED') {
      suppliers = await this.repository.bidderIds(rfq);
      if (tokenOrganizations.some((id) => suppliers.has(id))) conflict();
    }
    assertFreshMemberships(asOf, await this.clock.now(this.prisma.client), this.env);
    if (memberships.some((m) => suppliers.has(m.organizationId))) conflict();
    const { organizationId } = rfq;
    const roles = memberships.find((m) => m.organizationId === organizationId)?.roles ?? [];
    this.requireRole(roles);
    this.access.assertRfqBuyerRole({ organizationId, roles }, 'read');
    return asOf;
  }

  private async authorize(
    rfq: Rfq,
    actor: Actor,
  ): Promise<{ rows: Quotation[]; membershipTimes: string[] }> {
    const rows = await openingRows(this.prisma.client, rfq);
    const suppliers = new Set(rows.map((row) => row.supplierOrganizationId));
    const asOf = await this.live(actor.userId, rfq, suppliers, getContext().organizationIds);
    return { rows, membershipTimes: [asOf] };
  }

  private receipts(rfq: Rfq): ReturnType<typeof checkReceipts> {
    return checkReceipts(rfq, {
      access: this.access,
      evidence: this.evidence,
      quotationReceipt: this.prisma.client.quotationReceipt,
    });
  }

  private async execute(
    rfq: Rfq,
    dto: OpenQuotations,
    actor: Actor,
    fence: ClaimFence<OpeningResult>,
  ): Promise<OpeningResult> {
    const { id, organizationId } = rfq;
    const { proposal, expectedVersion } = dto;
    const { rows, membershipTimes } = await this.authorize(rfq, actor);
    assertClosed(rfq, expectedVersion);
    const audit = await this.receipts(rfq);
    const snapshot = await openingSnapshot(this.prisma.client, rfq, rows, audit, this.keys);
    if (proposal) {
      if (!this.validProposal(rfq, proposal, snapshot))
        throw RastaError.forbidden('Invalid opening proposal');
      membershipTimes.push(await this.requireConfirmer(rfq, proposal, actor, rows));
    }
    return this.prisma.transaction(
      async (tx) => {
        await fence.hold(tx);
        const locked = await this.repository.lockRfq(tx, organizationId, id);
        if (!locked || locked.organizationId !== organizationId || locked.id !== id)
          throw RastaError.notFound('Rfq', id);
        assertClosed(locked, expectedVersion);
        await lockOpeningRows(tx, locked);
        await assertLocalReceipts(locked, tx.quotationReceipt, audit);
        const current = await openingRows(tx, locked);
        if ((await openingSnapshot(tx, locked, current, audit, this.keys)) !== snapshot)
          integrityFailure();
        const evidence =
          proposal &&
          (await proposalEvidence(tx, { keys: this.keys, clock: this.clock }, locked, proposal));
        // Evidence checks and lock waits can outlive either participant's authorization.
        const now = await this.clock.now(tx);
        for (const asOf of membershipTimes) assertFreshMemberships(asOf, now, this.env);
        const proposedAt = proposal ? evidence?.at : now;
        if (
          !locked.closedAt ||
          !proposedAt ||
          !(locked.closedAt <= proposedAt && proposedAt <= now)
        )
          integrityFailure();
        if (!proposal) {
          const result = this.propose(locked, actor, snapshot, now);
          await this.audit(tx, locked, now, { outcome: 'PROPOSED' });
          await recordOpeningDecision(tx, this.keys, locked, result);
          return fence.complete(tx, result, result.salt);
        }
        verifyEnvelopes(this.keys, locked, current, audit);
        const moved = await this.repository.moveRfq(tx, locked, 'EVALUATING', { updatedAt: now });
        const confirmation = {
          actorId: actor.userId,
          quotationCount: current.filter((row) => row.status === 'SUBMITTED').length,
        };
        await this.publisher.enqueue(tx, {
          eventName: 'QUOTATIONS_OPENED',
          organizationId,
          aggregateId: id,
          occurredAt: now,
          payload: {
            rfqId: id,
            organizationId,
            rfqVersion: moved.version,
            ...confirmation,
            proposedBy: proposal.proposedBy,
            outcome: 'OPENED',
          },
        });
        await recordOpeningDecision(tx, this.keys, moved, proposal, confirmation);
        return fence.complete(
          tx,
          { rfqId: id, status: 'EVALUATING', version: moved.version },
          proposal.salt,
        );
      },
      { timeoutMs: this.env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS },
    );
  }

  private propose(rfq: Rfq, actor: Actor, snapshot: string, now: Date): OpeningProposal {
    const salt = randomUUID();
    const fields = {
      rfqId: rfq.id,
      version: rfq.version,
      proposedBy: actor.userId,
      proposedAt: now.toISOString(),
      salt,
      issuerHash: hash(salt, actor.issuer),
      subjectHash: hash(salt, actor.subject),
    };
    try {
      const digest = this.keys.requestDigest(
        { organizationId: rfq.organizationId, userId: actor.userId },
        proofData(fields, snapshot),
      );
      return openingProposalSchema.parse({ ...fields, digest });
    } catch {
      throw RastaError.upstreamUnavailable('RFQ key provider');
    }
  }

  private validProposal(rfq: Rfq, p: OpeningProposal, snapshot: string): boolean {
    return (
      p.rfqId === rfq.id &&
      p.version === rfq.version &&
      this.keys.matchesRequestDigest(
        p.digest,
        { organizationId: rfq.organizationId, userId: p.proposedBy },
        proofData(p, snapshot),
      )
    );
  }

  private async requireConfirmer(
    rfq: Rfq,
    p: OpeningProposal,
    actor: Actor,
    rows: Quotation[],
  ): Promise<string> {
    const { salt } = p;
    if (
      compareActors(
        {
          userId: hash(salt, actor.userId),
          issuer: hash(salt, actor.issuer),
          subject: hash(salt, actor.subject),
        },
        { userId: hash(salt, p.proposedBy), issuer: p.issuerHash, subject: p.subjectHash },
      ) !== 'DISTINCT'
    )
      throw RastaError.forbidden('Opening requires two distinct people');
    return this.live(
      p.proposedBy,
      rfq,
      new Set(rows.map((row) => row.supplierOrganizationId)),
      [], // The request token belongs to the confirmer, not the proposer.
    );
  }

  private audit(
    tx: ExtendedPrismaClient,
    rfq: Rfq,
    occurredAt: Date,
    decision: { outcome: 'PROPOSED' } | { outcome: 'DENIED'; refusalCode: ErrorCode },
  ): Promise<void> {
    return this.publisher.enqueue(tx, {
      eventName: 'RFQ_OPENING',
      organizationId: rfq.organizationId,
      aggregateId: rfq.id,
      occurredAt,
      payload: {
        rfqId: rfq.id,
        organizationId: rfq.organizationId,
        rfqVersion: rfq.version,
        ...decision,
        actorId: currentActor().userId,
      },
    });
  }
}
