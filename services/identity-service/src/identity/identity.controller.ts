import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AllowService, AuditorSelfService, Public, Roles, zodPipe } from '@rasta/nest-common';
import {
  IdentityService,
  LIVE_MEMBERSHIP_CALLERS,
  MEMBERSHIP_READ_CALLERS,
} from './identity.service';
import { MEMBERSHIP_ADMIN_ROLES, REGISTRATION_REVIEW_ROLES } from './live-authority';
import {
  approveRegistrationSchema,
  createMembershipSchema,
  createUserSchema,
  directoryParams,
  directoryQuery,
  type DirectoryQuery,
  type OrganizationDirectoryView,
  listRegistrationRequestsQuerySchema,
  listUsersQuerySchema,
  membershipWindowQuerySchema,
  rejectRegistrationSchema,
  revokeMembershipSchema,
  submitRegistrationSchema,
  switchOrganizationSchema,
  updateMembershipRolesSchema,
  updateUserSchema,
  type ApproveRegistrationDto,
  type CreateMembershipDto,
  type CreateUserDto,
  type ListRegistrationRequestsQuery,
  type ListUsersQuery,
  type MembershipWindowQuery,
  type RejectRegistrationDto,
  type RevokeMembershipDto,
  type SubmitRegistrationDto,
  type SwitchOrganizationDto,
  type UpdateMembershipRolesDto,
  type UpdateUserDto,
} from './dto';

/**
 * The OpenAPI security scheme of the service-to-service route: the signed internal
 * token in `X-Internal-Token` (ADR-020), not the bearer. Declared in `main.ts`.
 */
export const INTERNAL_TOKEN_SCHEME = 'internalToken';

/**
 * HTTP surface for identity.
 *
 * Controllers here do three things and nothing else: bind the route, validate
 * the payload, and delegate. Every authorization decision that depends on
 * *which* record is being touched lives in the service, because only the
 * service knows what the record is (AGENTS.md A-10).
 */
@ApiTags('identity')
@Controller({ path: 'users', version: '1' })
export class UserController {
  constructor(private readonly identity: IdentityService) {}

  @Get('organization-directory/:id')
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({ summary: 'List active members and pending applicants of one organization' })
  @ApiParam({ name: 'id', type: String, description: 'Organization ID' })
  directory(
    @Param(zodPipe(directoryParams)) params: { id: string },
    @Query(zodPipe(directoryQuery)) query: DirectoryQuery,
  ): Promise<OrganizationDirectoryView> {
    return this.identity.organizationDirectory(params.id, query);
  }

  @Get('me')
  @AuditorSelfService('the caller reads their own profile and memberships')
  @ApiOperation({ summary: 'The authenticated user, their memberships and effective roles' })
  getCurrentUser() {
    return this.identity.getCurrentUser();
  }

  @Post('me/active-organization')
  @AuditorSelfService('the caller chooses which of their own memberships to act as')
  @HttpCode(200)
  @ApiOperation({ summary: 'Switch which organization subsequent requests act for' })
  switchOrganization(@Body(zodPipe(switchOrganizationSchema)) dto: SwitchOrganizationDto) {
    return this.identity.switchActiveOrganization(dto);
  }

  /**
   * Also callable by notification-service, and by no other service.
   *
   * ADR-054 § 1: recipients are resolved through this endpoint with a
   * `SERVICE` token whose `org_id` claim is signed (ADR-035), so the
   * membership query is scoped to the organization the token was minted for
   * and to nothing else. This widens no human's access — `@Roles` still
   * decides every user token exactly as before — and a service token from any
   * caller not named here is refused by `AuthGuard` (ADR-020).
   */
  @Get()
  @Roles(...MEMBERSHIP_ADMIN_ROLES)
  @AllowService('notification-service')
  @ApiOperation({ summary: 'List users in the requesting organization' })
  list(@Query(zodPipe(listUsersQuerySchema)) query: ListUsersQuery) {
    return this.identity.listUsers(query);
  }

  @Get(':id/organizations')
  @AllowService(...MEMBERSHIP_READ_CALLERS)
  @ApiSecurity(INTERNAL_TOKEN_SCHEME)
  @ApiOperation({
    summary: 'The organizations a user belongs to now, with the roles held in each',
    description:
      'Service-to-service only: `construction-service` or `procurement-service` with a token ' +
      'signed for no tenant, in `X-Internal-Token`; a ' +
      'person, any other service, or a token signed for a tenant is refused 403. Live ' +
      'memberships only, judged on the database clock. With `from`, the organizations the user ' +
      'held a membership in at any time between `from` and the database clock as the query ran ' +
      '(ids only). Used to check a conflict of interest around a bid opening, and around an ' +
      'RFQ opening, evaluation, selection and approval (ADR-070 § 7).',
  })
  liveOrganizations(
    @Param('id') id: string,
    @Query(zodPipe(membershipWindowQuerySchema)) query: MembershipWindowQuery,
  ) {
    return this.identity.getMemberships(id, query.from ? new Date(query.from) : undefined);
  }

  @Get(':id/live-membership')
  @AllowService(...LIVE_MEMBERSHIP_CALLERS)
  @ApiSecurity(INTERNAL_TOKEN_SCHEME)
  @ApiOperation({
    summary: 'Whether a user is a live member of the organization the caller acts for',
    description:
      'Service-to-service only: `fleet-service` with a token signed for a tenant, in ' +
      '`X-Internal-Token`; a person, any other service, or a token signed for no tenant is ' +
      'refused 403. The organization is the signed one, never a parameter. Answers ' +
      '`{ userId, organizationId, live, asOf }`: live = an ACTIVE, not deleted membership ' +
      'whose validity window holds the database clock, of an ACTIVE, not deleted user. A ' +
      'user who does not exist gets the same `live: false` as one who belongs elsewhere. ' +
      'Used before a driver is registered.',
  })
  liveMembership(@Param('id') id: string) {
    return this.identity.getLiveMembership(id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one user' })
  get(@Param('id') id: string) {
    return this.identity.getUser(id);
  }

  @Post()
  @Roles(...MEMBERSHIP_ADMIN_ROLES)
  @ApiOperation({
    summary: 'Create an already-approved user',
    description:
      'Requires an `Idempotency-Key` (400 VALIDATION_FAILED without one). The request is recorded ' +
      'with the user id before the identity-provider account is created, so the same request ' +
      'again — same caller, key, acting organization and body — finishes it: it creates under that ' +
      'id, adopts the account an earlier attempt created, or replays the answer once the user ' +
      'committed. The same key with another body or acting organization: 409 ' +
      'IDEMPOTENCY_KEY_REUSED. A username or email already held, or an account under the username ' +
      'that this request did not create: 409 ALREADY_EXISTS.',
  })
  create(
    @Body(zodPipe(createUserSchema)) dto: CreateUserDto,
    @Headers('idempotency-key') idempotencyKey: unknown,
  ) {
    return this.identity.createUser(dto, idempotencyKey);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a user profile' })
  update(@Param('id') id: string, @Body(zodPipe(updateUserSchema)) dto: UpdateUserDto) {
    return this.identity.updateUser(id, dto);
  }

  @Post(':id/memberships')
  @Roles(...MEMBERSHIP_ADMIN_ROLES)
  @ApiOperation({ summary: 'Add the user to an organization' })
  addMembership(
    @Param('id') id: string,
    @Body(zodPipe(createMembershipSchema)) dto: CreateMembershipDto,
  ) {
    return this.identity.addMembership(id, dto);
  }
}

@ApiTags('identity')
@Controller({ path: 'memberships', version: '1' })
export class MembershipController {
  constructor(private readonly identity: IdentityService) {}

  @Post(':id/roles')
  @HttpCode(200)
  @Roles(...MEMBERSHIP_ADMIN_ROLES)
  @ApiOperation({
    summary: 'Replace the roles held in this organization',
    description:
      'A change that removes a role is written to the identity provider before it commits ' +
      '(ADR-060, D-064). Refused with 503 KEYCLOAK_UNAVAILABLE, nothing changed and no event, ' +
      'when the provider cannot be written; with 503 KEYCLOAK_WRITE_SETTLING and `Retry-After` ' +
      'while an earlier write of the same user may still land (D-069) — only after the caller was ' +
      'authorized for this membership. Sending the same roles again answers the same and emits nothing.',
  })
  updateRoles(
    @Param('id') id: string,
    @Body(zodPipe(updateMembershipRolesSchema)) dto: UpdateMembershipRolesDto,
  ) {
    return this.identity.updateMembershipRoles(id, dto);
  }

  @Post(':id/revoke')
  @HttpCode(204)
  @Roles(...MEMBERSHIP_ADMIN_ROLES)
  @ApiOperation({
    summary: 'Revoke a membership',
    description:
      'Written to the identity provider before it commits (ADR-060, D-064). Refused with ' +
      '503 KEYCLOAK_UNAVAILABLE, the membership still live and no event, when the provider cannot ' +
      'be written; with 503 KEYCLOAK_WRITE_SETTLING and `Retry-After` while an earlier write of ' +
      'the same user may still land (D-069) — only after the caller was authorized for this ' +
      'membership. Revoking an ended membership again answers 204 and emits nothing.',
  })
  async revoke(
    @Param('id') id: string,
    @Body(zodPipe(revokeMembershipSchema)) dto: RevokeMembershipDto,
  ): Promise<void> {
    await this.identity.revokeMembership(id, dto);
  }
}

@ApiTags('identity')
@Controller({ path: 'registration-requests', version: '1' })
export class RegistrationController {
  constructor(private readonly identity: IdentityService) {}

  /**
   * The one endpoint on this service reachable without a token.
   *
   * It cannot grant access: it creates a PENDING user with no Keycloak account
   * and a reviewable request. Rate limiting at the gateway is what stops it
   * being used to flood the review queue; the one answer it gives, whatever
   * became of the request, is what stops it telling anyone whether a username
   * or an email is registered (task 117, F5).
   */
  @Post()
  @HttpCode(202)
  @Public('Self-registration must be reachable before the applicant has an account')
  @ApiOperation({
    summary: 'Submit a request to join the platform',
    description:
      'Always answers 202 `{"status":"RECEIVED"}` to a valid request, whether a reviewable ' +
      'request was recorded or the username or email is already held: the answer never says ' +
      'which, so the endpoint cannot be used to learn who has an account. A reviewer finds ' +
      'recorded requests through the review process, not through this answer.',
  })
  submit(@Body(zodPipe(submitRegistrationSchema)) dto: SubmitRegistrationDto) {
    return this.identity.submitRegistration(dto);
  }

  @Get()
  @Roles(...REGISTRATION_REVIEW_ROLES)
  @ApiOperation({
    summary: 'The registration review queue',
    description:
      'Requests for the organizations the reviewer may provision into (their own, or every ' +
      'organization for a role in USER_PROVISIONING_CROSS_ORG_ROLES), oldest first, filtered by ' +
      '`status` and the exact `username`. The submission answer carries no id, so this is where ' +
      'a reviewer finds a request.',
  })
  listRequests(
    @Query(zodPipe(listRegistrationRequestsQuerySchema)) query: ListRegistrationRequestsQuery,
  ) {
    return this.identity.listRegistrationRequests(query);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @Roles(...REGISTRATION_REVIEW_ROLES)
  @ApiOperation({
    summary: 'Approve a registration and provision the account',
    description:
      'Refused with 409 ALREADY_EXISTS, the registration staying PENDING and nothing approved, ' +
      'when its `details[0].code` is MEMBERSHIP_ALREADY_LIVE (the applicant was given a live ' +
      'membership in the requested organization meanwhile) or ACCOUNT_NOT_FROM_THIS_REGISTRATION ' +
      '(the identity provider holds an account under the username that this registration did not ' +
      'create), and with 409 INVALID_STATE_TRANSITION when another decision on it committed first. ' +
      'Refused with 503 UPSTREAM_UNAVAILABLE and `details[0].code` ACCOUNT_NOT_CONFIRMED, the ' +
      'registration staying PENDING, when the identity provider answered the account creation ' +
      'without its id and no such account can be found; a retry resolves it. ' +
      'The account is enabled only after the approval commits, once; a retry after any failure ' +
      'adopts the account an earlier attempt created, disabling it and clearing its grants first ' +
      'if it is enabled or holds any.',
  })
  approve(
    @Param('id') id: string,
    @Body(zodPipe(approveRegistrationSchema)) dto: ApproveRegistrationDto,
  ) {
    return this.identity.approveRegistration(id, dto);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Roles(...REGISTRATION_REVIEW_ROLES)
  @ApiOperation({
    summary: 'Reject a registration, with a required reason',
    description:
      'Decided under the registration request lock, as approval is: when another decision on ' +
      'the same registration committed first, refused with 409 INVALID_STATE_TRANSITION and ' +
      'nothing written or emitted.',
  })
  reject(
    @Param('id') id: string,
    @Body(zodPipe(rejectRegistrationSchema)) dto: RejectRegistrationDto,
  ) {
    return this.identity.rejectRegistration(id, dto);
  }
}
