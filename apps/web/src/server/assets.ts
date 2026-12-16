import { restrictedAssetDossier, restrictedAssetTimeline } from '@rasta/config';
import { moduleEnabled } from './province';
import { z } from 'zod';
import { callGateway, GatewayRequestError } from './gateway';
import { tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import { renderableDate } from './instant';
import type { WebSession } from './session';

/**
 * Reading assets through the gateway (ADR-058 § 3, ADR-059 § 3).
 *
 * The schemas below mirror asset-service's views and keep **only what a screen
 * renders**. Zod drops everything else, which is the point: the dossier
 * response carries coordinates, document references and raw specification
 * blobs, and a field that never enters this process cannot be leaked by a
 * template, serialized into the page for hydration, or accidentally logged.
 *
 * Nothing here decides anything. Whether this person may see this asset is
 * settled by the gateway and by asset-service, per request, and a 403 arrives
 * here as an outcome to render rather than a rule to re-implement
 * (`docs/16 § ۱۶٫۱۱`: hiding a control is not a security control).
 */

/**
 * The status and type vocabularies (`@/lib/asset-fields`) are not enforced
 * on a response, on purpose.
 *
 * A value this portal does not know means asset-service has moved ahead of it.
 * Rendering it plainly is better than refusing the whole page, so the schema
 * accepts any string and the label functions fall back to the raw value —
 * visible, unmistakable, and impossible to confuse with a translated label.
 */
const assetSchema = z.object({
  id: z.string(),
  assetTag: z.string().nullable().prefault(null),
  name: z.string(),
  type: z.string(),
  status: z.string(),
  manufacturer: z.string().nullable().prefault(null),
  model: z.string().nullable().prefault(null),
  manufactureYear: z.number().int().nullable().prefault(null),
  commissionedAt: renderableDate.nullable().prefault(null),
  /**
   * What an edit is made against (`expectedVersion`). Absent from a service
   * that predates it, and then the edit form is not offered: an edit with no
   * version is the lost update this exists to prevent.
   */
  version: z.number().int().min(1).optional(),
});

export type AssetSummary = z.infer<typeof assetSchema>;

// Check the entire page before assetSchema strips organizationId from each row.
const assetPageIdentitySchema = z.object({
  items: z.array(z.object({ organizationId: z.string().min(1) })),
});

const assetPageSchema = z.object({
  items: z.array(assetSchema),
  nextCursor: z.string().nullable().prefault(null),
  hasMore: z.boolean().prefault(false),
});

export type AssetPage = z.infer<typeof assetPageSchema>;

const complianceSchema = z.object({
  operable: z.boolean(),
  /** Every reason this asset cannot be dispatched, not only the first. */
  blockers: z.array(z.string()).prefault([]),
  activeInsurance: z
    .object({
      policyNumber: z.string(),
      insurerName: z.string(),
      validTo: renderableDate,
      daysUntilExpiry: z.number().int(),
    })
    .nullable()
    .prefault(null),
  latestInspection: z
    .object({
      certificateNo: z.string().nullable().prefault(null),
      centerName: z.string().nullable().prefault(null),
      validTo: renderableDate,
      result: z.string(),
      daysUntilExpiry: z.number().int(),
    })
    .nullable()
    .prefault(null),
});

const timelineEntrySchema = z.object({
  id: z.string(),
  category: z.string(),
  title: z.string(),
  description: z.string().nullable().prefault(null),
  /** Minor units as a string — a rial total does not survive a JSON number. */
  amountMinor: z.string().nullable().prefault(null),
  occurredAt: renderableDate,
});

export type TimelineEntry = z.infer<typeof timelineEntrySchema>;

/**
 * A document reference as the dossier lists it — the reference asset-service
 * keeps on the machine, not the file (`server/asset-documents.ts`).
 */
export const assetDocumentSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  kind: z.string(),
  title: z.string(),
  issuedAt: renderableDate.nullable().prefault(null),
  expiresAt: renderableDate.nullable().prefault(null),
});

export type AssetDocumentSummary = z.infer<typeof assetDocumentSchema>;

// Check the raw reply before either projection drops fields such as organizationId.
const dossierIdentitySchema = z.object({
  asset: z.object({ id: z.string().min(1), organizationId: z.string().min(1) }),
});

const dossierSchema = z.object({
  asset: assetSchema,
  organizationName: z.string().nullable().prefault(null),
  compliance: complianceSchema,
  costs: z.object({
    totalMinor: z.string(),
    maintenanceMinor: z.string(),
    partsAndOrdersMinor: z.string(),
    entryCount: z.number().int(),
  }),
  recentActivity: z.array(timelineEntrySchema).prefault([]),
  documents: z.array(assetDocumentSchema).prefault([]),
  transferCount: z.number().int().prefault(0),
});

const limitedDossierSchema = dossierSchema.extend({
  compliance: complianceSchema.extend({ activeInsurance: z.undefined().optional() }),
  costs: dossierSchema.shape.costs.extend({
    totalMinor: z.undefined().optional(),
    entryCount: z.undefined().optional(),
  }),
});

export type AssetDossier = z.infer<typeof dossierSchema> | z.infer<typeof limitedDossierSchema>;

/**
 * Every way a read can end, as something a screen can render.
 *
 * `FORBIDDEN` and `NOT_FOUND` are kept apart from a general failure because
 * they are different sentences to a person: one says "this is not yours", the
 * other says "this is not here". Folding them into one error state would make
 * the screen tell somebody the wrong thing about their own permissions.
 */
export type ReadResult<T> =
  | { readonly kind: 'OK'; readonly data: T }
  | { readonly kind: 'FORBIDDEN' }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UNAVAILABLE'; readonly status: number; readonly correlationId: string }
  | { readonly kind: 'MALFORMED'; readonly correlationId: string };

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  // The schema itself rather than its output type: several fields here carry
  // a `.prefault()`, so the parsed value is narrower than what Zod accepts, and
  // a `ZodType<T>` parameter would make the two disagree at every call site.
  schema: S,
  project?: (body: unknown, organizationId: string | null) => unknown,
): Promise<ReadResult<z.infer<S>>> {
  try {
    const credential = tenantCredential(session);
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential,
    });

    // Filter before parsing display fields so event metadata is still available.
    const parsed = schema.safeParse(
      project ? project(response.data, credential.organizationId) : response.data,
    );
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

/**
 * The one reader of a gateway path into a schema, for modules that read other
 * resources of an asset (`asset-records.ts`) and want the same outcomes as the
 * dossier — an outcome to render, never a rule to re-implement.
 */
export { read as readFromGateway };

export interface AssetListQuery {
  readonly status?: string;
  readonly type?: string;
  readonly q?: string;
  readonly cursor?: string;
}

/** How many rows one page shows. The service caps it far higher; this is a screen. */
export const ASSETS_PER_PAGE = 20;

export function fetchAssets(
  session: WebSession,
  query: AssetListQuery = {},
): Promise<ReadResult<AssetPage>> {
  const params = new URLSearchParams({ limit: String(ASSETS_PER_PAGE) });
  // Only what the caller actually set. An empty `q=` is a filter the service
  // would refuse, and a filter nobody asked for.
  if (query.status) params.set('status', query.status);
  if (query.type) params.set('type', query.type);
  if (query.q) params.set('q', query.q);
  if (query.cursor) params.set('cursor', query.cursor);

  return read(session, `/v1/assets?${params.toString()}`, assetPageSchema, (body, tenant) => {
    const page = assetPageIdentitySchema.safeParse(body);
    if (!page.success || page.data.items.some((item) => item.organizationId !== tenant)) {
      return undefined;
    }
    return body;
  });
}

export function fetchDossier(
  session: WebSession,
  assetId: string,
): Promise<ReadResult<AssetDossier>> {
  // The id goes in a path segment, so it is encoded rather than interpolated:
  // an id containing a slash would otherwise address a different endpoint.
  const path = `/v1/assets/${encodeURIComponent(assetId)}/dossier`;
  const insurance = moduleEnabled('insurance');
  return read(session, path, insurance ? dossierSchema : limitedDossierSchema, (body, tenant) => {
    const identity = dossierIdentitySchema.safeParse(body);
    if (!identity.success) return undefined;
    const { asset } = identity.data;
    if (asset.id !== assetId || asset.organizationId !== tenant) return undefined;
    return insurance ? body : restrictedAssetDossier(body);
  });
}

const timelinePageSchema = z.object({
  items: z.array(timelineEntrySchema),
  nextCursor: z.string().nullable().prefault(null),
  hasMore: z.boolean().prefault(false),
});

export type AssetTimelinePage = z.infer<typeof timelinePageSchema>;

export interface AssetTimelineQuery {
  readonly category?: string;
  readonly cursor?: string;
}

/** How many rows one page shows. The service caps it far higher; this is a screen. */
export const ASSET_TIMELINE_PER_PAGE = 20;

export function fetchAssetTimeline(
  session: WebSession,
  assetId: string,
  query: AssetTimelineQuery = {},
): Promise<ReadResult<AssetTimelinePage>> {
  const params = new URLSearchParams({ limit: String(ASSET_TIMELINE_PER_PAGE) });
  // Only what the caller actually set — `category` is a strict enum on
  // asset-service's side, and an empty value would be refused rather than
  // read as "no filter".
  if (query.category) params.set('category', query.category);
  if (query.cursor) params.set('cursor', query.cursor);

  return read(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/timeline?${params.toString()}`,
    timelinePageSchema,
    moduleEnabled('insurance') ? undefined : restrictedAssetTimeline,
  );
}
