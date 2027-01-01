import {
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Optional,
  Param,
  Patch,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  insurancePolicyReceiptSchema,
  type InsurancePolicyReceipt,
} from '@rasta/contracts/dist/common/insurance-policy-receipt';
import {
  INSURANCE_QUOTE_ROLES,
  insuranceQuoteQuerySchema,
  insuranceQuoteResponseSchema,
  type InsuranceQuoteQuery,
  type InsuranceQuoteResponse,
} from '../insurance/insurance-quotes';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import {
  RastaError,
  RequirePlatformUserId,
  Roles,
  toJsonSchema,
  zodPipe,
} from '@rasta/nest-common';
import { ValidatedBody, ValidatedQuery } from '../openapi/validated';
import { AssetRepository } from './asset.repository';
import { AssetService } from './asset.service';
import { ProvinceAssetInterceptor } from './province-asset.interceptor';
import {
  ATTACH_DOCUMENT_ENDPOINT,
  CREATE_ASSET_ENDPOINT,
  CREATED_STATUS,
  IdempotencyStore,
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
  SUBMIT_CLAIM_ENDPOINT,
  requiredIdempotencyKey,
} from './idempotency';
import { InsuranceService, type RecordedPolicy } from '../insurance/insurance.service';
import {
  beneficiaryQuerySchema,
  beneficiaryReplySchema,
  type BeneficiaryQuery,
  type BeneficiaryReply,
} from '../insurance/issuance-evidence';
import {
  insurancePolicyListSchema,
  policyListQuerySchema,
  type PolicyListQuery,
} from '../insurance/policy-list';
import { insuranceSimulationQuerySchema } from '../insurance/new-sale-issuance';
import {
  InsuranceSimulations,
  simulationRequestSchema,
  simulationResponseSchema,
  type SimulationRequest,
  type SimulationResponse,
} from '../insurance/renewal-issuance';
import { ClaimService, type ClaimReceipt } from '../insurance/claim.service';
import {
  activateAssetSchema,
  assetIdSchema,
  attachClaimDocumentSchema,
  attachDocumentSchema,
  changeStatusSchema,
  createAssetSchema,
  createInspectionSchema,
  createPolicySchema,
  decideClaimSchema,
  decommissionSchema,
  listAssetsQuerySchema,
  nearbyQuerySchema,
  recordClaimSettlementSchema,
  recordLocationSchema,
  reviewClaimSchema,
  submitClaimSchema,
  timelineQuerySchema,
  transferAssetSchema,
  updateAssetSchema,
  type ActivateAssetDto,
  type AttachClaimDocumentDto,
  type AttachDocumentDto,
  type ChangeStatusDto,
  type AssetView,
  type AttachedDocumentView,
  type InspectionView,
  type InsuranceClaimView,
  type CreateAssetDto,
  type CreateInspectionDto,
  type CreatePolicyDto,
  type DecideClaimDto,
  type DecommissionDto,
  type ListAssetsQuery,
  type NearbyQuery,
  type RecordClaimSettlementDto,
  type RecordLocationDto,
  type ReviewClaimDto,
  type SubmitClaimDto,
  type TimelineQuery,
  type TransferAssetDto,
  type UpdateAssetDto,
} from './dto';

/** Route templates for Idempotency-Key storage. Record requests also hash the asset id. */
export {
  ATTACH_DOCUMENT_ENDPOINT,
  CREATE_ASSET_ENDPOINT,
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
  SUBMIT_CLAIM_ENDPOINT,
};

const IDEMPOTENCY_KEY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    '8 to 255 characters. Scoped to the organization: the same key in two organizations ' +
    'is two requests. The asset in the path is part of the request, so the same key on ' +
    'another asset is refused, not replayed.',
} as const;

const IDEMPOTENT_RECORD_DESCRIPTION =
  'Requires an `Idempotency-Key` (#169): without one, or with one outside 8 to 255 ' +
  'characters, 400 VALIDATION_FAILED and nothing is recorded. The same key with the same ' +
  'body for the same asset from the same user answers the original 201 — the same record id ' +
  '— without recording or publishing anything again, for 24 hours by default; the same key ' +
  'with a different body, for another asset or from another user answers 409 ' +
  'IDEMPOTENCY_KEY_REUSED; a duplicate that arrives while the first is still being ' +
  'processed waits for its answer, and past a few seconds answers 409 CONFLICT with ' +
  'Retry-After. Missing or transferred assets return 404 before key lookup and on replay. ' +
  'A missing or invalid response binding returns 503.';

const IDEMPOTENT_ATTACH_DESCRIPTION =
  'Requires an `Idempotency-Key` (#169): without one, or with one outside 8 to 255 ' +
  'characters, 400 VALIDATION_FAILED and nothing is attached. The same key with the same ' +
  'body for the same asset from the same user answers the original 201 — the same reference ' +
  'id — without attaching or publishing anything again, for 24 hours by default; the same ' +
  'key with a different body, for another asset or from another user answers 409 ' +
  'IDEMPOTENCY_KEY_REUSED; a duplicate that arrives while the first is still being ' +
  'processed waits for its answer, and past a few seconds answers 409 CONFLICT with ' +
  'Retry-After. Asset and document access are checked before key lookup and again on ' +
  'replay (404 if inaccessible). An unavailable document service or an unverifiable ' +
  'completed reference (including a legacy key without a response binding) returns 503.';

/**
 * HTTP surface for assets.
 *
 * Controllers bind the route, validate the payload and delegate. Every
 * decision that depends on *which* asset is being touched lives in the
 * service, because only the service knows the asset's state (AGENTS.md A-10).
 *
 * Note what is absent: no endpoint sets ASSIGNED or IN_MAINTENANCE. Those
 * states are owned by fleet-service and maintenance-service and arrive as
 * events. Offering them here would let two services disagree about whether a
 * machine is in the workshop.
 */
@ApiTags('assets')
@UseInterceptors(ProvinceAssetInterceptor)
@Controller({ path: 'assets', version: '1' })
export class AssetController {
  private readonly simulations: InsuranceSimulations;

  constructor(
    private readonly assets: AssetService,
    private readonly insurance: InsuranceService,
    private readonly claims: ClaimService,
    private readonly idempotency: IdempotencyStore,
    @Optional() repository?: AssetRepository,
  ) {
    this.simulations = new InsuranceSimulations(insurance, repository);
  }

  // ---- Reads --------------------------------------------------------------

  @Get()
  @ApiOperation({ summary: 'List assets in the requesting organization' })
  list(@ValidatedQuery(listAssetsQuerySchema) query: ListAssetsQuery) {
    return this.assets.list(query);
  }

  @Get('nearby')
  @ApiOperation({ summary: 'Assets within a radius, nearest first' })
  nearby(@ValidatedQuery(nearbyQuerySchema) query: NearbyQuery) {
    return this.assets.nearby(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one asset' })
  get(@Param('id') id: string) {
    return this.assets.get(id);
  }

  @Get(':id/dossier')
  @ApiOperation({
    summary: 'The electronic dossier — identity, compliance, costs and recent activity',
  })
  dossier(@Param('id') id: string) {
    return this.assets.dossier(id);
  }

  @Get(':id/timeline')
  @ApiOperation({ summary: 'Full history, newest first' })
  timeline(@Param('id') id: string, @ValidatedQuery(timelineQuerySchema) query: TimelineQuery) {
    return this.assets.timeline(id, query);
  }

  @Get(':id/insurance-quotes')
  @Roles(...INSURANCE_QUOTE_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Compare sample third-party premiums and deductibles in IRR (fixtures only)',
    description:
      'New-sale quotes with includeOverlap=true or configured offline sale adapters include saleBindings. When any local provider is comparison-only, saleCapabilities identifies each sample as COMPARISON_ONLY or SIMULATION, including for renewals. A COMPARISON_ONLY offer may be priced but cannot be simulated. Its saleBindings entry, when present, is the literal COMPARISON_ONLY. Each opaque value binds one eligible sample to the caller, asset, ownership history and adapter. To resume a choice, fetch a fresh comparison with includeOverlap=true and match the selected sample, binding, exact window, amounts, currency and overlap warning. The selection expires at the next UTC midnight. A binding alone cannot authorize a simulation. Require fresh review and explicit confirmation through the existing insurance-simulations command. For new sales, includeOverlap=true adds coverageOverlap=true when active coverage of the same type and ownership generation overlaps the sample. This warning leaves offers available. With renewalPolicyId instead, requires an active third-party policy in the expiry warning period. The 365-day sample starts at the first UTC midnight at or after expiry. With bindOwnership=true a renewal quote includes an opaque ownershipBinding for fixture confirmation. Ineligible or overlapping renewals return 422. No issuance, renewal or payment.',
  })
  @ApiOkResponse({ schema: toJsonSchema(insuranceQuoteResponseSchema) as SchemaObject })
  insuranceQuotes(
    @Param('id', zodPipe(assetIdSchema)) id: string,
    @ValidatedQuery(insuranceQuoteQuerySchema) query: InsuranceQuoteQuery,
  ): Promise<InsuranceQuoteResponse> {
    return this.insurance.compareQuotes(
      id,
      query.renewalPolicyId,
      undefined,
      query.includeOverlap === 'true',
      query.bindOwnership === 'true',
    );
  }

  @Post(':id/insurance-simulations')
  @Roles(...INSURANCE_QUOTE_ROLES)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiOperation({
    summary: 'Simulate a reviewed offer or check its status using fixtures only',
    description:
      'Submit the exact window and available offer from insurance-quotes. When saleCapabilities is present, only a SIMULATION sample can be selected. Never submit the COMPARISON_ONLY marker as an adapter binding. Request new-sale quotes with includeOverlap=true. Echo selection.coverageOverlap=true on submissions and status checks only if the reviewed quote included that warning. Fresh sales recheck coverage before and after the claim. When saleBindings is present, include its selected value as selection.adapterBinding on every new-sale submission and status check. After a transfer a new sale requires a fresh review even if the asset returns and prices are unchanged. The receipt proof also binds the selected value. For a new sale optionally include receipt BOUND_V1 to bind a SIMULATED receiptProof to the caller, organization, asset, key, reference and reviewed terms. To check a new sale repeat the reviewed selection with operation NEW_SALE_STATUS and receipt BOUND_V1. Add includeRefusal=true only for pending new sales to request PRE_DISPATCH_REFUSED with refusalProof for a sealed, bound refusal before dispatch. Without this option a refusal stays UNVERIFIED. Verify the same tuple using rasta:insurance-new-sale-refusal:v1 without a receipt reference before starting a fresh comparison. A new review and explicit confirmation are required. For renewal include renewalPolicyId, operation RENEWAL_SIMULATION and the reviewed ownershipBinding with receipt BOUND_V1. Renewal proofs additionally bind the policy and ownershipBinding. Legacy generation-based commands omit receipt. To check a timeout repeat the reviewed renewal with operation RENEWAL_STATUS. Status never dispatches. Use the same Idempotency-Key for retries and status. For a lost new-sale receipt send operation NEW_SALE_RECOVERY and receipt BOUND_V1. Optionally send quoteDay (YYYY-MM-DD, original UTC quote day, one day before coverage starts) to narrow verified matches before the 20-attempt limit. More than 20 matches remain UNVERIFIED. Repeat quoteDay unchanged for choices and pending reviews. When present, insert quoteDay immediately after Idempotency-Key in choicesProof, reviewProof and receiptProof. To identify one reviewed sale across windows, send operation NEW_SALE_REVIEW_RECOVERY, receipt BOUND_V1 and review.selection with the exact original selection including adapterBinding and any coverageOverlap warning. For a lost renewal receipt send only operation RENEWAL_RECOVERY, renewalPolicyId and receipt BOUND_V1. To identify one reviewed renewal across price changes, send operation RENEWAL_REVIEW_RECOVERY, renewalPolicyId, receipt BOUND_V1 and review containing the exact selection and ownershipBinding. For reviewed renewals, add includeChoices=true to allow CHOICES when 2–20 matching attempts all have distinct sealed simulation receipts. With includeChoices=true, add reconcileUnresolved=true to check one unresolved simulation alongside sealed matches by status only. This never dispatches another simulation or returns a partial list. Repeat the same review with choice alone to select one. A stale choice returns UNVERIFIED. NEW_SALE_RECOVERY and NEW_SALE_REVIEW_RECOVERY can return CHOICES for 2–20 distinct sealed purchases with identical reviewed terms. When the local selection is lost, send includePriceChoices=true with NEW_SALE_RECOVERY for both listing and selection to allow different premiums or deductibles within the same sample, adapter, UTC window and overlap disclosure. Each selected receipt returns its original amounts. Choices are opaque and ordered by purchase time, oldest first. Verify choicesProof and repeat the same recovery with one selected choice and a fresh Idempotency-Key. The selected choice is appended to the receipt proof. A choice cannot be combined with review.attemptReference. Default listing and all selections are read-only. Explicit renewal reconciliation may update a matching attempt during listing. For NEW_SALE_RECOVERY with includePriceChoices=true, savedOnly=true lists sealed choices and binds unresolved to the full owner and attempt snapshot. With unresolved=true, keep includePriceChoices and omit savedOnly and top-level choice. Send pendingReview with action INSPECT and a saved choice to read the original timeout terms and ownershipBinding with a reviewProof, without any provider call. Use action RECONCILE with the same choice, exact returned selection and ownershipBinding for status only. A changed snapshot returns UNVERIFIED. Only the original timeout may be sealed. Both proofs bind the overlap disclosure, and the receipt proof ends with action and saved choice. Other repeated matches remain UNVERIFIED unless review.attemptReference selects a sealed receipt. For this read-only lookup use the lowercase SHA-256 hex of compact UTF-8 JSON with keys key (original Idempotency-Key), organizationId in that order. Exact recovery appends attemptReference to the proof tuple and never reconciles. Use a fresh Idempotency-Key for the recovery proof. Recovery reads a unique existing fixture attempt for the authenticated actor, asset, current ownership and, for renewals, policy. RECOVERED returns its verified fixture selection and proof. Missing or ambiguous evidence returns UNVERIFIED. Recovery never dispatches. Stale selections return 422. A different caller or selection on that key returns 409. SIMULATED is a fixture receipt only. UNVERIFIED means no confirmed reply. No result issues a policy, creates coverage or collects payment.',
  })
  @ApiOkResponse({
    schema: simulationResponseSchema.toJSONSchema({ target: 'openapi-3.0' }) as SchemaObject,
  })
  simulateInsurance(
    @Param('id', zodPipe(assetIdSchema)) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @ValidatedBody(simulationRequestSchema) body: SimulationRequest,
    @ValidatedQuery(insuranceSimulationQuerySchema) _query: Record<string, never>,
    @Headers('authorization') authorization?: string,
  ): Promise<SimulationResponse> {
    const token = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    return this.simulations.run(id, requiredIdempotencyKey(key), body, token);
  }

  @Get(':id/insurance-policies/issuance')
  @RequirePlatformUserId()
  @Roles(...INSURANCE_QUOTE_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Read the authenticated beneficiary’s offline issuance for one current-owner policy',
    description:
      'Requires insurance and rewards. Use a fresh checkId and issuanceCheck = HMAC(["rasta:insurance-issuance:v1", checkId, snapshot]) with the bearer token and the same snapshot encoding as insurance-policies. Only the beneficiary can receive confirmed evidence. A missing, changed or unrelated record is UNAVAILABLE. No simulation, issuance, payment or reward is performed.',
  })
  @ApiOkResponse({
    schema: beneficiaryReplySchema.toJSONSchema({ target: 'openapi-3.0' }) as SchemaObject,
  })
  beneficiaryIssuance(
    @Param('id', zodPipe(assetIdSchema)) id: string,
    @ValidatedQuery(beneficiaryQuerySchema) query: BeneficiaryQuery,
    @Headers('authorization') authorization?: string,
  ): Promise<BeneficiaryReply> {
    const bearer = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    if (!bearer) throw RastaError.unauthenticated('Missing bearer token');
    return this.insurance.beneficiaryIssuance(id, { ...query, bearer });
  }

  @Get(':id/insurance-policies')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Insurance policies on this asset',
    description:
      'Comparison-authorized current-owner rows may include independent OFFLINE issuance evidence (ISSUED, REVOKED or UNAVAILABLE). A fixture comparison, policy status or simulation receipt cannot confirm issuance. No live insurer, coverage or payment check is made. ' +
      'For a targeted check supply checkId (fresh UUID) and exactly one of documentCheck or verificationChecks. HMAC means base64url HMAC-SHA256 with the bearer token over a compact JSON array. documentCheck is HMAC(["rasta:insurance-document:v1", organizationId, assetId, checkId, documentId]). Only a readable current dossier selection can yield documentLink on comparison-authorized current-owner rows. Missing evidence means unknown. This does not confirm a submission or issuance. ' +
      'verificationChecks is a dot-separated list of 1–50 distinct HMAC(["rasta:insurance-verification:v1", checkId, snapshot]) values. snapshot is HMAC(["rasta:insurance-policy:v1", organizationId, assetId, id, status, policyNumber, insurerName, coverage, validFrom, validTo, premiumMinor, insuredValueMinor]) using the listed UTC instants and nullable rial strings. Only matching comparable rows return, without renewal blocker IDs. The full dossier still governs ownership and renewal checks. ' +
      'Returns 403 unless insurance is enabled in the province profile. For authorized comparison users, current-owner rows on non-decommissioned assets include verification (source FIXTURE, result MATCH/MISMATCH/UNAVAILABLE, live UNCONFIRMED). Only MISMATCH includes mismatchedFields, a nonempty list of distinct field names (policyNumber, insurerName, coverage, validFrom, validTo). For MATCH and MISMATCH, scope IDENTITY_ONLY covers the number, insurer and coverage type. IDENTITY_AND_PERIOD also compares both UTC boundaries. Missing scope gives no assurance of a period match. Partial periods yield UNAVAILABLE without scope. Reference values are never returned. Recorded status is independent. renewalEligible gates the preview. Within comparison scope, renewalOpensAt is the UTC start of the warning period clipped to the policy start for unexpired active third-party coverage. Blocked previews include renewalUnavailableReason (NOT_STARTED, TOO_EARLY, EXPIRED, INACTIVE, UNSUPPORTED_COVERAGE or OVERLAP). On OVERLAP, optional renewalBlockingPolicyIds references active overlapping policies in this list only when both records belong to the current ownership generation. Transferred coverage can still block renewal without a reference.',
  })
  @ApiOkResponse({
    schema: insurancePolicyListSchema.toJSONSchema({ target: 'openapi-3.0' }) as SchemaObject,
  })
  policies(
    @Param('id') id: string,
    @ValidatedQuery(policyListQuerySchema) query: PolicyListQuery = {},
    @Headers('authorization') authorization?: string,
  ): ReturnType<InsuranceService['listPolicies']> {
    const bearer = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    const { checkId, documentCheck, verificationChecks } = query;
    if (checkId && verificationChecks) {
      if (!bearer) throw RastaError.unauthenticated('Missing bearer token');
      return this.insurance.listPolicies(id, { checkId, verificationChecks, bearer });
    }
    return this.insurance.listPolicies(
      id,
      checkId && documentCheck && bearer ? { checkId, documentCheck, bearer } : undefined,
    );
  }

  @Get(':id/inspections')
  @ApiOperation({ summary: 'Technical inspections on this asset' })
  inspections(@Param('id') id: string) {
    return this.insurance.listInspections(id);
  }

  @Get(':id/insurance-claims')
  @ApiOperation({ summary: 'Insurance claims on this asset, newest incident first' })
  claimList(@Param('id') id: string) {
    return this.claims.listClaims(id);
  }

  @Get(':id/insurance-claims/:claimId')
  @ApiOperation({
    summary: 'One claim with its history, coverage and document references',
    description:
      'Return documentSetVersion unchanged when starting review or deciding. It is specific to the reader, claim state and references including removals. Optional canDecide is present and true only during review for a user with decision authority. The decision endpoint rechecks authority and the configured approval ceiling.',
  })
  claim(@Param('id') id: string, @Param('claimId') claimId: string) {
    return this.claims.getClaim(id, claimId);
  }

  // ---- Writes -------------------------------------------------------------

  @Post()
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Register an asset',
    description:
      'Requires an `Idempotency-Key` (#169): without one, or with one outside 8 to 255 ' +
      'characters, 400 VALIDATION_FAILED and nothing is registered. The same key with the ' +
      'same body from the same user answers the original 201 — the same asset id — without ' +
      'registering or publishing anything again, for 24 hours by default; the same key with a ' +
      'different body or from another user answers 409 IDEMPOTENCY_KEY_REUSED; a duplicate ' +
      'that arrives while the first is still being processed waits for its answer, and past ' +
      'a few seconds answers 409 CONFLICT with Retry-After. A replay of a registration whose ' +
      'asset has since been transferred to another organization answers 404, as for an asset ' +
      'that does not exist. An unverifiable registration snapshot answers 503 without registering again.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      '8 to 255 characters. Scoped to the organization: the same key in two organizations ' +
      'is two requests.',
  })
  async create(
    @ValidatedBody(createAssetSchema) dto: CreateAssetDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<AssetView> {
    const key = requiredIdempotencyKey(idempotencyKey);
    const { result } = await this.idempotency.execute<AssetView>(
      CREATE_ASSET_ENDPOINT,
      key,
      dto,
      CREATED_STATUS,
      (fence) => this.assets.create(dto, fence),
      (stored, binding) => this.assets.replayRegistration(key, dto, stored, binding),
    );
    return result;
  }

  @Patch(':id')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Update an asset',
    description:
      '`expectedVersion` is **required**: the `version` the caller read. The update applies only ' +
      'to that version (`UPDATE … WHERE version = ?`); if the asset has changed since, the ' +
      'answer is `409 OPTIMISTIC_LOCK_FAILED` and nothing is written, so an edit made from an ' +
      'old screen cannot restore values somebody else has since changed. A body without it is ' +
      '`400`: a caller that does not know the version cannot know what it overwrites. ' +
      'Only fields whose value differs from the stored one are written and listed in ' +
      '`ASSET_UPDATED.changedFields`; an update that changes nothing writes nothing, publishes ' +
      'nothing and answers with the asset as it is. `null` clears an optional field. ' +
      'Returns 404 for an asset in another organization — never 403 — whatever version is sent.',
  })
  update(@Param('id') id: string, @ValidatedBody(updateAssetSchema) dto: UpdateAssetDto) {
    return this.assets.update(id, dto);
  }

  @Post(':id/activate')
  @HttpCode(200)
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Commission the asset; requires a complete dossier',
    description:
      'REGISTERED → ACTIVE. `expectedVersion` is **required**: the `version` the caller read. ' +
      'The command applies only to that version; if the asset has changed since — including by ' +
      'this same command having already been applied — the answer is `409 OPTIMISTIC_LOCK_FAILED` ' +
      'and nothing is written or published. A body without it is `400`. Returns 404 for an asset ' +
      'in another organization — never 403 — whatever version is sent.',
  })
  activate(@Param('id') id: string, @ValidatedBody(activateAssetSchema) dto: ActivateAssetDto) {
    return this.assets.activate(id, dto);
  }

  @Post(':id/status')
  @HttpCode(200)
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Change operational status',
    description:
      'Moves the asset to ACTIVE, IDLE or OUT_OF_SERVICE where the lifecycle allows it, with a ' +
      'reason that is recorded on the event and the timeline. `expectedVersion` is **required**: ' +
      'the `version` the caller read. The command applies only to that version; if the asset has ' +
      'changed since — including by this same command having already been applied — the answer ' +
      'is `409 OPTIMISTIC_LOCK_FAILED` and nothing is written or published. A body without it is ' +
      '`400`. Returns 404 for an asset in another organization — never 403 — whatever version ' +
      'is sent.',
  })
  changeStatus(@Param('id') id: string, @ValidatedBody(changeStatusSchema) dto: ChangeStatusDto) {
    return this.assets.changeStatus(id, dto);
  }

  @Post(':id/transfer')
  @HttpCode(200)
  // Transferring ownership moves an asset out of the organization entirely,
  // so it sits above a fleet manager.
  @Roles('ORGANIZATION_ADMIN', 'UNION_ADMIN')
  @ApiOperation({ summary: 'Transfer ownership; identity and history are preserved' })
  transfer(@Param('id') id: string, @ValidatedBody(transferAssetSchema) dto: TransferAssetDto) {
    return this.assets.transfer(id, dto);
  }

  @Post(':id/decommission')
  @HttpCode(200)
  @Roles('ORGANIZATION_ADMIN', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Retire the asset permanently',
    description:
      'Terminal: a decommissioned asset keeps its row and can never change status again. ' +
      '`expectedVersion` is **required**: the `version` the caller read. The command applies ' +
      'only to that version; if the asset has changed since — including by this same command ' +
      'having already been applied — the answer is `409 OPTIMISTIC_LOCK_FAILED` and nothing is ' +
      'written or published. A body without it is `400`. Returns 404 for an asset in another ' +
      'organization — never 403 — whatever version is sent.',
  })
  decommission(@Param('id') id: string, @ValidatedBody(decommissionSchema) dto: DecommissionDto) {
    return this.assets.decommission(id, dto);
  }

  @Post(':id/locations')
  // An operator in the field is exactly who should be recording position.
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER', 'UNION_ADMIN')
  @ApiOperation({ summary: 'Record the current location' })
  recordLocation(
    @Param('id') id: string,
    @ValidatedBody(recordLocationSchema) dto: RecordLocationDto,
  ) {
    return this.assets.recordLocation(id, dto);
  }

  @Post(':id/documents')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Attach a document held by document-service',
    description: IDEMPOTENT_ATTACH_DESCRIPTION,
  })
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  async attachDocument(
    @Param('id') id: string,
    @ValidatedBody(attachDocumentSchema) dto: AttachDocumentDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<AttachedDocumentView> {
    await this.assets.checkAttachmentAccess(id, dto);
    const key = requiredIdempotencyKey(idempotencyKey);
    const { result } = await this.idempotency.execute<AttachedDocumentView>(
      ATTACH_DOCUMENT_ENDPOINT,
      key,
      // The asset is part of the request: the same key and body on another
      // asset must be refused, not answered with the first asset's reference.
      { assetId: id, ...dto },
      CREATED_STATUS,
      (fence) => this.assets.attachDocument(id, dto, fence),
      (stored, binding) => this.assets.replayAttachment(id, dto, key, stored, binding),
    );
    return result;
  }

  @Post(':id/insurance-policies')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Record an insurance policy',
    description: `${IDEMPOTENT_RECORD_DESCRIPTION} Creation and replay return 403 unless insurance is enabled in the province profile. If supplied, documentId must reference a registered INSURANCE_POLICY document. A missing or different class returns NOT_FOUND. A policy that fails verification against its committed row returns 500.`,
  })
  @ApiCreatedResponse({
    description:
      'Creation and replay return receiptProof, a 43-character base64url HMAC-SHA256 of the policy terms, tenant, asset and Idempotency-Key using the current bearer credential.',
    schema: toJsonSchema(insurancePolicyReceiptSchema) as SchemaObject,
  })
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  async recordPolicy(
    @Param('id') id: string,
    @ValidatedBody(createPolicySchema) dto: CreatePolicyDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('authorization') authorization?: string,
  ): Promise<InsurancePolicyReceipt> {
    // AuthGuard already verified the bearer. Keep it outside the claim and transaction.
    this.insurance.assertInsuranceEnabled();
    await this.insurance.checkRecordAccess(id);
    const key = requiredIdempotencyKey(idempotencyKey);
    const token = authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    if (!token) throw RastaError.unauthenticated('Missing bearer token');
    const { result } = await this.idempotency.execute<RecordedPolicy>(
      RECORD_POLICY_ENDPOINT,
      key,
      // The asset is part of the request: the same key and body on another
      // asset must be refused, not answered with the first asset's policy.
      { assetId: id, ...dto },
      CREATED_STATUS,
      (fence) => this.insurance.recordPolicy(id, dto, fence),
      (stored, binding) => this.insurance.replayPolicy(id, dto, stored, key, binding),
    );
    return this.insurance.signPolicyReceipt(id, key, dto, result, token);
  }

  @Post(':id/inspections')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Record a technical inspection',
    description: IDEMPOTENT_RECORD_DESCRIPTION,
  })
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  async recordInspection(
    @Param('id') id: string,
    @ValidatedBody(createInspectionSchema) dto: CreateInspectionDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<InspectionView> {
    await this.insurance.checkRecordAccess(id);
    const key = requiredIdempotencyKey(idempotencyKey);
    const { result } = await this.idempotency.execute<InspectionView>(
      RECORD_INSPECTION_ENDPOINT,
      key,
      { assetId: id, ...dto },
      CREATED_STATUS,
      (fence) => this.insurance.recordInspection(id, dto, fence),
      (stored, binding) => this.insurance.replayInspection(id, dto, stored, key, binding),
    );
    return result;
  }

  // ---- Claims -------------------------------------------------------------
  //
  // Filing and reviewing a claim sit with the same roles that record the
  // policy. Deciding it, and recording that it was settled, do not carry a
  // static @Roles: the deciding authority is configuration
  // (INSURANCE_CLAIM_DECISION_ROLES, docs/24 Q-59), and ClaimService enforces
  // it before reading the claim. A static list here would either duplicate
  // that configuration or contradict it.

  @Post(':id/insurance-claims')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'File a claim against one of this asset’s policies',
    description: `${IDEMPOTENT_RECORD_DESCRIPTION} Creation and replay require insurance to be enabled (403). Replay returns the original SUBMITTED view.`,
  })
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  async submitClaim(
    @Param('id') id: string,
    @ValidatedBody(submitClaimSchema) dto: SubmitClaimDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<InsuranceClaimView> {
    await this.claims.checkSubmissionAccess(id);
    const key = requiredIdempotencyKey(idempotencyKey);
    const { result } = await this.idempotency.execute<ClaimReceipt>(
      SUBMIT_CLAIM_ENDPOINT,
      key,
      { assetId: id, ...dto },
      CREATED_STATUS,
      (fence) => this.claims.submitClaim(id, dto, fence),
      (stored, binding) => this.claims.replaySubmission(id, dto, stored, key, binding),
    );
    return this.claims.submissionView(id, dto, result);
  }

  @Post(':id/insurance-claims/:claimId/documents')
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Attach a document held by document-service to an open claim (Q-128)',
    description:
      'The document id is checked against document-service for the organization that owns the ' +
      'machine: a document of another organization, a missing one and one registered for another ' +
      'machine all answer the same 404. Attaching the same document again answers the existing ' +
      'reference. 422 when the claim is no longer open or already holds 20 documents.',
  })
  attachClaimDocument(
    @Param('id') id: string,
    @Param('claimId') claimId: string,
    @ValidatedBody(attachClaimDocumentSchema) dto: AttachClaimDocumentDto,
  ) {
    return this.claims.attachDocument(id, claimId, dto);
  }

  @Post(':id/insurance-claims/:claimId/review')
  @HttpCode(200)
  @Roles('ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN')
  @ApiOperation({
    summary: 'Take the claim under review',
    description:
      'Send documentSetVersion from the claim detail. Omission asserts zero references. A mismatch returns 409 and requires another review.',
  })
  reviewClaim(
    @Param('id') id: string,
    @Param('claimId') claimId: string,
    @ValidatedBody(reviewClaimSchema) dto: ReviewClaimDto,
  ) {
    return this.claims.startReview(id, claimId, dto);
  }

  @Post(':id/insurance-claims/:claimId/decision')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve or reject the claim — the configured deciding roles only (Q-59)',
    description:
      'Send documentSetVersion from the under-review claim detail. Omission asserts zero references. A mismatch returns 409 and requires another review.',
  })
  decideClaim(
    @Param('id') id: string,
    @Param('claimId') claimId: string,
    @ValidatedBody(decideClaimSchema) dto: DecideClaimDto,
  ) {
    return this.claims.decide(id, claimId, dto);
  }

  @Post(':id/insurance-claims/:claimId/settlement')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Record that an approved claim was settled elsewhere. No money moves here (ADR-046).',
  })
  recordClaimSettlement(
    @Param('id') id: string,
    @Param('claimId') claimId: string,
    @ValidatedBody(recordClaimSettlementSchema) dto: RecordClaimSettlementDto,
  ) {
    return this.claims.recordSettlement(id, claimId, dto);
  }
}
