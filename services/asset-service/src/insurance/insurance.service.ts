import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts/dist/common/money';
import { referenceId } from '@rasta/contracts/dist/common/text';
import type { DocumentLink } from './policy-list';
import type { InsuranceWindow } from '@rasta/contracts/dist/common/insurance-quotes';
import {
  COMPARISON_ONLY,
  InsuranceQuoteComparison,
  saleAdapterBinding,
  saleCapabilities,
  sameInsuranceWindow,
  type LocalInsuranceQuoteAdapters,
  type SaleAdapters,
} from './insurance-quote-comparison';
import {
  INSURANCE_QUOTE_ROLES,
  FixtureInsuranceComparison,
  fixtureSaleWindow,
  fixtureWindow,
  type InsuranceQuoteResponse,
  type NewSaleSelection,
} from './insurance-quotes';
import {
  insurancePolicyReceiptProof,
  insurancePolicyCompletionSchema,
  type InsurancePolicyCompletion,
  type InsurancePolicyReceipt,
} from '@rasta/contracts/dist/common/insurance-policy-receipt';
import {
  RastaError,
  assertRolesAdmitted,
  getContext,
  getOrganizationId,
  runUnscoped,
} from '@rasta/nest-common';
import { AssetRepository, isUniqueViolation } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import {
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
  hashRequest,
  responseBinding,
  type ClaimFence,
} from '../asset/idempotency';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import { LocalFixtureAcknowledgements } from './fixture-acknowledgements';
import {
  issuanceBeneficiary,
  readBeneficiaryIssuance,
  readPolicyIssuance,
  type BeneficiaryQuery,
  type BeneficiaryReply,
  type OfflinePolicyIssuanceSource,
  type PolicyIssuance,
} from './issuance-evidence';
import { NewSaleAttemptStore } from './new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  NewSaleIssuanceAdapter,
  newSaleReviewSchema,
  type FixtureAcknowledgementStore,
  type FixtureDispatchScenario,
  type InsuranceSimulationBody,
  type NewSaleProvider,
  type NewSaleReview,
  type NewSaleRecovery,
  type NewSaleStatus,
  type PendingSaleReview,
} from './new-sale-issuance';
import { STORED_AMOUNT_INVALID, negativeAmountRefusal } from './negative-amount';
import {
  POLICY_COMPARISON_FIELDS,
  verifyPolicy,
  type PolicyVerification,
  type PolicyVerificationAdapter,
} from './policy-verification';
import type { RenewalIssuanceProvider } from './renewal-issuance';
import { INSURANCE_EVENTS, validateInsurancePayload } from '../asset/events';
import { INSURANCE_TOPIC, SERVICE_NAME, type AssetEnv } from '../config/env';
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
 * Warning candidates or lapsed policies per transaction. Large enough that a
 * normal day's lapses take one batch, small enough that a backlog after an
 * outage does not hold thousands of row locks in one transaction.
 */
const EXPIRY_BATCH_SIZE = 200;
/** How many held policies the sweep's error names; the gauge has the full count. */
const HELD_POLICIES_LOGGED = 20;
const POLICY_DOCUMENT_CLASS = 'INSURANCE_POLICY';
const DOCUMENT_AMBIGUITY_THRESHOLD = 2;
// Private claim metadata. A legacy completion has no unambiguous snapshot time.
const recordedPolicySchema = insurancePolicyCompletionSchema.extend({
  recordedAt: z.iso.datetime(),
});
export type RecordedPolicy = z.infer<typeof recordedPolicySchema>;

interface ComparisonPolicy {
  id: string;
  insurerName: string;
  policyNumber: string;
  ownershipGeneration: number;
  coverage: string;
  status: string;
  validFrom: Date;
  validTo: Date;
}

type CheckedPolicy = ComparisonPolicy & Pick<PolicyRow, 'premiumMinor' | 'insuredValueMinor'>;

function hasRenewalIdentity(policy: ComparisonPolicy | undefined): boolean {
  return Boolean(policy?.insurerName?.trim() && policy.policyNumber?.trim());
}

const comparisonPolicySelect = {
  id: true,
  insurerName: true,
  policyNumber: true,
  organizationId: true,
  assetId: true,
  deletedAt: true,
  ownershipGeneration: true,
  coverage: true,
  status: true,
  validFrom: true,
  validTo: true,
} as const;

const checkedPolicySelect = {
  ...comparisonPolicySelect,
  premiumMinor: true,
  insuredValueMinor: true,
} as const;

// Include both sides of an amendment. Either interval can affect a renewal.
function coverageChanges(
  before: readonly CheckedPolicy[],
  after: readonly CheckedPolicy[],
): ComparisonPolicy[] {
  const previous = new Map(before.map((row) => [row.id, row]));
  const changes: ComparisonPolicy[] = [];
  for (const row of after) {
    const original = previous.get(row.id);
    if (
      original &&
      original.insurerName === row.insurerName &&
      original.policyNumber === row.policyNumber &&
      original.ownershipGeneration === row.ownershipGeneration &&
      original.coverage === row.coverage &&
      original.status === row.status &&
      original.premiumMinor === row.premiumMinor &&
      original.insuredValueMinor === row.insuredValueMinor &&
      original.validFrom.getTime() === row.validFrom.getTime() &&
      original.validTo.getTime() === row.validTo.getTime()
    ) {
      previous.delete(row.id);
    } else {
      changes.push(row);
    }
  }
  return [...previous.values(), ...changes];
}

// Coverage periods are half-open. Adjacent policies do not overlap.
function overlapsActiveCoverage(window: InsuranceWindow): (row: ComparisonPolicy) => boolean {
  const start = new Date(window.validFrom);
  const end = new Date(window.validTo);
  return (row) =>
    row.status === 'ACTIVE' &&
    row.coverage === window.coverage &&
    row.validFrom < end &&
    start < row.validTo;
}

const DAY_MS = 86_400_000;

type RenewalDecision =
  | { eligible: true; opensAt: string; window: InsuranceWindow }
  | { eligible: false; reason: 'INACTIVE' | 'EXPIRED' | 'UNSUPPORTED_COVERAGE'; opensAt?: never }
  | { eligible: false; reason: 'NOT_STARTED' | 'TOO_EARLY'; opensAt: string }
  | { eligible: false; reason: 'OVERLAP'; opensAt: string; blockingPolicyIds: string[] };

type DocumentCheck = { checkId: string; documentCheck: string; bearer: string };
type VerificationCheck = { checkId: string; verificationChecks: string; bearer: string };
type IssuanceCheck = BeneficiaryQuery & { bearer: string };

// Match the wire representation signed by the portal. A digest only narrows
// an already authorized dossier and cannot establish ownership or issuance.
function verificationSelector(
  organizationId: string,
  assetId: string,
  check: VerificationCheck | IssuanceCheck,
): (policy: PolicyRow) => boolean {
  const { checkId, bearer } = check;
  const issuance = 'issuanceCheck' in check;
  const purpose = issuance ? 'rasta:insurance-issuance:v1' : 'rasta:insurance-verification:v1';
  const checks = new Set(issuance ? [check.issuanceCheck] : check.verificationChecks.split('.'));
  const digest = (fields: readonly (string | null)[]): string =>
    createHmac('sha256', bearer).update(JSON.stringify(fields)).digest('base64url');
  return (policy) => {
    const row = toPolicyView(policy);
    const snapshot = digest([
      'rasta:insurance-policy:v1',
      organizationId,
      assetId,
      row.id,
      row.status,
      ...POLICY_COMPARISON_FIELDS.map((field) => row[field]),
      row.premiumMinor,
      row.insuredValueMinor,
    ]);
    return checks.has(digest([purpose, checkId, snapshot]));
  };
}
const documentReference = referenceId()
  .min(1)
  .max(64)
  .regex(/^\P{Bidi_Control}+$/u);

function documentLinkResult(
  selected: string,
  stored: string | null,
): DocumentLink['result'] | undefined {
  if (stored === null) return 'ABSENT';
  const parsed = documentReference.safeParse(stored);
  if (!parsed.success || parsed.data !== stored) return undefined;
  return stored === selected ? 'LINKED' : 'DIFFERENT';
}

type ListedPolicy = InsurancePolicyView & {
  verification?: PolicyVerification;
  issuance?: PolicyIssuance;
  documentLink?: DocumentLink;
  renewalEligible: boolean;
  renewalOpensAt?: string;
  renewalUnavailableReason?: Extract<RenewalDecision, { eligible: false }>['reason'];
  renewalBlockingPolicyIds?: string[];
};

type OwnershipBindings = { ownershipBinding: string; receiptBinding: string };

interface WarningCandidate {
  kind: 'policy' | 'inspection';
  id: string;
  assetId: string;
  organizationId: string;
}

// Match the database representation of validated amounts, including leading zeros.
function policyAmount(value: string | undefined): bigint | null {
  return value === undefined ? null : BigInt(value);
}

function matchesPolicyTerms(receipt: InsurancePolicyCompletion, dto: CreatePolicyDto): boolean {
  const from = new Date(dto.validFrom);
  const to = new Date(dto.validTo);
  return (
    receipt.policyNumber === dto.policyNumber &&
    receipt.insurerName === dto.insurerName &&
    receipt.coverage === dto.coverage &&
    receipt.premiumMinor === (policyAmount(dto.premiumMinor)?.toString() ?? null) &&
    receipt.insuredValueMinor === (policyAmount(dto.insuredValueMinor)?.toString() ?? null) &&
    from < to &&
    receipt.validFrom === from.toISOString() &&
    receipt.validTo === to.toISOString()
  );
}

function saleBindings(
  ownershipBinding: string,
  adapters: InsuranceQuoteComparison['newSaleAdapters'],
): NonNullable<InsuranceQuoteResponse['saleBindings']> {
  return {
    sampleA: saleAdapterBinding(ownershipBinding, 'sampleA', adapters?.sampleA),
    sampleB: saleAdapterBinding(ownershipBinding, 'sampleB', adapters?.sampleB),
  };
}

function currentOffers(
  offers: InsuranceQuoteResponse['offers'],
  isCurrent: (sample: keyof SaleAdapters) => boolean,
): InsuranceQuoteResponse['offers'] {
  // IDs survive restarts. An in-flight price is valid only for the instance that can dispatch it.
  return {
    sampleA: isCurrent('sampleA') ? offers.sampleA : { status: 'UNAVAILABLE' },
    sampleB: isCurrent('sampleB') ? offers.sampleB : { status: 'UNAVAILABLE' },
  };
}

@Injectable()
export class InsuranceService {
  private readonly logger = new Logger(InsuranceService.name);
  private readonly newSales: NewSaleIssuanceAdapter;
  private readonly pinnedQuoteAdapters?: SaleAdapters;
  readonly renewalAdapters?: SaleAdapters;

  constructor(
    private readonly repository: AssetRepository,
    private readonly assets: AssetService,
    private readonly expiryWarningDays: number,
    private readonly profile: AssetEnv['RASTA_PROVINCE_PROFILE'],
    private readonly quotes?: InsuranceQuoteComparison,
    private readonly verification?: PolicyVerificationAdapter,
    readonly simulationFixture?: Readonly<{
      acknowledgements: FixtureAcknowledgementStore;
      scenario?: FixtureDispatchScenario;
    }>,
    newSaleProvider: NewSaleProvider = new FixtureNewSaleProvider(
      simulationFixture?.acknowledgements,
      simulationFixture?.scenario,
    ),
    readonly renewalProvider?: RenewalIssuanceProvider,
    private readonly issuance?: OfflinePolicyIssuanceSource,
  ) {
    const adapters = quotes?.newSaleAdapters;
    this.renewalAdapters = adapters;
    this.pinnedQuoteAdapters = adapters && Object.freeze({ ...adapters });
    // Keep overlapping requests on one adapter. Each caller still checks access.
    this.newSales = new NewSaleIssuanceAdapter(
      this,
      newSaleProvider,
      IN_FLIGHT_WAIT_MS,
      new NewSaleAttemptStore(repository),
      this.pinnedQuoteAdapters,
    );
  }

  // =========================================================================
  // Policies
  // =========================================================================

  // Check before consulting the key and again after waiting for another writer.
  // Fresh writes still take the ownership lock inside the fenced transaction.
  async checkRecordAccess(assetId: string): Promise<{ organizationId: string }> {
    const { organizationId } = await this.ownedAsset(assetId);
    return { organizationId };
  }

  private async ownedAsset(assetId: string) {
    const organizationId = getOrganizationId();
    const asset = await this.repository.findById(assetId);
    if (
      !asset ||
      asset.id !== assetId ||
      asset.organizationId !== organizationId ||
      asset.deletedAt !== null
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    return asset;
  }

  async replayPolicy(
    assetId: string,
    dto: CreatePolicyDto,
    stored: unknown,
    key: string,
    binding?: string,
  ): Promise<RecordedPolicy> {
    this.assertInsuranceEnabled();
    await this.checkRecordAccess(assetId);
    // Verify the original ID and private snapshot before consulting a policy row.
    const parsed = recordedPolicySchema.safeParse(stored);
    if (
      !parsed.success ||
      binding !== responseBinding(RECORD_POLICY_ENDPOINT, key, { assetId, ...dto }, parsed.data)
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    return parsed.data;
  }

  get insuranceEnabled(): boolean {
    return this.profile?.modules.includes('insurance') === true;
  }

  assertInsuranceEnabled(): void {
    if (!this.insuranceEnabled) throw RastaError.forbidden('Insurance unavailable');
  }

  private comparisonAccess(): { organizationId: string; quotes: InsuranceQuoteComparison } {
    const { authType, userId, organizationId, roles } = getContext();
    if (!this.quotes || authType !== 'USER' || !userId || !organizationId) {
      throw RastaError.forbidden('Insurance comparison unavailable');
    }
    assertRolesAdmitted(roles, { required: INSURANCE_QUOTE_ROLES });
    return { organizationId, quotes: this.quotes };
  }

  private canCompare(): boolean {
    try {
      this.comparisonAccess();
      return true;
    } catch (error) {
      // Policy history remains readable by callers without the comparison role.
      if (error instanceof RastaError && error.status === 403) return false;
      throw error;
    }
  }

  async simulateNewSale(
    assetId: string,
    idempotencyKey: string,
    selection: InsuranceSimulationBody['selection'],
    operation: 'NEW_SALE_STATUS' | 'NEW_SALE_SIMULATION' = 'NEW_SALE_SIMULATION',
  ): Promise<NewSaleStatus> {
    const command = { assetId, idempotencyKey, selection };
    return this.auditNewSale(assetId, operation, () =>
      operation === 'NEW_SALE_STATUS'
        ? this.newSales.reviewStatus(command)
        : this.newSales.issue(command),
    );
  }

  async recoverNewSale(
    assetId: string,
    review?: NewSaleReview,
    choice?: string,
    includePriceChoices?: true,
    savedOnly?: true,
    pendingReview?: PendingSaleReview,
    quoteDay?: string,
  ): Promise<NewSaleRecovery> {
    if (review === undefined)
      return this.auditNewSale(assetId, 'NEW_SALE_RECOVERY', () =>
        this.newSales.recover(
          assetId,
          undefined,
          choice,
          includePriceChoices,
          savedOnly,
          pendingReview,
          quoteDay,
        ),
      );

    return this.auditNewSale<NewSaleRecovery>(assetId, 'NEW_SALE_REVIEW_RECOVERY', async () => {
      const target = newSaleReviewSchema.safeParse(review);
      if (
        pendingReview ||
        quoteDay !== undefined ||
        savedOnly ||
        includePriceChoices ||
        !target.success ||
        !target.data.selection.adapterBinding
      )
        throw RastaError.validation([], 'Invalid new-sale review');
      const { selection, attemptReference } = target.data;
      const { ownershipBinding, saleBindings } = await this.newSaleStatusAccess(assetId);
      // A replacement simulator still requires an exact attempt reference.
      // A retired offer can only return an already sealed receipt.
      const current = saleBindings[selection.sample];
      if (!attemptReference && current !== COMPARISON_ONLY && current !== selection.adapterBinding)
        return { status: 'UNVERIFIED' };
      return this.newSales.recover(assetId, { ...target.data, ownershipBinding }, choice);
    });
  }

  private async auditNewSale<T extends NewSaleStatus | NewSaleRecovery>(
    assetId: string,
    operation:
      'NEW_SALE_STATUS' | 'NEW_SALE_SIMULATION' | 'NEW_SALE_RECOVERY' | 'NEW_SALE_REVIEW_RECOVERY',
    run: () => Promise<T>,
  ): Promise<T> {
    const { userId, organizationId, requestId, correlationId } = getContext();
    let result: T | undefined;
    try {
      result = await run();
      return result;
    } finally {
      this.logger.log({
        action: 'insurance.new-sale.simulation',
        operation,
        userId,
        organizationId,
        assetId,
        requestId,
        correlationId,
        status: result?.status ?? 'FAILED',
      });
    }
  }

  // A past dispatch is bound to the reviewed offer. Only ownership and the
  // configured adapter identity are live inputs to a status read.
  async newSaleStatusAccess(
    assetId: string,
    reviewedOwnership?: string,
  ): Promise<{
    ownershipBinding: string;
    ownershipGeneration: number;
    saleBindings: NonNullable<InsuranceQuoteResponse['saleBindings']>;
  }> {
    this.assertInsuranceEnabled();
    const { organizationId, quotes } = this.comparisonAccess();
    const { ownershipBinding, ownershipGeneration } = await this.comparisonContext({
      organizationId,
      assetId,
      renewalPolicyId: undefined,
      reviewedOwnership,
      includeOverlap: false,
      bindOwnership: true,
    });
    if (!ownershipBinding) throw RastaError.notFound('Asset', assetId);
    return {
      ownershipBinding,
      ownershipGeneration,
      saleBindings: saleBindings(ownershipBinding, quotes.newSaleAdapters),
    };
  }

  // Receipt discovery has no browser binding to compare. Derive it from
  // current ownership, including the authenticated actor and transfer history.
  async renewalReceiptContext(
    assetId: string,
    renewalPolicyId: string,
  ): Promise<OwnershipBindings & { window: InsuranceWindow; renewalWindowClosed?: true }> {
    this.assertInsuranceEnabled();
    const { organizationId } = this.comparisonAccess();
    const { ownershipBinding, receiptBinding, window, renewalWindowClosed } =
      await this.comparisonContext({
        organizationId,
        assetId,
        renewalPolicyId,
        reviewedOwnership: undefined,
        purpose: 'RECEIPT',
        includeOverlap: false,
        bindOwnership: true,
      });
    if (!ownershipBinding || !receiptBinding) throw RastaError.notFound('Asset', assetId);
    return {
      ownershipBinding,
      receiptBinding,
      window,
      ...(renewalWindowClosed && { renewalWindowClosed }),
    };
  }

  async assertRenewalStatusAccess(
    assetId: string,
    renewalPolicyId: string,
    reviewedOwnership: number | string,
    selection: NewSaleSelection,
    purpose: 'RECEIPT' | 'RECONCILE' = 'RECONCILE',
  ): Promise<OwnershipBindings> {
    this.assertInsuranceEnabled();
    const { organizationId, quotes } = this.comparisonAccess();
    const { window } = selection;
    const current = await this.comparisonContext({
      organizationId,
      assetId,
      renewalPolicyId,
      reviewedOwnership,
      purpose: typeof reviewedOwnership === 'string' ? purpose : 'RECONCILE',
      includeOverlap: false,
      bindOwnership: true,
    });
    if (!current.ownershipBinding || !current.receiptBinding)
      throw RastaError.notFound('Asset', assetId);
    if (!sameInsuranceWindow(current.window, window)) {
      throw RastaError.businessRule('Insurance comparison window changed.');
    }
    // Reject impossible legacy prices before an attempt read. Injected adapters
    // can reprice, so their original terms are established by the request hash.
    if (typeof reviewedOwnership === 'number' && quotes instanceof FixtureInsuranceComparison) {
      const fixed = quotes.fixedOffers[selection.sample];
      if (fixed && hashRequest(selection.offer) !== hashRequest(fixed)) {
        throw RastaError.businessRule('Insurance offer changed or unavailable');
      }
    }
    return { ownershipBinding: current.ownershipBinding, receiptBinding: current.receiptBinding };
  }

  isCurrentRenewalAdapter(
    sample: keyof SaleAdapters,
    pinned: SaleAdapters[keyof SaleAdapters] | undefined,
  ): boolean {
    // Pricing methods are bound at construction. Recheck both registries even
    // when a replacement has the same stable ID and identical terms.
    return (
      this.pinnedQuoteAdapters?.[sample] === pinned &&
      this.quotes?.newSaleAdapters?.[sample] === pinned &&
      this.renewalAdapters?.[sample] === pinned
    );
  }

  async compareQuotes(
    assetId: string,
    renewalPolicyId?: string,
    reviewedOwnership?: number | string,
    includeOverlap = false,
    bindOwnership = false,
  ): Promise<InsuranceQuoteResponse> {
    this.assertInsuranceEnabled();
    const { organizationId, quotes } = this.comparisonAccess();
    const adapters = this.pinnedQuoteAdapters;
    const capabilities = saleCapabilities(
      renewalPolicyId === undefined ? adapters : this.renewalAdapters,
    );
    const bindSale = renewalPolicyId === undefined && (includeOverlap || !!adapters);
    const request = {
      organizationId,
      assetId,
      renewalPolicyId,
      reviewedOwnership,
      includeOverlap,
      bindOwnership: bindOwnership || bindSale,
    };
    const initial = await this.comparisonContext(request);
    const bindings =
      bindSale && initial.ownershipBinding
        ? saleBindings(initial.ownershipBinding, adapters)
        : undefined;
    const comparison = await quotes.compareWindow(initial.window);

    // Recheck the ownership episode and policy eligibility after both providers settle.
    const current = await this.comparisonContext(request, initial.ownershipGeneration);
    if (
      initial.ownershipBinding !== current.ownershipBinding ||
      (bindSale && !current.ownershipBinding)
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    if (
      !sameInsuranceWindow(initial.window, current.window) ||
      !sameInsuranceWindow(comparison.window, current.window)
    ) {
      throw RastaError.businessRule('Insurance comparison window changed.');
    }
    return {
      ...comparison,
      offers: currentOffers(comparison.offers, (sample) =>
        renewalPolicyId === undefined
          ? adapters?.[sample] === this.quotes?.newSaleAdapters?.[sample]
          : this.isCurrentRenewalAdapter(sample, adapters?.[sample]),
      ),
      ...(current.coverageOverlap && { coverageOverlap: true }),
      ...(bindOwnership && { ownershipBinding: current.ownershipBinding }),
      ...(bindings && { saleBindings: bindings }),
      ...(capabilities && { saleCapabilities: capabilities }),
    };
  }

  private async comparisonContext(
    request: {
      organizationId: string;
      assetId: string;
      renewalPolicyId: string | undefined;
      reviewedOwnership: number | string | undefined;
      includeOverlap: boolean;
      bindOwnership: boolean;
      purpose?: 'RECEIPT' | 'RECONCILE';
    },
    expectedGeneration?: number,
  ): Promise<{
    ownershipGeneration: number;
    window: InsuranceWindow;
    renewalWindowClosed?: true;
    coverageOverlap?: boolean;
    ownershipBinding?: string;
    receiptBinding?: string;
  }> {
    const {
      organizationId,
      assetId,
      renewalPolicyId,
      reviewedOwnership,
      includeOverlap,
      bindOwnership,
    } = request;
    const needsBinding = bindOwnership || typeof reviewedOwnership === 'string';
    const includePolicies = renewalPolicyId !== undefined || includeOverlap;
    const asset = await this.repository.client.asset.findFirst({
      where: { id: assetId, organizationId, deletedAt: null },
      select: {
        organizationId: true,
        status: true,
        ownershipGeneration: true,
        ...(needsBinding && {
          transfers: {
            where: { organizationId, assetId },
            select: { id: true },
            orderBy: { id: 'asc' as const },
          },
        }),
        policies: !includePolicies
          ? false
          : {
              where: {
                organizationId,
                assetId,
                deletedAt: null,
                OR: [
                  ...(renewalPolicyId === undefined ? [] : [{ id: renewalPolicyId }]),
                  { coverage: 'THIRD_PARTY', status: 'ACTIVE', validTo: { gt: new Date() } },
                ],
              },
              select: {
                ...comparisonPolicySelect,
                insurerName: renewalPolicyId !== undefined,
                policyNumber: renewalPolicyId !== undefined,
              },
            },
      },
    });
    if (
      !asset ||
      asset.organizationId !== organizationId ||
      asset.status === 'DECOMMISSIONED' ||
      !Number.isSafeInteger(asset.ownershipGeneration) ||
      asset.ownershipGeneration < 0 ||
      (expectedGeneration !== undefined && expectedGeneration !== asset.ownershipGeneration)
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    // New sales and renewals must stay in the same ownership episode, even
    // when the asset has since returned to the original organization.
    const { ownershipGeneration } = asset;
    if (typeof reviewedOwnership === 'number' && reviewedOwnership !== ownershipGeneration) {
      throw RastaError.notFound('Asset', assetId);
    }
    const policies = includePolicies
      ? asset.policies.filter(
          (row) =>
            row.organizationId === organizationId &&
            row.assetId === assetId &&
            row.deletedAt === null,
        )
      : [];
    const policy =
      renewalPolicyId === undefined
        ? undefined
        : policies.find((row) => row.id === renewalPolicyId);
    if (renewalPolicyId !== undefined && !hasRenewalIdentity(policy)) {
      throw RastaError.notFound('Asset', assetId);
    }
    const bindings = needsBinding ? this.verifyOwnershipHistory(request, asset, policy) : undefined;
    const ownership = { ownershipGeneration, ...(bindOwnership && bindings) };
    const now = new Date();
    if (!policy) {
      const window = fixtureSaleWindow(now);
      if (!includeOverlap) return { ...ownership, window };
      const overlaps = overlapsActiveCoverage(window);
      const warn = policies.some(
        (row) => row.ownershipGeneration === asset.ownershipGeneration && overlaps(row),
      );
      return { ...ownership, window, coverageOverlap: warn };
    }
    const decision = this.renewalDecision(asset.ownershipGeneration, policy, policies, now);
    if (!decision) throw RastaError.notFound('Asset', assetId);
    if (!decision.eligible) {
      // A closed sales window does not invalidate an already recorded receipt.
      if (
        request.purpose === 'RECEIPT' &&
        policy.coverage === 'THIRD_PARTY' &&
        (policy.status === 'ACTIVE' || policy.status === 'EXPIRED') &&
        (decision.reason === 'EXPIRED' ||
          decision.reason === 'TOO_EARLY' ||
          decision.reason === 'OVERLAP')
      ) {
        return { ...ownership, window: fixtureWindow(policy.validTo), renewalWindowClosed: true };
      }
      throw RastaError.businessRule(
        decision.reason === 'OVERLAP'
          ? 'An existing policy overlaps the renewal window.'
          : 'Policy is not eligible for a renewal comparison.',
      );
    }
    return { ...ownership, window: decision.window };
  }

  private verifyOwnershipHistory(
    {
      organizationId,
      assetId,
      reviewedOwnership,
    }: {
      organizationId: string;
      assetId: string;
      reviewedOwnership?: number | string;
    },
    asset: { ownershipGeneration: number; transfers?: readonly { id: string }[] },
    policy: Pick<ComparisonPolicy, 'id' | 'insurerName' | 'policyNumber' | 'validFrom'> | undefined,
  ): OwnershipBindings {
    // Transfer history moves with the asset (ADR-012). Each change appends one
    // unique ID, even on a return at the same timestamp. Refuse a torn read.
    // Hash the IDs instead of the easily enumerable generation counter.
    if (asset.transfers?.length !== asset.ownershipGeneration) {
      throw RastaError.notFound('Asset', assetId);
    }
    // Keep an adapter-independent digest of the same scoped read for sealed
    // receipts. Only the original, adapter-bound review leaves this service.
    const owner = [
      'rasta:insurance-ownership:v1',
      organizationId,
      getContext().userId,
      assetId,
      // Expiry is checked through the window. Bind the exact source even if its ID and dates survive a correction.
      policy
        ? [policy.id, policy.validFrom.toISOString(), policy.insurerName, policy.policyNumber]
        : null,
      asset.transfers.map(({ id }) => id),
    ];
    const digest = (fields: readonly unknown[]): string =>
      createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
    const receiptBinding = digest(owner);
    const pair = policy ? this.renewalAdapters : undefined;
    const capabilities = saleCapabilities(pair);
    const ownershipBinding = pair
      ? digest([
          ...owner,
          pair.sampleA.adapterId,
          pair.sampleB.adapterId,
          ...(capabilities ? [capabilities] : []),
        ])
      : receiptBinding;
    if (typeof reviewedOwnership === 'string') {
      const provided = Buffer.from(reviewedOwnership);
      if (
        provided.length !== ownershipBinding.length ||
        !timingSafeEqual(provided, Buffer.from(ownershipBinding))
      ) {
        throw RastaError.notFound('Asset', assetId);
      }
    }
    return { ownershipBinding, receiptBinding };
  }

  private renewalDecision(
    generation: number,
    policy: ComparisonPolicy,
    policies: readonly ComparisonPolicy[],
    now: Date,
    changes: readonly ComparisonPolicy[] = [],
  ): RenewalDecision | undefined {
    if (!this.assets.policyCountsForCurrentOwner(generation, policy) || !hasRenewalIdentity(policy))
      return undefined;
    if (policy.status === 'EXPIRED' || now >= policy.validTo) {
      return { eligible: false, reason: 'EXPIRED' };
    }
    if (policy.status !== 'ACTIVE') return { eligible: false, reason: 'INACTIVE' };
    if (policy.coverage !== 'THIRD_PARTY') {
      return { eligible: false, reason: 'UNSUPPORTED_COVERAGE' };
    }

    // Intersect the configured warning period with the policy's [from, to) interval.
    const opening = Math.max(
      policy.validFrom.getTime(),
      policy.validTo.getTime() - this.expiryWarningDays * DAY_MS,
    );
    const opensAt = new Date(opening).toISOString();
    if (now.getTime() < opening) {
      return {
        eligible: false,
        reason: now < policy.validFrom ? 'NOT_STARTED' : 'TOO_EARLY',
        opensAt,
      };
    }

    const window = fixtureWindow(policy.validTo);
    const overlaps = overlapsActiveCoverage(window);
    const blocksRenewal = (row: ComparisonPolicy): boolean =>
      row.id !== policy.id &&
      overlaps(row) &&
      this.assets.policyCountsForCurrentOwner(generation, row);
    // A changed blocker cannot be linked reliably in the original dossier.
    if (changes.some(blocksRenewal)) return undefined;
    const blockers = policies.filter(blocksRenewal);
    if (blockers.length) {
      // Q-66 may carry coverage across a transfer. Never link records across owners.
      const blockingPolicyIds =
        policy.ownershipGeneration === generation
          ? blockers.filter((row) => row.ownershipGeneration === generation).map((row) => row.id)
          : [];
      return { eligible: false, reason: 'OVERLAP', opensAt, blockingPolicyIds };
    }
    return { eligible: true, window, opensAt };
  }

  // Resolve only within the live dossier. The query contains neither a file ID
  // nor a stable fingerprint, and an inaccessible selection proves nothing.
  private async selectedDocument(
    organizationId: string,
    assetId: string,
    check: DocumentCheck,
  ): Promise<string | undefined> {
    const where = { organizationId, assetId, deletedAt: null };
    const select = {
      documentId: true,
      kind: true,
      organizationId: true,
      assetId: true,
      deletedAt: true,
    } as const;
    const refs = await this.repository.client.assetDocumentRef.findMany({ where, select });
    const uniquePolicyDocument = (candidates: typeof refs): string | undefined => {
      const ref = candidates[0];
      return candidates.length === 1 &&
        ref?.organizationId === organizationId &&
        ref.assetId === assetId &&
        ref.deletedAt === null &&
        ref.kind === POLICY_DOCUMENT_CLASS
        ? ref.documentId
        : undefined;
    };
    const supplied = Buffer.from(check.documentCheck);
    const matches = refs.filter(({ documentId }) => {
      const expected = createHmac('sha256', check.bearer)
        .update(
          JSON.stringify([
            'rasta:insurance-document:v1',
            organizationId,
            assetId,
            check.checkId,
            documentId,
          ]),
        )
        .digest('base64url');
      return timingSafeEqual(Buffer.from(expected), supplied);
    });
    const documentId = uniquePolicyDocument(matches);
    if (!documentId) return undefined;
    const parsed = documentReference.safeParse(documentId);
    if (!parsed.success || parsed.data !== documentId) return undefined;
    try {
      const document = await this.assets.assertDocumentIsTheirs(
        organizationId,
        assetId,
        documentId,
      );
      if (document.documentClass !== POLICY_DOCUMENT_CLASS) return undefined;
    } catch (error) {
      if (error instanceof RastaError) return undefined;
      throw error;
    }
    // The local association may have disappeared or become ambiguous during the lookup.
    const current = await this.repository.client.assetDocumentRef.findMany({
      where: { ...where, documentId },
      select,
      take: DOCUMENT_AMBIGUITY_THRESHOLD,
    });
    return uniquePolicyDocument(current) === documentId ? documentId : undefined;
  }

  private async policyDossier(assetId: string) {
    this.assertInsuranceEnabled();
    const { organizationId, ownershipGeneration, status } = await this.ownedAsset(assetId);
    if (!Number.isSafeInteger(ownershipGeneration) || ownershipGeneration < 0) {
      throw RastaError.notFound('Asset', assetId);
    }

    const where = { assetId, organizationId, deletedAt: null };
    const rows = await this.repository.client.insurancePolicy.findMany({
      where,
      orderBy: { validTo: 'desc' },
    });

    // Validate the whole dossier before projecting premiums. A transfer updates
    // the tenant but preserves the generation in which a policy was recorded (Q-66).
    const assertDossier = (
      policies: readonly Pick<
        (typeof rows)[number],
        'id' | 'assetId' | 'organizationId' | 'deletedAt'
      >[],
    ): void => {
      const ids = new Set<string>();
      for (const row of policies) {
        if (
          !row ||
          row.assetId !== assetId ||
          row.organizationId !== organizationId ||
          row.deletedAt !== null ||
          ids.has(row.id)
        ) {
          throw RastaError.notFound('Asset', assetId);
        }
        ids.add(row.id);
      }
    };
    assertDossier(rows);
    // A transfer and return can leave the tenant unchanged.
    const recheckOwner = async (): Promise<boolean> => {
      const current = await this.ownedAsset(assetId);
      if (
        current.organizationId !== organizationId ||
        current.ownershipGeneration !== ownershipGeneration
      ) {
        throw RastaError.notFound('Asset', assetId);
      }
      return current.status !== 'DECOMMISSIONED';
    };
    return {
      organizationId,
      ownershipGeneration,
      status,
      rows,
      where,
      assertDossier,
      recheckOwner,
    };
  }

  async beneficiaryIssuance(assetId: string, check: IssuanceCheck): Promise<BeneficiaryReply> {
    this.assertInsuranceEnabled();
    const { organizationId } = this.comparisonAccess();
    const userId = issuanceBeneficiary(organizationId);
    if (!userId || !this.profile?.modules.includes('rewards')) {
      throw RastaError.forbidden('Insurance issuance unavailable');
    }
    const unavailable = { source: 'OFFLINE', status: 'UNAVAILABLE' } as const;
    const dossier = await this.policyDossier(assetId);
    if (dossier.organizationId !== organizationId || dossier.status === 'DECOMMISSIONED')
      return unavailable;
    const matches = verificationSelector(organizationId, assetId, check);
    const candidates = dossier.rows.filter(
      (row) => row.ownershipGeneration === dossier.ownershipGeneration && matches(row),
    );
    const [policy] = candidates;
    if (!policy || candidates.length !== 1) return unavailable;

    const evidence = await readBeneficiaryIssuance(this.issuance, policy, check.checkId);
    // The policy can be amended or removed while the offline source is answering.
    // Recheck the price as well as identity, coverage, period and ownership.
    const current = await this.repository.client.insurancePolicy.findMany({
      where: { ...dossier.where, id: policy.id },
      select: checkedPolicySelect,
    });
    dossier.assertDossier(current);
    if (
      !(await dossier.recheckOwner()) ||
      !this.canCompare() ||
      issuanceBeneficiary(organizationId) !== userId ||
      current.length !== 1 ||
      coverageChanges([policy], current).length
    )
      return unavailable;
    return evidence;
  }

  async listPolicies(
    assetId: string,
    check?: DocumentCheck | VerificationCheck,
  ): Promise<ListedPolicy[]> {
    const {
      organizationId,
      ownershipGeneration,
      status,
      rows,
      where,
      assertDossier,
      recheckOwner,
    } = await this.policyDossier(assetId);
    // History is broader than comparison access. Never consult evidence for a prior owner.
    const mayVerify = status !== 'DECOMMISSIONED' && this.canCompare();
    const matches =
      check && 'verificationChecks' in check
        ? verificationSelector(organizationId, assetId, check)
        : undefined;
    const candidates = mayVerify
      ? rows.filter(
          (row) => row.ownershipGeneration === ownershipGeneration && (!matches || matches(row)),
        )
      : [];
    const checks = new Map(
      await Promise.all(
        candidates.map(
          async (row) =>
            [
              row.id,
              await Promise.all([
                verifyPolicy(this.verification, row),
                readPolicyIssuance(this.issuance, row),
              ]),
            ] as const,
        ),
      ),
    );

    const checked = checks.size > 0;
    const selected =
      check && 'documentCheck' in check && checked
        ? await this.selectedDocument(organizationId, assetId, check)
        : undefined;
    // Recheck the source and any requested document association after all evidence lookups.
    let changes: ComparisonPolicy[] = [];
    let currentDocuments: ReadonlyMap<string, string | null> | undefined;
    if (checked) {
      const coverage = await this.repository.client.insurancePolicy.findMany({
        where,
        select: {
          ...checkedPolicySelect,
          ...(selected && { documentId: true }),
        },
      });
      assertDossier(coverage);
      changes = coverageChanges(rows, coverage);
      if (selected) {
        currentDocuments = new Map(coverage.map(({ id, documentId }) => [id, documentId]));
      }
    }
    const activeOwner = await recheckOwner();
    const now = new Date();
    const canCompare = mayVerify && activeOwner && this.canCompare();
    const changedIds = new Set(changes.map(({ id }) => id));
    // A targeted read must not return stale history or identify unselected blockers.
    const visible = matches
      ? candidates.filter((row) => canCompare && !changedIds.has(row.id))
      : rows;
    return visible.map((row) => {
      const history = toPolicyView(row, now.getTime());
      // Keep the history snapshot, but never attach evidence to removed or amended coverage.
      if (!canCompare || changedIds.has(row.id)) return { ...history, renewalEligible: false };

      const [verification, issuance] = checks.get(row.id) ?? [];
      // A changed attachment invalidates only this comparison, independently of coverage.
      const result =
        verification && selected && currentDocuments?.get(row.id) === row.documentId
          ? documentLinkResult(selected, row.documentId)
          : undefined;
      const decision = this.renewalDecision(ownershipGeneration, row, rows, now, changes);
      return {
        ...history,
        ...(verification ? { verification, issuance } : {}),
        ...(check && result
          ? { documentLink: { checkId: check.checkId, policyId: row.id, result } }
          : {}),
        renewalEligible: decision?.eligible === true,
        ...(decision?.opensAt ? { renewalOpensAt: decision.opensAt } : {}),
        ...(decision && !decision.eligible ? { renewalUnavailableReason: decision.reason } : {}),
        ...(!matches &&
        decision &&
        'blockingPolicyIds' in decision &&
        decision.blockingPolicyIds.length
          ? { renewalBlockingPolicyIds: decision.blockingPolicyIds }
          : {}),
      };
    });
  }

  private verifiedPolicy(dto: CreatePolicyDto, stored: unknown): RecordedPolicy {
    const view = recordedPolicySchema.safeParse(stored);
    if (!view.success || !matchesPolicyTerms(view.data, dto))
      throw RastaError.internal('Insurance policy receipt could not be verified');
    return view.data;
  }

  /** Reconstruct the original countdown from the policy, independently of the claim JSON. */
  private async verifiedCompletion(
    assetId: string,
    dto: CreatePolicyDto,
    stored: unknown,
  ): Promise<InsurancePolicyCompletion> {
    const { recordedAt, ...view } = this.verifiedPolicy(dto, stored);
    const organizationId = getOrganizationId();
    const createdBy = getContext().userId ?? 'SYSTEM';
    const policy = await this.repository.client.insurancePolicy.findFirst({
      where: {
        organizationId,
        createdBy,
        asset: { organizationId, deletedAt: null },
        assetId,
        id: view.id,
        deletedAt: null,
        policyNumber: dto.policyNumber,
        insurerName: dto.insurerName,
        coverage: dto.coverage,
        premiumMinor: policyAmount(dto.premiumMinor),
        insuredValueMinor: policyAmount(dto.insuredValueMinor),
        validFrom: new Date(dto.validFrom),
        validTo: new Date(dto.validTo),
        documentId: dto.documentId ?? null,
      },
    });
    if (
      policy?.id !== view.id ||
      policy.organizationId !== organizationId ||
      policy.assetId !== assetId ||
      policy.createdBy !== createdBy ||
      policy.deletedAt !== null ||
      policy.documentId !== (dto.documentId ?? null) ||
      policy.policyNumber !== view.policyNumber ||
      policy.insurerName !== view.insurerName ||
      policy.coverage !== view.coverage ||
      policy.premiumMinor !== policyAmount(dto.premiumMinor) ||
      policy.insuredValueMinor !== policyAmount(dto.insuredValueMinor) ||
      !matchesTimestamp(policy.validFrom, view.validFrom) ||
      !matchesTimestamp(policy.validTo, view.validTo) ||
      !(policy.createdAt instanceof Date) ||
      policy.createdAt.getTime() !== Date.parse(recordedAt) ||
      policy.createdAt >= policy.validTo ||
      view.daysUntilExpiry !== daysUntil(policy.validTo, policy.createdAt.getTime())
    )
      throw RastaError.internal('Insurance policy receipt could not be verified');
    return view;
  }

  async signPolicyReceipt(
    assetId: string,
    key: string,
    dto: CreatePolicyDto,
    stored: unknown,
    accessToken: string,
  ): Promise<InsurancePolicyReceipt> {
    this.assertInsuranceEnabled();
    const view = await this.verifiedCompletion(assetId, dto, stored);
    return {
      ...view,
      receiptProof: insurancePolicyReceiptProof(
        getOrganizationId(),
        assetId,
        key,
        view,
        accessToken,
      ),
    };
  }

  /** Commit the verified view with the policy, outbox and timeline. Sign only after commit. */
  async recordPolicy(
    assetId: string,
    dto: CreatePolicyDto,
    fence?: ClaimFence<RecordedPolicy>,
  ): Promise<RecordedPolicy> {
    this.assertInsuranceEnabled();
    const asset = await this.checkRecordAccess(assetId);

    const validFrom = new Date(dto.validFrom);
    const validTo = new Date(dto.validTo);
    const premiumMinor = policyAmount(dto.premiumMinor);
    const insuredValueMinor = policyAmount(dto.insuredValueMinor);

    const assertNotExpired = (at: Date): void => {
      if (validTo <= at) {
        throw RastaError.businessRule(
          'This policy has already expired. Record the current policy instead.',
          { rule: 'POLICY_ALREADY_EXPIRED', validTo: dto.validTo },
        );
      }
    };
    assertNotExpired(new Date());

    // Keep the document-service call outside the transaction so it holds neither lock.
    const { documentId } = dto;
    if (documentId !== undefined) {
      const document = await this.assets.assertDocumentIsTheirs(
        asset.organizationId,
        assetId,
        documentId,
      );
      if (document.documentClass !== POLICY_DOCUMENT_CLASS) throw RastaError.notFound('Document');
    }

    const policyId = `INS_${ulid()}`;
    const actor = getContext().userId ?? 'SYSTEM';

    return this.repository.transaction(async (tx) => {
      // The claim is locked by its token before anything else, so a recording
      // whose claim lapsed and was re-taken by a retry commits nothing.
      await fence?.hold(tx);
      const { ownershipGeneration } = await this.lockOwned(tx, assetId, asset.organizationId);

      // The document lookup or either lock may have taken us past validTo.
      const recordedAt = new Date();
      assertNotExpired(recordedAt);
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
            premiumMinor,
            insuredValueMinor,
            validFrom: new Date(validFrom),
            validTo: new Date(validTo),
            documentId: documentId ?? null,
            status: 'ACTIVE',
            createdAt: new Date(recordedAt),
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

      // The receipt proof cannot attest to the insert, its document or the
      // locked generation. Reject a different row before either projection.
      if (
        !row ||
        row.id !== policyId ||
        row.createdBy !== actor ||
        row.organizationId !== asset.organizationId ||
        row.assetId !== assetId ||
        row.ownershipGeneration !== ownershipGeneration ||
        row.documentId !== (documentId ?? null) ||
        row.status !== 'ACTIVE' ||
        row.deletedAt !== null ||
        !(row.createdAt instanceof Date) ||
        row.createdAt.getTime() !== recordedAt.getTime() ||
        row.policyNumber !== dto.policyNumber ||
        row.insurerName !== dto.insurerName ||
        row.coverage !== dto.coverage ||
        row.premiumMinor !== premiumMinor ||
        row.insuredValueMinor !== insuredValueMinor ||
        !(row.validFrom instanceof Date) ||
        row.validFrom.getTime() !== validFrom.getTime() ||
        !(row.validTo instanceof Date) ||
        row.validTo.getTime() !== validTo.getTime()
      ) {
        throw RastaError.internal('Insurance policy insert could not be verified');
      }
      const view = this.verifiedPolicy(dto, {
        ...toPolicyView(row, recordedAt.getTime()),
        recordedAt: recordedAt.toISOString(),
      });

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
        amountMinor: premiumMinor,
        detail: { coverage: dto.coverage, policyNumber: dto.policyNumber },
        occurredAt: validFrom,
      });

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
    const { organizationId } = await this.checkRecordAccess(assetId);

    const rows = await this.repository.client.technicalInspection.findMany({
      where: { assetId, organizationId },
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
   * Discovery supplies only candidate keys. Each batch locks and rechecks
   * ownership and eligibility before writing warnings. A transfer that won
   * the race leaves the new owner's warning for the next sweep.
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
    // Technical inspections run independently of the validated insurance opt-in.
    const insuranceEnabled = this.insuranceEnabled;
    const [expiringPolicies, expiringInspections] = await Promise.all([
      insuranceEnabled
        ? runUnscoped('scheduled platform-wide expiry sweep', () =>
            this.repository.findPoliciesExpiringWithin(this.expiryWarningDays),
          )
        : [],
      runUnscoped('scheduled platform-wide expiry sweep', () =>
        this.repository.findInspectionsExpiringWithin(this.expiryWarningDays),
      ),
    ]);

    const candidates: WarningCandidate[] = [
      ...expiringPolicies.map((row) => ({ ...row, kind: 'policy' as const })),
      ...expiringInspections.map((row) => ({ ...row, kind: 'inspection' as const })),
    ];
    let warned = 0;
    for (let start = 0; start < candidates.length; start += EXPIRY_BATCH_SIZE) {
      if (options.shouldStop?.()) return { warned, expired: 0, held: 0 };
      const batch = candidates.slice(start, start + EXPIRY_BATCH_SIZE);
      warned += await this.repository.transaction(async (tx) => {
        let count = 0;
        for (const candidate of batch) {
          if (await this.enqueueWarning(tx, candidate)) count += 1;
        }
        return count;
      });
    }

    if (!insuranceEnabled) {
      if (warned > 0) this.logger.log(`Expiry sweep: ${warned} inspection warnings`);
      return { warned, expired: 0, held: 0 };
    }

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

  private async enqueueWarning(
    tx: ExtendedPrismaClient,
    { kind, id, assetId, organizationId }: WarningCandidate,
  ): Promise<boolean> {
    // Match transfer's lock order. Both locks last through the outbox commit.
    if (!(await this.repository.lockAsset(tx, assetId, organizationId, 'SHARE'))) return false;

    if (kind === 'policy') {
      const [policy] = await tx.$queryRaw<
        { status: string; deletedAt: Date | null; validTo: Date; insurerName: string }[]
      >`
        SELECT status::text AS status, deleted_at AS "deletedAt",
               valid_to AS "validTo", insurer_name AS "insurerName"
        FROM insurance_policy
        WHERE id = ${id} AND asset_id = ${assetId} AND organization_id = ${organizationId}
        FOR SHARE`;
      if (!policy || policy.status !== 'ACTIVE' || policy.deletedAt !== null) return false;
      const daysRemaining = daysUntil(policy.validTo);
      if (!(daysRemaining > 0 && daysRemaining <= this.expiryWarningDays)) return false;

      await this.repository.enqueueEvent(tx, {
        aggregateType: 'InsurancePolicy',
        aggregateId: id,
        eventName: INSURANCE_EVENTS.INSURANCE_EXPIRING,
        topic: INSURANCE_TOPIC,
        organizationId,
        payload: validateInsurancePayload(INSURANCE_EVENTS.INSURANCE_EXPIRING, {
          assetId,
          organizationId,
          policyId: id,
          insurerName: policy.insurerName,
          validTo: policy.validTo.toISOString(),
          daysRemaining,
        }),
      });
      return true;
    }

    const [inspection] = await tx.$queryRaw<{ result: string; validTo: Date }[]>`
      SELECT result::text AS result, valid_to AS "validTo"
      FROM technical_inspection
      WHERE id = ${id} AND asset_id = ${assetId} AND organization_id = ${organizationId}
      FOR SHARE`;
    if (!inspection || (inspection.result !== 'PASSED' && inspection.result !== 'CONDITIONAL'))
      return false;
    const daysRemaining = daysUntil(inspection.validTo);
    if (!(daysRemaining > 0 && daysRemaining <= this.expiryWarningDays)) return false;

    await this.repository.enqueueEvent(tx, {
      aggregateType: 'TechnicalInspection',
      aggregateId: id,
      eventName: INSURANCE_EVENTS.INSPECTION_EXPIRING,
      topic: INSURANCE_TOPIC,
      organizationId,
      payload: validateInsurancePayload(INSURANCE_EVENTS.INSPECTION_EXPIRING, {
        assetId,
        organizationId,
        inspectionId: id,
        validTo: inspection.validTo.toISOString(),
        daysRemaining,
      }),
    });
    return true;
  }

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

export function createInsuranceService(
  repository: AssetRepository,
  assets: AssetService,
  env: Pick<AssetEnv, 'EXPIRY_WARNING_DAYS' | 'RASTA_PROVINCE_PROFILE'> &
    Partial<Pick<AssetEnv, 'profile'>>,
  // Server-side opt-in only. The default module supplies no private directory.
  localFixture?: Readonly<{ directory: string; scenario?: FixtureDispatchScenario }>,
  newSaleProvider?: NewSaleProvider,
  renewalProvider?: RenewalIssuanceProvider,
  localQuotes?: LocalInsuranceQuoteAdapters,
  // Policy evidence is a separate server-side opt-in from quotes and dispatch receipts.
  localVerification?: PolicyVerificationAdapter,
  localIssuance?: OfflinePolicyIssuanceSource,
): InsuranceService {
  const profile =
    env.profile && !env.profile.modules.includes('insurance')
      ? undefined
      : env.RASTA_PROVINCE_PROFILE;
  const quotes = FixtureInsuranceComparison.forProfile(profile, localQuotes);
  let verification: PolicyVerificationAdapter | undefined;
  if (quotes && localVerification !== undefined) {
    const lookup = localVerification?.lookup;
    if (typeof lookup !== 'function') {
      throw RastaError.validation([], 'Invalid local policy verification adapter');
    }
    verification = { lookup: lookup.bind(localVerification) };
  }
  let issuance: OfflinePolicyIssuanceSource | undefined;
  if (quotes && localIssuance !== undefined) {
    const lookupPolicy = localIssuance?.lookupPolicy;
    if (typeof lookupPolicy !== 'function') {
      throw RastaError.validation([], 'Invalid local policy issuance source');
    }
    issuance = { lookupPolicy: lookupPolicy.bind(localIssuance) };
  }
  return new InsuranceService(
    repository,
    assets,
    env.EXPIRY_WARNING_DAYS,
    profile,
    quotes,
    verification,
    localFixture && {
      acknowledgements: new LocalFixtureAcknowledgements(localFixture.directory),
      scenario: localFixture.scenario,
    },
    newSaleProvider,
    renewalProvider,
    issuance,
  );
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

function policyAmountText(value: bigint | null): string | null {
  if (value === null) return null;
  if (typeof value !== 'bigint' || value < 0n || value > MAX_AMOUNT_MINOR) {
    throw RastaError.internal('Insurance policy amount could not be verified');
  }
  return value.toString();
}

function toPolicyView(policy: PolicyRow, at = Date.now()): InsurancePolicyView {
  return {
    id: policy.id,
    policyNumber: policy.policyNumber,
    insurerName: policy.insurerName,
    coverage: policy.coverage,
    // Strings on the wire so large rial amounts survive JSON (ADR-022).
    premiumMinor: policyAmountText(policy.premiumMinor),
    insuredValueMinor: policyAmountText(policy.insuredValueMinor),
    validFrom: policy.validFrom.toISOString(),
    validTo: policy.validTo.toISOString(),
    status: policy.status,
    daysUntilExpiry: daysUntil(policy.validTo, at),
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

function daysUntil(date: Date, at = Date.now()): number {
  return Math.ceil((date.getTime() - at) / DAY_MS);
}
