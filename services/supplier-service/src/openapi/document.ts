import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { z } from 'zod';
import { performanceSummarySchema } from '../performance/performance-summary';
import {
  applyOperationSecurity,
  INTERNAL_TOKEN_SCHEME,
  isOptionalField,
  objectShapeOf,
  publishedApiErrorSchema,
  routeAccessByOperation,
  toJsonSchema,
  type ServiceRouteUsers,
} from '@rasta/nest-common';
import {
  approveQualificationSchema,
  listQualifiedForQuerySchema,
  qualificationDecisionLookupSchema,
  qualificationDecisionReceiptSchema,
  qualificationLookupSchema,
  qualificationReceiptSchema,
  qualificationViewSchema,
  registerSupplierSchema,
  registrationLookupSchema,
  registrationReceiptSchema,
  reinstateSupplierSchema,
  rejectQualificationSchema,
  reviewQueueQuerySchema,
  searchSuppliersQuerySchema,
  orderEligibilitySchema,
  standingOfSchema,
  standingSnapshotPageSchema,
  standingSnapshotQuerySchema,
  submitQualificationSchema,
  supplierDetailViewSchema,
  supplierDirectoryViewSchema,
  suspendSupplierSchema,
  suspensionLookupSchema,
  suspensionReceiptSchema,
} from '../supplier/dto';

/**
 * Fills in what Nest cannot see.
 *
 * Nest derives paths, methods and security from the decorators; it cannot see a
 * Zod schema, so the payload shapes are added afterwards from the very schemas
 * the service validates with. One definition rather than a decorated class and a
 * hand-written document that drift.
 *
 * The response bodies matter more here than in most services, because the
 * difference between the two projections is a security boundary: a client that
 * believed `GET /v1/suppliers` returned the detail view would build a UI around
 * evidence identifiers it will never receive, and — worse — a reviewer building
 * against it might assume the directory already shows them what the queue does.
 * The document says which is which.
 */

const cursorPageOf = (item: z.ZodTypeAny) =>
  z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  });

/** The private queue entry: a qualification plus who it belongs to. */
const reviewQueueEntrySchema = qualificationViewSchema.extend({
  supplierId: z.string(),
  supplierOrganizationId: z.string(),
  supplierDisplayName: z.string(),
});

/**
 * Success responses, each with the status the handler actually answers.
 *
 * The status is written down beside the schema rather than derived from the
 * method, because deriving it is exactly how document-service published a `201`
 * for an endpoint that answers `200` (commit cb8d435). Two of the POSTs here
 * create something and answer `201`. The others answer `200`.
 */
const PERFORMANCE_ROUTE = 'GET /v1/suppliers/{id}/performance';
const REGISTRATION_LOOKUP_ROUTE = 'POST /v1/suppliers/registrations/lookup';
const QUALIFICATION_LOOKUP_ROUTE = 'POST /v1/suppliers/{id}/qualifications/lookup';
const DECISION_LOOKUP_ROUTE =
  'POST /v1/suppliers/{id}/qualifications/{qualificationId}/decision/lookup';
const SUSPENSION_LOOKUP_ROUTE = 'POST /v1/suppliers/{id}/suspensions/lookup';
const PRIVATE_ROUTES = new Set([
  PERFORMANCE_ROUTE,
  REGISTRATION_LOOKUP_ROUTE,
  QUALIFICATION_LOOKUP_ROUTE,
  DECISION_LOOKUP_ROUTE,
  SUSPENSION_LOOKUP_ROUTE,
]);
const RESPONSE_BODIES: Record<string, { status: '200' | '201'; schema: z.ZodTypeAny }> = {
  'POST /v1/suppliers': { status: '201', schema: supplierDetailViewSchema },
  [REGISTRATION_LOOKUP_ROUTE]: { status: '200', schema: registrationReceiptSchema },
  'GET /v1/suppliers/{id}': { status: '200', schema: supplierDetailViewSchema },
  [PERFORMANCE_ROUTE]: { status: '200', schema: performanceSummarySchema },
  'POST /v1/suppliers/{id}/suspend': { status: '200', schema: supplierDetailViewSchema },
  'POST /v1/suppliers/{id}/reinstate': { status: '200', schema: supplierDetailViewSchema },
  [SUSPENSION_LOOKUP_ROUTE]: { status: '200', schema: suspensionReceiptSchema },

  // The catalogue-safe projection. Deliberately a different schema from the
  // detail view above, and published as one.
  'GET /v1/suppliers': { status: '200', schema: cursorPageOf(supplierDirectoryViewSchema) },
  'GET /v1/suppliers/qualified': {
    status: '200',
    schema: cursorPageOf(supplierDirectoryViewSchema),
  },

  'GET /v1/suppliers/qualifications': {
    status: '200',
    schema: cursorPageOf(reviewQueueEntrySchema),
  },
  // Service reads return only the decision or the permitted standing projection.
  'GET /v1/suppliers/order-eligibility': { status: '200', schema: orderEligibilitySchema },
  'GET /v1/suppliers/standing-snapshot': { status: '200', schema: standingSnapshotPageSchema },
  'GET /v1/suppliers/standing-snapshot/{organizationId}': {
    status: '200',
    schema: standingOfSchema,
  },
  'POST /v1/suppliers/{id}/qualifications': { status: '201', schema: qualificationViewSchema },
  [QUALIFICATION_LOOKUP_ROUTE]: { status: '200', schema: qualificationReceiptSchema },
  [DECISION_LOOKUP_ROUTE]: { status: '200', schema: qualificationDecisionReceiptSchema },
  'POST /v1/suppliers/{id}/qualifications/{qualificationId}/approve': {
    status: '200',
    schema: qualificationViewSchema,
  },
  'POST /v1/suppliers/{id}/qualifications/{qualificationId}/reject': {
    status: '200',
    schema: qualificationViewSchema,
  },
};

const REQUEST_BODIES: Record<string, z.ZodTypeAny> = {
  'POST /v1/suppliers': registerSupplierSchema,
  [REGISTRATION_LOOKUP_ROUTE]: registrationLookupSchema,
  'POST /v1/suppliers/{id}/qualifications': submitQualificationSchema,
  [QUALIFICATION_LOOKUP_ROUTE]: qualificationLookupSchema,
  [DECISION_LOOKUP_ROUTE]: qualificationDecisionLookupSchema,
  'POST /v1/suppliers/{id}/qualifications/{qualificationId}/approve': approveQualificationSchema,
  'POST /v1/suppliers/{id}/qualifications/{qualificationId}/reject': rejectQualificationSchema,
  'POST /v1/suppliers/{id}/suspend': suspendSupplierSchema,
  'POST /v1/suppliers/{id}/reinstate': reinstateSupplierSchema,
  [SUSPENSION_LOOKUP_ROUTE]: suspensionLookupSchema,
};

const QUERY_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'GET /v1/suppliers': searchSuppliersQuerySchema,
  'GET /v1/suppliers/qualified': listQualifiedForQuerySchema,
  'GET /v1/suppliers/qualifications': reviewQueueQuerySchema,
  'GET /v1/suppliers/standing-snapshot': standingSnapshotQuerySchema,
};

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'The request does not match the published schema. Unknown fields are refused rather than ignored, so a misspelled field is a 400 and never a silently dropped value.',
  401: 'No credentials, or a token that is expired or invalid',
  403: 'Authenticated, but not permitted. Also returned when a platform operator belongs to the supplier’s own organization: no role exempts anybody from the rule that a supplier organization may not decide its own qualification, suspension or reinstatement.',
  404: 'Not found — also returned for a supplier owned by another organization, so its existence is never disclosed through the private endpoints. The directory is where a stranger legitimately learns a supplier exists, and it returns a catalogue-safe object.',
  409: 'Conflict. `ALREADY_EXISTS`: this organization already has a supplier profile. `OPTIMISTIC_LOCK_FAILED` with `details[].code` `SUSPENSION_EPISODE_CHANGED` (suspend and reinstate only): the supplier’s suspension history is no longer the one the request names — reinstate’s `suspensionId` is not the open episode, or suspend’s `latestSuspensionId` is not the newest — and nothing was written; read the supplier again.',
  422: 'The request is well-formed but a business rule refuses it (see `code`) — a qualification that is already decided, a second submission for a capability that is open or approved, suspending a supplier that is already suspended, or reinstating one that is not.',
  500: 'Unexpected server error',
};

/**
 * Every `@AllowService` route (FU-075) and whether a user token is still admitted there. Which
 * token a route takes is read from the guard's own metadata (`applyOperationSecurity`,
 * @rasta/nest-common); this table states only what no decorator does — `users-refused` is
 * enforced by the service checks in `access.ts`.
 */
export const SERVICE_ROUTES: Readonly<Record<string, ServiceRouteUsers>> = {
  'GET /v1/suppliers/order-eligibility': 'users-refused',
  'GET /v1/suppliers/standing-snapshot': 'users-refused',
  'GET /v1/suppliers/standing-snapshot/{organizationId}': 'users-refused',
};

/**
 * The published `security` of every operation, from the guard's metadata on `app`. The scheme's
 * text is this service's own: its service tokens are signed for no tenant, not for one.
 */
export function publishOperationSecurity(
  document: OpenAPIObject,
  app: INestApplication,
): OpenAPIObject {
  applyOperationSecurity(document, routeAccessByOperation(app), SERVICE_ROUTES);
  const scheme = document.components?.securitySchemes?.[INTERNAL_TOKEN_SCHEME] as {
    description?: string;
  };
  scheme.description =
    'Internal token for supplier-service without an Authorization header. Marketplace-service ' +
    'must sign the seller organization for order eligibility. Standing snapshots require a ' +
    'tenant-less construction-service token or, for one organization only, procurement-service.';
  return document;
}

export function enrichOpenApiDocument(document: OpenAPIObject): OpenAPIObject {
  document.components ??= {};
  document.components.schemas ??= {};
  document.components.schemas.ApiError = toJsonSchema(publishedApiErrorSchema) as never;

  for (const [path, operations] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(operations)) {
      if (!isOperation(operation)) continue;

      const key = `${method.toUpperCase()} ${path}`;

      // Every operation's `security` is `publishOperationSecurity`'s, from the
      // guard's metadata (FU-075), never from the path: "closed by default" is a
      // property of the contract a client reads as much as of the code.

      const body = REQUEST_BODIES[key];
      if (body) {
        operation.requestBody = {
          required: true,
          content: { 'application/json': { schema: toJsonSchema(body) } },
        };
      }

      const query = QUERY_SCHEMAS[key];
      if (query) {
        operation.parameters = [...(operation.parameters ?? []), ...toQueryParameters(query)];
      }

      const response = RESPONSE_BODIES[key];
      if (response) {
        operation.responses ??= {};
        operation.responses[response.status] = {
          description: 'Success',
          ...(PRIVATE_ROUTES.has(key)
            ? {
                headers: {
                  'Cache-Control': { schema: { type: 'string', enum: ['private, no-store'] } },
                },
              }
            : {}),
          content: { 'application/json': { schema: toJsonSchema(response.schema) } },
        };
      }

      for (const [status, description] of Object.entries(ERROR_DESCRIPTIONS)) {
        operation.responses ??= {};
        operation.responses[status] ??= {
          description,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/ApiError' } },
          },
        };
      }
    }
  }

  return document;
}

interface MutableOperation {
  requestBody?: unknown;
  parameters?: unknown[];
  responses?: Record<string, unknown>;
  description?: string;
}

function isOperation(value: unknown): value is MutableOperation {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turns a query DTO into OpenAPI parameters.
 *
 * Reads the object's shape after unwrapping the effects wrappers a
 * `.superRefine()` adds — otherwise a schema with a cross-field rule publishes
 * no parameters at all, and the failure is invisible because the document is
 * still valid.
 */
function toQueryParameters(schema: z.ZodType): unknown[] {
  const shape = objectShapeOf(schema);
  if (!shape) return [];

  return Object.entries(shape).map(([name, member]) => {
    const jsonSchema = toJsonSchema(member);
    return {
      name,
      in: 'query',
      required: !isOptionalField(member),
      schema: jsonSchema,
    };
  });
}
