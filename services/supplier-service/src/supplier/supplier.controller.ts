import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AllowService, getOrganizationId, Roles, zodPipe } from '@rasta/nest-common';
import { PerformanceReadService } from '../performance/performance-read.service';
import {
  performanceSummary,
  performanceSupplierIdSchema,
  type PerformanceSummary,
} from '../performance/performance-summary';
import { SupplierService } from './supplier.service';
import { QualificationService } from './qualification.service';
import { SuspensionService } from './suspension.service';
import {
  approveQualificationSchema,
  listQualifiedForQuerySchema,
  qualificationDecisionLookupSchema,
  qualificationLookupIdSchema,
  qualificationLookupSchema,
  registerSupplierSchema,
  registrationLookupSchema,
  reinstateSupplierSchema,
  rejectQualificationSchema,
  reviewQueueQuerySchema,
  searchSuppliersQuerySchema,
  standingSnapshotQuerySchema,
  submitQualificationSchema,
  suspendSupplierSchema,
  suspensionLookupIdSchema,
  suspensionLookupSchema,
  type ApproveQualificationDto,
  type ListQualifiedForQuery,
  type OrderEligibility,
  type QualificationDecisionLookupDto,
  type QualificationDecisionReceipt,
  type QualificationLookupDto,
  type QualificationReceipt,
  type RegisterSupplierDto,
  type RegistrationLookupDto,
  type RegistrationReceipt,
  type ReinstateSupplierDto,
  type RejectQualificationDto,
  type ReviewQueueQuery,
  type SearchSuppliersQuery,
  type StandingSnapshotQuery,
  type SubmitQualificationDto,
  type SuspendSupplierDto,
  type SuspensionLookupDto,
  type SuspensionReceipt,
} from './dto';
import {
  DIRECTORY_ROLES,
  PLATFORM_ROLES,
  ORDER_ELIGIBILITY_CALLER,
  STANDING_OF_CALLERS,
  SUPPLIER_SIDE_ROLES,
} from '../access/access';

/**
 * The supplier HTTP surface (`docs/04` § 4.10, `docs/06`).
 *
 * HTTP ↔ DTO and nothing else (AGENTS.md A-10). Every decision — who may act,
 * which transitions are legal, what a projection contains — is made in the
 * services and in `access.ts`, and this file would be equally correct if it
 * were generated.
 *
 * ## Route ordering matters here
 *
 * `qualified` and `qualifications` are declared **before** `:id`. Nest matches
 * in declaration order, so a literal segment placed after the parameter would be
 * swallowed by it and `GET /v1/suppliers/qualified` would look up a supplier
 * whose id is the word "qualified". `openapi/document.spec.ts` asserts the
 * order rather than trusting it.
 *
 * `AUDITOR` appears in no `@Roles` below. `docs/09` § 9.3 gives the oversight
 * role aggregate access only, and `access.ts` refuses it again on the row — the
 * three-layer defence economic-service, marketplace-service and
 * document-service each carry.
 */
@ApiTags('suppliers')
@Controller({ path: 'suppliers', version: '1' })
export class SupplierController {
  constructor(
    private readonly suppliers: SupplierService,
    private readonly qualifications: QualificationService,
    private readonly suspensions: SuspensionService,
    private readonly performance: PerformanceReadService,
  ) {}

  // -- profile --------------------------------------------------------------

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles(...SUPPLIER_SIDE_ROLES)
  @ApiOperation({
    summary: "Register the calling organization's supplier profile",
    description:
      'The organization is taken from the verified token; there is no field for it in the ' +
      'request body. Capabilities are claims, not qualifications — registering grants ' +
      'nothing, and a newly registered supplier is qualified for nothing until a platform ' +
      'operator explicitly approves a submission. A second registration for the same ' +
      'organization is refused with 409 rather than returning the existing profile.',
  })
  async register(@Body(zodPipe(registerSupplierSchema)) dto: RegisterSupplierDto) {
    return this.suppliers.register(dto);
  }

  @Post('registrations/lookup')
  @HttpCode(HttpStatus.OK)
  @Roles(...SUPPLIER_SIDE_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Recover a supplier registration receipt without registering again',
    description:
      'Only the registering user with current registration authority in the original organization ' +
      'can recover a receipt. Send the original registration correlationId (UUID or ULID) in the body. ' +
      'The receipt shows the registration time and current supplier status. It grants no qualification ' +
      'or order eligibility. A missing or mismatched receipt returns 404 and leaves the outcome unknown.',
  })
  async lookupRegistration(
    @Body(zodPipe(registrationLookupSchema)) dto: RegistrationLookupDto,
  ): Promise<RegistrationReceipt> {
    return this.suppliers.lookupRegistration(dto);
  }

  // -- directory (declared before `:id`) ------------------------------------

  @Get()
  @Roles(...DIRECTORY_ROLES)
  @ApiOperation({
    summary: 'Search the public supplier directory',
    description:
      'Deliberately cross-tenant: an open, criteria-driven list is this service’s stated ' +
      'mission (docs/04 § 4.10). Responses carry catalogue-safe fields only — no evidence ' +
      'document identifiers, no decision notes, no actor identifiers and no suspension ' +
      'reasons. `qualifiedFor` returns only suppliers with a current approval, which ' +
      'excludes every suspended supplier. There is no free-text or rating sort: no search ' +
      'index is deployed for this service, and private performance is excluded.',
  })
  async search(@Query(zodPipe(searchSuppliersQuerySchema)) query: SearchSuppliersQuery) {
    return this.suppliers.search(query);
  }

  @Get('order-eligibility')
  @AllowService(ORDER_ELIGIBILITY_CALLER)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Check the signed seller for a direct order',
    description:
      'Only marketplace-service with a seller-bound service token. Returns false for an unknown, suspended or unapproved goods supplier. No profile or history is returned.',
  })
  orderEligibility(): Promise<OrderEligibility> {
    return this.suppliers.orderEligibility();
  }

  @Get('standing-snapshot')
  @AllowService('construction-service')
  @ApiOperation({
    summary: 'The standing snapshot construction-service bootstraps from',
    description:
      'Provincial profiles exclude construction and refuse this read with 403. ' +
      'Service-to-service only (ADR-061 § 4, ADR-035): `construction-service` with a token signed ' +
      'for no tenant. A person with any role, any other service, or a token signed for a ' +
      'tenant is refused 403. Per supplier organization that has anything to say, keyset by ' +
      'supplier id: the instant its CONTRACTING qualification was last approved, and its ' +
      'suspension episodes by id with their instants (closed ones too). No reasons, notes, ' +
      'evidence or names. `snapshotAt` is the database instant the page was read at. ' +
      'Declared before `:id` so the literal segment is not swallowed by it.',
  })
  async standingSnapshot(
    @Query(zodPipe(standingSnapshotQuerySchema)) query: StandingSnapshotQuery,
  ) {
    return this.suppliers.standingSnapshot(query);
  }

  @Get('standing-snapshot/:organizationId')
  @AllowService(...STANDING_OF_CALLERS)
  @ApiOperation({
    summary: 'One organization’s standing now (authoritative), for a bid or an RFQ decision',
    description:
      'The single-organization variant of the snapshot, service-only: `construction-service` ' +
      '(a bid) or `procurement-service` (an RFQ invitation or a quotation, ADR-070 § 7) with a ' +
      'token signed for no tenant. Provincial profiles require procurement and RFQ together ' +
      'and allow only `procurement-service`. Other callers receive 403. Read at ' +
      'the moment of asking, so it includes a suspension committed here and not yet relayed on ' +
      '`rasta.supplier.v1`, and one whose event has expired from the log. On success (200), an ' +
      'organization with no profile answers with no approval and no episodes. Identifiers and ' +
      'instants only: the latest CONTRACTING and GOODS_SUPPLY approvals, the suspension ' +
      'episodes, and `asOf`, the database instant it was read at. A literal two-segment path, ' +
      'declared before `:id`.',
  })
  async standingOf(@Param('organizationId') organizationId: string) {
    return this.suppliers.standingOf(organizationId);
  }

  @Get('qualified')
  @Roles(...DIRECTORY_ROLES)
  @ApiOperation({
    summary: 'List suppliers currently qualified for one capability',
    description:
      'The query another service will eventually ask through a port — maintenance for a ' +
      'workshop referral, marketplace for a qualification check. "Currently" means an ' +
      'approved qualification on a supplier that is not suspended; the filter is applied in ' +
      'the query, so a suspended supplier is excluded before pagination rather than after. ' +
      'An approval records that a named operator approved a submission at a stated time. It ' +
      'does not assert that any evidence document was fetched, opened, scanned or found ' +
      'authentic, current or legally valid — this service does not read documents.',
  })
  async listQualifiedFor(
    @Query(zodPipe(listQualifiedForQuerySchema)) query: ListQualifiedForQuery,
  ) {
    return this.suppliers.listQualifiedFor(query);
  }

  @Get('qualifications')
  @Roles(...PLATFORM_ROLES)
  @ApiOperation({
    summary: 'The platform review queue',
    description:
      'Cross-tenant and restricted to SYSTEM_ADMIN and UNION_ADMIN, because it returns the ' +
      'private qualification record including evidence document identifiers. It exists so a ' +
      'reviewer can find submissions without already knowing which supplier applied. ' +
      'Each row applies the same decision note restrictions as supplier detail.',
  })
  async reviewQueue(@Query(zodPipe(reviewQueueQuerySchema)) query: ReviewQueueQuery) {
    return this.qualifications.reviewQueue(query);
  }

  @Get(':id/performance')
  @Roles(...SUPPLIER_SIDE_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Read the supplier’s own private performance summary',
    description:
      'Supplier-side users in the owning organization only. Foreign and missing suppliers answer 404. ' +
      'Unavailable results carry a reason without a score. Replay evidence remains private.',
  })
  async getPerformance(
    @Param('id', zodPipe(performanceSupplierIdSchema)) id: string,
  ): Promise<PerformanceSummary> {
    const result = await this.performance.readOwn(id);
    return performanceSummary(id, getOrganizationId(), result);
  }

  @Get(':id')
  @Roles(...DIRECTORY_ROLES)
  @ApiOperation({
    summary: 'Read one supplier’s private record',
    description:
      'The caller’s own organization, or a platform operator. A supplier owned by another ' +
      'organization answers 404 rather than 403, so its existence is never disclosed — the ' +
      'directory is where a stranger legitimately sees that a supplier exists, and it ' +
      'returns a different, catalogue-safe object. A qualification’s `decisionNote` (the ' +
      'reviewer’s private note) requires a platform user ID and is omitted for members ' +
      'of the supplier’s organization and for the submitter, even after membership ends. ' +
      'A rejected qualification’s `rejectionReason` is the reason stated for the ' +
      'supplier, and every reader of this record receives it.',
  })
  async get(@Param('id') id: string) {
    return this.suppliers.get(id);
  }

  // -- qualification --------------------------------------------------------

  @Post(':id/qualifications')
  @HttpCode(HttpStatus.CREATED)
  @Roles(...SUPPLIER_SIDE_ROLES)
  @ApiOperation({
    summary: 'Submit a qualification for one capability',
    description:
      'The supplier’s own organization only; a platform operator may not submit on a ' +
      'supplier’s behalf, because the submitter would then be the person who approves it. ' +
      'Evidence is a list of opaque document-service identifiers which this service stores ' +
      'and never resolves. Evidence is optional on the first attempt. After rejection, ' +
      'submit at least one document and omit every document used in any rejected ' +
      'submission for this supplier and capability. A second submission is ' +
      'refused while one awaits a decision or one is already approved for that capability. ' +
      'No event is published: a submission is not a platform fact, and publishing one would ' +
      'put an in-progress application on a topic every service reads.',
  })
  async submitQualification(
    @Param('id') id: string,
    @Body(zodPipe(submitQualificationSchema)) dto: SubmitQualificationDto,
  ) {
    return this.qualifications.submit(id, dto);
  }

  @Post(':id/qualifications/lookup')
  @HttpCode(HttpStatus.OK)
  @Roles(...SUPPLIER_SIDE_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Recover a qualification receipt without submitting again',
    description:
      'Only the submitting user in the owning organization can recover a unique submission. ' +
      'Send the original submission correlationId (UUID or ULID) in the body. The receipt ' +
      'reflects the current decision and supplier status. Missing, foreign and ambiguous ' +
      'matches all answer 404. This does not establish that the submission failed.',
  })
  async lookupSubmission(
    @Param('id', zodPipe(qualificationLookupIdSchema)) id: string,
    @Body(zodPipe(qualificationLookupSchema)) dto: QualificationLookupDto,
  ): Promise<QualificationReceipt> {
    return this.qualifications.lookupSubmission(id, dto);
  }

  @Post(':id/qualifications/:qualificationId/decision/lookup')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Recover a qualification decision without deciding again',
    description:
      'Only the original reviewer with current decision authority can recover a receipt. ' +
      'Send the review queue’s supplierOrganizationId and the original decision correlationId ' +
      '(UUID or ULID) in the body. The decision is historical and the supplier status is current. ' +
      'A missing or mismatched receipt answers 404 and leaves the outcome unconfirmed.',
  })
  async lookupDecision(
    @Param('id', zodPipe(qualificationLookupIdSchema)) id: string,
    @Param('qualificationId', zodPipe(qualificationLookupIdSchema)) qualificationId: string,
    @Body(zodPipe(qualificationDecisionLookupSchema)) dto: QualificationDecisionLookupDto,
  ): Promise<QualificationDecisionReceipt> {
    return this.qualifications.lookupDecision(id, qualificationId, dto);
  }

  @Post(':id/qualifications/:qualificationId/approve')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @ApiOperation({
    summary: 'Approve a submitted qualification',
    description:
      'An explicit human decision. Nothing computes, infers or times out into one: there is ' +
      'no automatic approval path anywhere in this service. A platform operator belonging to ' +
      'the supplier’s own organization is refused with 403 whatever role they hold. Only a ' +
      'SUBMITTED qualification may be approved; a decided one is terminal, and changing a ' +
      'decision means a new submission that leaves the first one standing in the record. ' +
      'Publishes SUPPLIER_QUALIFIED in the same transaction as the decision.',
  })
  async approveQualification(
    @Param('id') id: string,
    @Param('qualificationId') qualificationId: string,
    @Body(zodPipe(approveQualificationSchema)) dto: ApproveQualificationDto,
  ) {
    return this.qualifications.approve(id, qualificationId, dto);
  }

  @Post(':id/qualifications/:qualificationId/reject')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @ApiOperation({
    summary: 'Reject a submitted qualification',
    description:
      'The mirror of approval, with the same authorization and the same terminality. The ' +
      'stated `reason` is stored on the qualification as `rejectionReason`, readable on the ' +
      'supplier’s own record, and published on SUPPLIER_REJECTED, so the supplier can act on ' +
      'it; the optional `note` is the reviewer’s private record — returned to reviewers only, ' +
      'never to the supplier’s organization, and never published.',
  })
  async rejectQualification(
    @Param('id') id: string,
    @Param('qualificationId') qualificationId: string,
    @Body(zodPipe(rejectQualificationSchema)) dto: RejectQualificationDto,
  ) {
    return this.qualifications.reject(id, qualificationId, dto);
  }

  // -- suspension -----------------------------------------------------------

  @Post(':id/suspensions/lookup')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Recover a suspension or reinstatement without repeating the command',
    description:
      'Only the original operator with current decision authority can recover a receipt. ' +
      'Send supplierOrganizationId, command (SUSPEND or REINSTATE) and the original correlationId ' +
      '(UUID or ULID) in the body. The command is historical. The current supplier status alone ' +
      'does not establish order eligibility. A missing or ambiguous match leaves the outcome ' +
      'unconfirmed and returns 404.',
  })
  async lookupSuspension(
    @Param('id', zodPipe(suspensionLookupIdSchema)) id: string,
    @Body(zodPipe(suspensionLookupSchema)) dto: SuspensionLookupDto,
  ): Promise<SuspensionReceipt> {
    return this.suspensions.lookupSuspension(id, dto);
  }

  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @ApiOperation({
    summary: 'Suspend a supplier',
    description:
      'A platform-operator decision about another organization; a caller from the supplier’s ' +
      'own organization is refused with 403 whatever role they hold. Nothing suspends ' +
      'automatically — there is no score, threshold or scheduled sweep. Suspension withholds ' +
      'qualifications rather than revoking them: a suspended supplier is returned as ' +
      'qualified for nothing, and reinstating restores exactly what was approved before with ' +
      'no new decision. Publishes SUPPLIER_SUSPENDED, whose `until` is always null because ' +
      'a suspension runs until an explicit reinstatement. `latestSuspensionId` names the ' +
      'newest episode the operator read (null for none); if a newer one was recorded since, ' +
      'the answer is 409 `SUSPENSION_EPISODE_CHANGED` and nothing is written.',
  })
  async suspend(
    @Param('id') id: string,
    @Body(zodPipe(suspendSupplierSchema)) dto: SuspendSupplierDto,
  ) {
    return this.suspensions.suspend(id, dto);
  }

  @Post(':id/reinstate')
  @HttpCode(HttpStatus.OK)
  @Roles(...PLATFORM_ROLES)
  @ApiOperation({
    summary: 'Lift a suspension',
    description:
      'Closes the open suspension episode by stamping it with the lifting operator and ' +
      'reason; the episode is never deleted, so who suspended the supplier and why stays ' +
      'answerable. Publishes SUPPLIER_REINSTATED for the closed episode, in the same ' +
      'transaction, so a consumer that hid this supplier on SUPPLIER_SUSPENDED learns to stop. ' +
      '`suspensionId` names the episode being lifted; if another episode is open now, the ' +
      'answer is 409 `SUSPENSION_EPISODE_CHANGED` and nothing is written, so one episode’s ' +
      'explanation never closes another.',
  })
  async reinstate(
    @Param('id') id: string,
    @Body(zodPipe(reinstateSupplierSchema)) dto: ReinstateSupplierDto,
  ) {
    return this.suspensions.reinstate(id, dto);
  }
}
