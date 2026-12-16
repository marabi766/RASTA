import { z } from 'zod';
import {
  cursorPaginationSchema,
  ID_PREFIXES,
  isoDateTime,
  plainText,
  referenceId,
  seedIdSchema,
} from '@rasta/contracts';
import { uniqueText } from '@rasta/nest-common';

/**
 * Request and response shapes.
 *
 * Every input schema is `.strict()`: an unrecognised field is rejected rather
 * than ignored. Silently dropping unknown keys is how mass-assignment bugs and
 * "I set that field, why didn't it save?" support tickets both start.
 */

const organizationId = seedIdSchema(ID_PREFIXES.organization);

/**
 * Persian names are the norm here, so the pattern allows Arabic-script letters,
 * Latin letters, spaces, ZWNJ (نیم‌فاصله) and hyphens. A name is a label, not
 * an identifier — the rule exists to reject control characters and markup, not
 * to police what a person may be called.
 *
 * Deliberately NOT the shared display-text rule: no digits, no comma-like
 * punctuation. Whitespace stays `\s`, exactly as before the display-text work:
 * a stored name may hold a tab or a line break, and the unchanged PATCH of it
 * must keep validating. Tightening it (one line, no BOM) is a separate change
 * that canonicalises the stored names first.
 *
 * The lookahead refuses every bidirectional control (`\p{Bidi_Control}`): the
 * script class alone admits U+061C ARABIC LETTER MARK, an Arabic-script one.
 * One pattern, so the published OpenAPI `pattern` states both rules.
 */
const personName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    /^(?![\s\S]*\p{Bidi_Control})[\p{Script=Arabic}\p{Script=Latin}\p{Mark}\s‌'’\-.]+$/u,
    'Name contains unsupported characters',
  );

export const USER_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED'] as const;
export const MEMBERSHIP_STATUSES = ['ACTIVE', 'SUSPENDED', 'REVOKED'] as const;

export const PLATFORM_ROLES = [
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'DRIVER',
  'OPERATOR',
  'PROCUREMENT_USER',
  'SUPPLIER',
  'WORKSHOP',
  'CONTRACTOR',
  'AUDITOR',
] as const;

export const roleSchema = z.enum(PLATFORM_ROLES);
export type PlatformRole = z.infer<typeof roleSchema>;

export const DIRECTORY_PAGE_SIZE = 40;
const directoryCursor = z.string().regex(/^[A-Za-z0-9_-]{1,90}$/);
export const directoryParams = z.strictObject({ id: organizationId });
export const directoryQuery = z.strictObject({
  membersAfter: directoryCursor.optional(),
  pendingAfter: directoryCursor.optional(),
});
export type DirectoryQuery = z.infer<typeof directoryQuery>;

// Arabic-script letters and decimal digits share a script. Keep phone numbers out of names.
const directoryName = personName.refine((value) => !/\p{Nd}/u.test(value));
export const directoryPerson = z
  .object({
    firstName: directoryName,
    lastName: directoryName,
    roles: z.array(roleSchema).max(PLATFORM_ROLES.length),
  })
  .transform(({ firstName, lastName, roles }) => ({ name: firstName + ' ' + lastName, roles }));

export interface OrganizationDirectoryView {
  organizationId: string;
  members: z.output<typeof directoryPerson>[];
  pending: z.output<typeof directoryPerson>[];
  membersAfter: string | null;
  pendingAfter: string | null;
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/**
 * A login name in its one form (FU-084): folded like every uniqueness-compared text (Arabic and
 * Persian digits to Latin, presentation forms, blanks) and case-folded, so `Ali` is `ali`, then held
 * to lowercase ASCII. `ck_user_login_printable_ascii` and `ux_user_username_login_key` say the same.
 */
const canonicalUsername = uniqueText({ caseFold: true }).pipe(
  z
    .string()
    .min(3)
    .max(64)
    .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/, 'Username must be lowercase alphanumeric'),
);

export const createUserSchema = z
  .object({
    username: canonicalUsername,
    email: z.string().trim().toLowerCase().email().max(255),
    firstName: personName,
    lastName: personName,
    /** Iranian mobile, in either local or E.164 form. */
    phone: z
      .string()
      .trim()
      .regex(/^(?:\+98|0)9\d{9}$/, 'Phone must be a valid Iranian mobile number')
      .optional(),
    organizationId,
    roles: z.array(roleSchema).min(1).max(PLATFORM_ROLES.length),
  })
  .strict();

export type CreateUserDto = z.infer<typeof createUserSchema>;

export const updateUserSchema = z
  .object({
    firstName: personName.optional(),
    lastName: personName.optional(),
    phone: z
      .string()
      .trim()
      .regex(/^(?:\+98|0)9\d{9}$/)
      .nullable()
      .optional(),
  })
  .strict()
  // A PATCH with no fields is almost always a client bug, and answering 200
  // hides it.
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateUserDto = z.infer<typeof updateUserSchema>;

export const listUsersQuerySchema = cursorPaginationSchema
  .extend({
    status: z.enum(USER_STATUSES).optional(),
    role: roleSchema.optional(),
    /** Free-text over name, username and email. */
    q: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

/**
 * `GET /v1/users/:id/organizations`: no `from` is "now" (the live memberships, with their
 * roles); with `from`, the organizations the user held a membership in at any time between
 * `from` and the database's clock as the query ran.
 */
export const membershipWindowQuerySchema = z
  .object({ from: z.string().check(isoDateTime()).optional() })
  .strict();

export type MembershipWindowQuery = z.infer<typeof membershipWindowQuerySchema>;

// ---------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------

export const createMembershipSchema = z
  .object({
    organizationId,
    roles: z.array(roleSchema).min(1).max(PLATFORM_ROLES.length),
    validUntil: z.string().check(isoDateTime()).optional(),
  })
  .strict();

export type CreateMembershipDto = z.infer<typeof createMembershipSchema>;

export const updateMembershipRolesSchema = z
  .object({
    roles: z.array(roleSchema).min(1).max(PLATFORM_ROLES.length),
    /** Recorded on the audit event. Role changes need a stated why. */
    reason: plainText().min(3).max(500),
  })
  .strict();

export type UpdateMembershipRolesDto = z.infer<typeof updateMembershipRolesSchema>;

export const revokeMembershipSchema = z.object({ reason: plainText().min(3).max(500) }).strict();

export type RevokeMembershipDto = z.infer<typeof revokeMembershipSchema>;

export const switchOrganizationSchema = z.object({ organizationId }).strict();
export type SwitchOrganizationDto = z.infer<typeof switchOrganizationSchema>;

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const registrationUsername = canonicalUsername;

export const submitRegistrationSchema = z
  .object({
    username: registrationUsername,
    email: z.string().trim().toLowerCase().email().max(255),
    firstName: personName,
    lastName: personName,
    phone: z
      .string()
      .trim()
      .regex(/^(?:\+98|0)9\d{9}$/)
      .optional(),
    requestedOrganizationId: organizationId,
    requestedRoles: z.array(roleSchema).min(1).max(PLATFORM_ROLES.length),
    justification: plainText().max(1000).optional(),
    /**
     * Document ids from document-service. Never file contents. Stored as
     * given, so no control or format character, bidi controls included (#209).
     */
    documentRefs: z.array(referenceId().min(1)).max(10).prefault([]),
  })
  .strict();

export type SubmitRegistrationDto = z.infer<typeof submitRegistrationSchema>;

export const approveRegistrationSchema = z
  .object({
    /** Lets the reviewer grant something narrower than what was asked for. */
    roles: z.array(roleSchema).min(1).max(PLATFORM_ROLES.length).optional(),
  })
  .strict();

export const REGISTRATION_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

/**
 * `GET /v1/registration-requests`: the review queue. The public submission no
 * longer answers with the request's id (task 117, F5), so this is where a
 * reviewer finds a request — by status, or by the applicant's exact username.
 */
export const listRegistrationRequestsQuerySchema = cursorPaginationSchema
  .extend({
    status: z.enum(REGISTRATION_STATUSES).optional(),
    username: registrationUsername.optional(),
  })
  .strict();

export type ListRegistrationRequestsQuery = z.infer<typeof listRegistrationRequestsQuerySchema>;

export type ApproveRegistrationDto = z.infer<typeof approveRegistrationSchema>;

export const rejectRegistrationSchema = z
  .object({
    // Required, not optional. A refusal a person cannot understand or appeal
    // is not a decision, and the product document is built on traceability.
    reason: plainText().min(10).max(1000),
  })
  .strict();

export type RejectRegistrationDto = z.infer<typeof rejectRegistrationSchema>;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export interface MembershipView {
  id: string;
  organizationId: string;
  organizationName: string | null;
  roles: string[];
  status: string;
  validFrom: string;
  validUntil: string | null;
}

export interface UserView {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  status: string;
  activeOrganizationId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CurrentUserView extends UserView {
  memberships: MembershipView[];
  /** Roles in the organization this request acts for. */
  effectiveRoles: string[];
  /**
   * The roles this caller may grant to somebody else, from the configured
   * ladder (`role-grants.ts`, `docs/24` Q-60).
   *
   * Here so a client can render a role picker offering what the service would
   * actually accept. It is **not** a permission check — the ladder is enforced
   * on every write whatever a client sends, and `docs/16` § ۱۶٫۱۱ says hiding
   * a control is not a security control. It exists because the ladder is
   * deployment configuration: a client that hardcodes the list silently
   * disagrees with the service the moment `ROLE_GRANTS_BY_*` changes, either
   * offering a role that will be refused or hiding one that would have worked.
   *
   * Empty for a caller who may grant nothing, which is most of them.
   */
  grantableRoles: string[];
}

export interface RegistrationRequestView {
  id: string;
  userId: string;
  username: string;
  email: string;
  fullName: string;
  requestedOrganizationId: string;
  requestedRoles: string[];
  justification: string | null;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
}
