import { Injectable, Logger } from '@nestjs/common';
import { loadProvinceProfile, type ProvinceProfile } from '@rasta/config';
import { ulid } from 'ulid';
import { z } from 'zod';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { AssetRepository, isUniqueViolation } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import {
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
  responseBinding,
  type ClaimFence,
} from '../asset/idempotency';
import { STORED_AMOUNT_INVALID, negativeAmountRefusal } from './negative-amount';
import { INSURANCE_EVENTS, validateInsurancePayload } from '../asset/events';
import { INSURANCE_TOPIC, SERVICE_NAME } from '../config/env';
import { policiesExpiryHeldGauge } from '../observability/metrics';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type {
  CreateInspectionDto,
  CreatePolicyDto,
  InspectionView,
  InsurancePolicyView,
} from '../asset/dto';

/**
 * Insurance and technical inspection.
 *
 * A module inside asset-service rather than a service of its own (docs/04
 * § 4.1). The reason is an invariant, not convenience: "an active asset must
 * carry valid insurance" has to hold immediately, and a policy expires with
 * the asset it covers. Splitting them would turn one transaction into a saga
 * for no gain.
 *
 * The seam for later extraction is kept clean — its own module, its own topic,
 * no joins into asset tables beyond ownership lookups.
 */
/**
 * Lapsed policies expired per transaction by the sweep. Large enough that a
 * normal day's lapses take one batch, small enough that a backlog after an
 * outage does not hold thousands of row locks in one transaction.
 */
const EXPIRY_BATCH_SIZE = 200;
/** How many held policies the sweep's error names; the gauge has the full count. */
const HELD_POLICIES_LOGGED = 20;

@Injectable()
export class InsuranceService {
  private readonly logger = new Logger(InsuranceService.name);

  private readonly insuranceEnabled: boolean;

  constructor(
    private readonly repository: AssetRepository,
    private readonly assets: AssetService,
    private readonly expiryWarningDays: number,
    profile: ProvinceProfile = loadProvinceProfile(),
  ) {
    this.insuranceEnabled = profile.modules.includes('insurance');
  }

  // =========================================================================
  // Policies
  // =========================================================================

  // Check before consulting the key and again after waiting for another writer.
  // Fresh writes still take the ownership lock inside the fenced transaction.
  async checkRecordAccess(assetId: string): Promise<{ organizationId: string }> {
    const organizationId = getOrganizationId();
    const asset = await this.repository.findById(assetId);
    if (
      !asset ||
      asset.id !== assetId ||
      asset.organizationId !== organizationId ||
      asset.deletedAt != null
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    return { organizationId };
  }

  async replayPolicy(
    assetId: string,
    dto: CreatePolicyDto,
    stored: unknown,
    key: string,
    binding?: string,
  ): Promise<InsurancePolicyView> {
    if (!this.insuranceEnabled) throw RastaError.notFound('InsurancePolicy');
    const { organizationId } = await this.checkRecordAccess(assetId);
    const premium = dto.premiumMinor === undefined ? null : BigInt(dto.premiumMinor);
    const insured = dto.insuredValueMinor === undefined ? null : BigInt(dto.insuredValueMinor);
    // Preserve the original status and countdown even if a sweep has since
    // expired the policy. Check the immutable terms against the committed row.
    const parsed = z
      .object({
        id: z.string().min(1),
        policyNumber: z.literal(dto.policyNumber),
        insurerName: z.literal(dto.insurerName),
        coverage: z.literal(dto.coverage),
        premiumMinor: z.literal(premium?.toString() ?? null),
        insuredValueMinor: z.literal(insured?.toString() ?? null),
        validFrom: z.literal(new Date(dto.validFrom).toISOString()),
        validTo: z.literal(new Date(dto.validTo).toISOString()),
        status: z.literal('ACTIVE'),
        daysUntilExpiry: z.number().int(),
      })
      .safeParse(stored);
    if (
      !parsed.success ||
      binding !== responseBinding(RECORD_POLICY_ENDPOINT, key, { assetId, ...dto }, parsed.data)
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }

    const view = parsed.data;
    const createdBy = getContext().userId ?? 'SYSTEM';
    const row = await this.repository.client.insurancePolicy.findFirst({
      where: {
        organizationId,
        assetId,
        id: view.id,
        createdBy,
        deletedAt: null,
        asset: { organizationId, deletedAt: null },
      },
    });
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.assetId !== assetId ||
      row.createdBy !== createdBy ||
      row.deletedAt !== null ||
      row.id !== view.id ||
      row.documentId !== (dto.documentId ?? null) ||
      row.policyNumber !== view.policyNumber ||
      row.insurerName !== view.insurerName ||
      row.coverage !== view.coverage ||
      row.premiumMinor !== premium ||
      row.insuredValueMinor !== insured ||
      !matchesTimestamp(row.validFrom, view.validFrom) ||
      !matchesTimestamp(row.validTo, view.validTo)
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    return view;
  }

  async listPolicies(assetId: string): Promise<InsurancePolicyView[]> {
    if (!this.insuranceEnabled) throw RastaError.notFound('InsurancePolicy');
    await this.checkRecordAccess(assetId);

    const rows = await this.repository.client.insurancePolicy.findMany({
      where: { assetId, deletedAt: null },
      orderBy: { validTo: 'desc' },
    });

    return rows.map(toPolicyView);
  }

  /**
   * Records a policy. Under an Idempotency-Key, `fence` is the caller's claim on
   * it (#169, as for `POST /v1/assets`): locked as the transaction's first
   * statement, completed with this policy's view as its last — so the claim, the
   * policy, its outbox row, its timeline entry and the response to replay commit
   * together, or none of them does. `POST …/insurance-policies` always passes
   * one; the parameter is optional only for in-process callers.
   */
  async recordPolicy(
    assetId: string,
    dto: CreatePolicyDto,
    fence?: ClaimFence<InsurancePolicyView>,
  ): Promise<InsurancePolicyView> {
    if (!this.insuranceEnabled) throw RastaError.notFound('InsurancePolicy');
    const asset = await this.checkRecordAccess(assetId);

    const validFrom = new Date(dto.validFrom);
    const validTo = new Date(dto.validTo);

    // A policy that has already lapsed is almost always a data-entry error —
    // and accepting one would let an asset look compliant while it is not.
    if (validTo <= new Date()) {
      throw RastaError.businessRule(
        'This policy has already expired. Record the current policy instead.',
        { rule: 'POLICY_ALREADY_EXPIRED', validTo: dto.validTo },
      );
    }

    const policyId = `INS_${ulid()}`;
    const actor = getContext().userId ?? 'SYSTEM';

    return this.repository.transaction(async (tx) => {
      // The claim is locked by its token before anything else, so a recording
      // whose claim lapsed and was re-taken by a retry commits nothing.
      if (fence) await fence.hold(tx);
      const { ownershipGeneration } = await this.lockOwned(tx, assetId, asset.organizationId);

      let row;
      try {
        row = await tx.insurancePolicy.create({
          data: {
            id: policyId,
            assetId,
            organizationId: asset.organizationId,
            policyNumber: dto.policyNumber,
            insurerName: dto.insurerName,
            coverage: dto.coverage,
            premiumMinor: dto.premiumMinor ? BigInt(dto.premiumMinor) : null,
            insuredValueMinor: dto.insuredValueMinor ? BigInt(dto.insuredValueMinor) : null,
            validFrom,
            validTo,
            documentId: dto.documentId ?? null,
            status: 'ACTIVE',
            // Read under the lock just taken: this owner's generation, which
            // is what decides whether the policy counts after a transfer.
            ownershipGeneration,
            createdBy: actor,
            updatedBy: actor,
          },
        });
      } catch (error) {
        // Same policy number from the same insurer, twice.
        if (isUniqueViolation(error)) throw RastaError.alreadyExists('InsurancePolicy');
        // A negative premium or insured value (L7-36): the API's 400, not a 500.
        throw negativeAmountRefusal(error) ?? error;
      }

      await this.repository.enqueueEvent(tx, {
        aggregateType: 'InsurancePolicy',
        aggregateId: policyId,
        eventName: INSURANCE_EVENTS.INSURANCE_RECORDED,
        topic: INSURANCE_TOPIC,
        organizationId: asset.organizationId,
        payload: validateInsurancePayload(INSURANCE_EVENTS.INSURANCE_RECORDED, {
          assetId,
          organizationId: asset.organizationId,
          policyId,
          insurerName: dto.insurerName,
          coverage: dto.coverage,
          validFrom: validFrom.toISOString(),
          validTo: validTo.toISOString(),
          ownershipGeneration,
        }),
      });

      await this.assets.appendTimeline(tx, {
        assetId,
        organizationId: asset.organizationId,
        eventName: INSURANCE_EVENTS.INSURANCE_RECORDED,
        sourceEventId: policyId,
        category: 'INSURANCE',
        title: 'ثبت بیمه‌نامه',
        description: `${dto.insurerName} — تا ${validTo.toISOString().slice(0, 10)}`,
        amountMinor: dto.premiumMinor ? BigInt(dto.premiumMinor) : null,
        detail: { coverage: dto.coverage, policyNumber: dto.policyNumber },
        occurredAt: validFrom,
      });

      const view = toPolicyView(row);
      return fence ? fence.complete(tx, view) : view;
    });
  }

  // =========================================================================
  // Inspections
  // =========================================================================

  async replayInspection(
    assetId: string,
    dto: CreateInspectionDto,
    stored: unknown,
    key: string,
    binding?: string,
  ): Promise<InspectionView> {
    const { organizationId } = await this.checkRecordAccess(assetId);
    const parsed = z
      .object({
        id: z.string().min(1),
        certificateNo: z.literal(dto.certificateNo),
        centerName: z.literal(dto.centerName ?? null),
        inspectedAt: z.literal(new Date(dto.inspectedAt).toISOString()),
        validTo: z.literal(new Date(dto.validTo).toISOString()),
        result: z.literal(dto.result),
        notes: z.literal(dto.notes ?? null),
        daysUntilExpiry: z.number().int(),
      })
      .safeParse(stored);
    // Verify the issued ID and the original countdown before taking a lookup ID from storage.
    if (
      !parsed.success ||
      binding !== responseBinding(RECORD_INSPECTION_ENDPOINT, key, { assetId, ...dto }, parsed.data)
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }

    const view = parsed.data;
    const createdBy = getContext().userId ?? 'SYSTEM';
    const row = await this.repository.client.technicalInspection.findFirst({
      where: {
        organizationId,
        assetId,
        id: view.id,
        createdBy,
        asset: { organizationId, deletedAt: null },
      },
    });
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.assetId !== assetId ||
      row.createdBy !== createdBy ||
      row.id !== view.id ||
      row.documentId !== (dto.documentId ?? null) ||
      row.certificateNo !== view.certificateNo ||
      row.centerName !== view.centerName ||
      !matchesTimestamp(row.inspectedAt, view.inspectedAt) ||
      !matchesTimestamp(row.validTo, view.validTo) ||
      row.result !== view.result ||
      row.notes !== view.notes
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    return view;
  }

  async listInspections(assetId: string): Promise<InspectionView[]> {
    await this.checkRecordAccess(assetId);

    const rows = await this.repository.client.technicalInspection.findMany({
      where: { assetId },
      orderBy: { inspectedAt: 'desc' },
    });

    return rows.map(toInspectionView);
  }

  /**
   * Records an inspection; `fence` as for {@link InsuranceService.recordPolicy}.
   * An inspection has no natural unique key, so the Idempotency-Key is the only
   * thing that stops a replayed form from recording it twice.
   */
  async recordInspection(
    assetId: string,
    dto: CreateInspectionDto,
    fence?: ClaimFence<InspectionView>,
  ): Promise<InspectionView> {
    const asset = await this.checkRecordAccess(assetId);

    const inspectionId = `INP_${ulid()}`;
    const actor = getContext().userId ?? 'SYSTEM';
    const inspectedAt = new Date(dto.inspectedAt);
    const validTo = new Date(dto.validTo);

    return this.repository.transaction(async (tx) => {
      if (fence) await fence.hold(tx);
      await this.lockOwned(tx, assetId, asset.organizationId);

      const row = await tx.technicalInspection.create({
        data: {
          id: inspectionId,
          assetId,
          organizationId: asset.organizationId,
          certificateNo: dto.certificateNo,
          centerName: dto.centerName ?? null,
          inspectedAt,
          validTo,
          result: dto.result,
          notes: dto.notes ?? null,
          documentId: dto.documentId ?? null,
          createdBy: actor,
        },
      });

      await this.repository.enqueueEvent(tx, {
        aggregateType: 'TechnicalInspection',
        aggregateId: inspectionId,
        eventName: INSURANCE_EVENTS.INSPECTION_RECORDED,
        topic: INSURANCE_TOPIC,
        organizationId: asset.organizationId,
        payload: validateInsurancePayload(INSURANCE_EVENTS.INSPECTION_RECORDED, {
          assetId,
          organizationId: asset.organizationId,
          inspectionId,
          certificateNo: dto.certificateNo,
          result: dto.result,
          validTo: validTo.toISOString(),
        }),
      });

      // A failed inspection is a safety event, not an administrative one:
      // fleet-service must stop offering the asset for dispatch.
      if (dto.result === 'FAILED') {
        await this.repository.enqueueEvent(tx, {
          aggregateType: 'TechnicalInspection',
          aggregateId: inspectionId,
          eventName: INSURANCE_EVENTS.INSPECTION_FAILED,
          topic: INSURANCE_TOPIC,
          organizationId: asset.organizationId,
          payload: validateInsurancePayload(INSURANCE_EVENTS.INSPECTION_FAILED, {
            assetId,
            organizationId: asset.organizationId,
            inspectionId,
            notes: dto.notes ?? null,
          }),
        });
      }

      await this.assets.appendTimeline(tx, {
        assetId,
        organizationId: asset.organizationId,
        eventName: INSURANCE_EVENTS.INSPECTION_RECORDED,
        sourceEventId: inspectionId,
        category: 'INSPECTION',
        title: dto.result === 'FAILED' ? 'مردودی معاینه فنی' : 'معاینه فنی',
        description: dto.notes ?? `نتیجه: ${dto.result}`,
        detail: { certificateNo: dto.certificateNo, result: dto.result },
        occurredAt: inspectedAt,
      });

      const view = toInspectionView(row);
      return fence ? fence.complete(tx, view) : view;
    });
  }

  // =========================================================================
  // Expiry sweep
  // =========================================================================

  /**
   * Emits renewal warnings and marks lapsed policies expired.
   *
   * This is the reminder the product document asks for (ch. 5.12). Two
   * properties matter:
   *
   *  - It runs unscoped, because it belongs to no single tenant.
   *  - The warning event carries `daysRemaining`, so notification-service can
   *    tell a 30-day reminder from a 3-day one without recomputing dates.
   *
   * Re-emitting a warning on every sweep is avoided by the outbox's own
   * dedupe: a repeat carries the same aggregate and event name, and consumers
   * are idempotent. The alternative — tracking "already warned" state — buys
   * little and adds a column that can drift.
   *
   * Expiry is different, because it changes state. Each batch of lapsed
   * policies is marked EXPIRED and announced in the same transaction (audit
   * L3-04), so a policy is never expired without its INSURANCE_EXPIRED event,
   * and an event is never sent for a policy whose expiry rolled back.
   *
   * `shouldStop` is asked before every transaction, the warnings' included
   * (the shutdown, #247 r4 and its Codex follow-up): once it answers yes no
   * further transaction starts. The warning queries are reads, so a shutdown
   * that begins while they are pending must still stop the sweep before it
   * writes. Each transaction commits whole, so what is not reached is simply
   * the next sweep's.
   */
  async runExpirySweep(
    options: { shouldStop?: () => boolean } = {},
  ): Promise<{ warned: number; expired: number; held: number }> {
    const [expiringPolicies, expiringInspections] = await Promise.all([
      this.insuranceEnabled
        ? runUnscoped('scheduled platform-wide expiry sweep', () =>
            this.repository.findPoliciesExpiringWithin(this.expiryWarningDays),
          )
        : [],
      runUnscoped('scheduled platform-wide expiry sweep', () =>
        this.repository.findInspectionsExpiringWithin(this.expiryWarningDays),
      ),
    ]);

    if (options.shouldStop?.()) return { warned: 0, expired: 0, held: 0 };

    let warned = 0;

    await this.repository.transaction(async (tx) => {
      for (const policy of expiringPolicies) {
        await this.repository.enqueueEvent(tx, {
          aggregateType: 'InsurancePolicy',
          aggregateId: policy.id,
          eventName: INSURANCE_EVENTS.INSURANCE_EXPIRING,
          topic: INSURANCE_TOPIC,
          organizationId: policy.organizationId,
          payload: validateInsurancePayload(INSURANCE_EVENTS.INSURANCE_EXPIRING, {
            assetId: policy.assetId,
            organizationId: policy.organizationId,
            policyId: policy.id,
            insurerName: policy.insurerName,
            validTo: policy.validTo.toISOString(),
            daysRemaining: daysUntil(policy.validTo),
          }),
        });
        warned += 1;
      }

      for (const inspection of expiringInspections) {
        await this.repository.enqueueEvent(tx, {
          aggregateType: 'TechnicalInspection',
          aggregateId: inspection.id,
          eventName: INSURANCE_EVENTS.INSPECTION_EXPIRING,
          topic: INSURANCE_TOPIC,
          organizationId: inspection.organizationId,
          payload: validateInsurancePayload(INSURANCE_EVENTS.INSPECTION_EXPIRING, {
            assetId: inspection.assetId,
            organizationId: inspection.organizationId,
            inspectionId: inspection.id,
            validTo: inspection.validTo.toISOString(),
            daysRemaining: daysUntil(inspection.validTo),
          }),
        });
        warned += 1;
      }
    });

    // Claiming a lapsed policy mutates it. Leave that backlog untouched.
    if (!this.insuranceEnabled) return { warned, expired: 0, held: 0 };

    // Batches, each its own transaction, so a large backlog does not become
    // one long transaction holding every lapsed row. A batch shorter than the
    // limit means nothing is left.
    let expired = 0;
    for (;;) {
      if (options.shouldStop?.()) return { warned, expired, held: 0 };
      const batch = await this.repository.transaction(async (tx) => {
        const lapsed = await this.repository.claimLapsedPolicies(tx, EXPIRY_BATCH_SIZE);
        for (const policy of lapsed) {
          await this.repository.enqueueEvent(tx, {
            aggregateType: 'InsurancePolicy',
            aggregateId: policy.id,
            eventName: INSURANCE_EVENTS.INSURANCE_EXPIRED,
            topic: INSURANCE_TOPIC,
            organizationId: policy.organizationId,
            payload: validateInsurancePayload(INSURANCE_EVENTS.INSURANCE_EXPIRED, {
              assetId: policy.assetId,
              organizationId: policy.organizationId,
              policyId: policy.id,
              coverage: policy.coverage,
              validTo: policy.validTo.toISOString(),
            }),
          });
        }
        return lapsed.length;
      });
      expired += batch;
      if (batch < EXPIRY_BATCH_SIZE) break;
    }

    if (warned > 0 || expired > 0) {
      this.logger.log(`Expiry sweep: ${warned} warnings, ${expired} policies expired`);
    }

    // What the batches above skipped, and why: a lapsed policy whose stored
    // amount the database refuses to keep cannot be updated at all (#222 r1).
    // Skipped rather than failing its batch, so every other policy still
    // expires; reported on every run until an operator corrects it. Ids
    // only, never amounts (S-09).
    const held = await runUnscoped('scheduled platform-wide expiry sweep', () =>
      this.repository.findLapsedPoliciesWithInvalidAmount(HELD_POLICIES_LOGGED),
    );
    policiesExpiryHeldGauge.set({ service: SERVICE_NAME }, held.total);
    if (held.total > 0) {
      this.logger.error(
        `Expiry sweep: ${held.total} lapsed policies left ACTIVE, a stored amount is invalid ` +
          `(rule ${STORED_AMOUNT_INVALID}); correct them per ` +
          `docs/runbooks/database-bootstrap.md#asset-insurance-money-non-negative. ` +
          `First ${held.sample.length}: ${held.sample.map((p) => `${p.id} (${p.organizationId})`).join(', ')}`,
      );
    }

    return { warned, expired, held: held.total };
  }

  // =========================================================================

  /**
   * Locks the asset before a policy or inspection is filed under its owner.
   *
   * Refuses when the asset is no longer that organization's. A transfer that
   * committed after the caller's read would otherwise leave the new record
   * with the previous owner (audit L3-08). The transfer's compare-and-set
   * takes the same row, so the two are ordered.
   */
  private async lockOwned(
    tx: ExtendedPrismaClient,
    assetId: string,
    organizationId: string,
  ): Promise<{ ownershipGeneration: number }> {
    const locked = await this.repository.lockAsset(tx, assetId, organizationId, 'SHARE');
    if (!locked) throw RastaError.notFound('Asset', assetId);
    return locked;
  }
}

interface PolicyRow {
  id: string;
  policyNumber: string;
  insurerName: string;
  coverage: string;
  premiumMinor: bigint | null;
  insuredValueMinor: bigint | null;
  validFrom: Date;
  validTo: Date;
  status: string;
}

function toPolicyView(policy: PolicyRow): InsurancePolicyView {
  return {
    id: policy.id,
    policyNumber: policy.policyNumber,
    insurerName: policy.insurerName,
    coverage: policy.coverage,
    // Strings on the wire so large rial amounts survive JSON (ADR-022).
    premiumMinor: policy.premiumMinor?.toString() ?? null,
    insuredValueMinor: policy.insuredValueMinor?.toString() ?? null,
    validFrom: policy.validFrom.toISOString(),
    validTo: policy.validTo.toISOString(),
    status: policy.status,
    daysUntilExpiry: daysUntil(policy.validTo),
  };
}

interface InspectionRow {
  id: string;
  certificateNo: string;
  centerName: string | null;
  inspectedAt: Date;
  validTo: Date;
  result: string;
  notes: string | null;
}

function toInspectionView(inspection: InspectionRow): InspectionView {
  return {
    id: inspection.id,
    certificateNo: inspection.certificateNo,
    centerName: inspection.centerName,
    inspectedAt: inspection.inspectedAt.toISOString(),
    validTo: inspection.validTo.toISOString(),
    result: inspection.result,
    notes: inspection.notes,
    daysUntilExpiry: daysUntil(inspection.validTo),
  };
}

function matchesTimestamp(value: Date, iso: string): boolean {
  return value instanceof Date && value.getTime() === Date.parse(iso);
}

function daysUntil(date: Date): number {
  return Math.ceil((date.getTime() - Date.now()) / 86_400_000);
}
