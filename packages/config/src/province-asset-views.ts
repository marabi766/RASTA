import { z } from 'zod';

// Projection at both HTTP boundaries, before the portal drops event metadata.
// Claim attachments and removals are DOCUMENT events too.
const activity = z.array(
  z.looseObject({
    category: z.string(),
    eventName: z.string().optional(),
    detail: z.looseObject({ kind: z.string().optional() }).optional(),
  }),
);

const timeline = z.object({
  items: activity,
  nextCursor: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
});

const dossier = z.object({
  asset: z.unknown(),
  organizationName: z.string().nullable().optional(),
  currentLocation: z.unknown().optional(),
  compliance: z.object({
    operable: z.boolean(),
    blockers: z.array(z.string()).optional(),
    latestInspection: z.unknown().optional(),
  }),
  // Total and count include hidden events. Never substitute a partial total.
  costs: z.object({
    maintenanceMinor: z.string(),
    partsAndOrdersMinor: z.string(),
  }),
  recentActivity: activity.optional(),
  documents: z.array(z.looseObject({ kind: z.string() })).optional(),
  transferCount: z.number().int().optional(),
});

type Activity = z.infer<typeof activity>;
function visibleEvents(entries: Activity): Activity {
  return entries.filter(
    (entry) =>
      entry.category !== 'INSURANCE' &&
      !entry.eventName?.startsWith('INSURANCE_') &&
      (entry.category !== 'DOCUMENT' ||
        (entry.detail?.kind !== undefined &&
          entry.detail.kind !== 'INSURANCE_POLICY' &&
          !('claimId' in entry.detail))),
  );
}

export function restrictedAssetTimeline(body: unknown): z.infer<typeof timeline> | undefined {
  const parsed = timeline.safeParse(body);
  if (!parsed.success) return undefined;
  return { ...parsed.data, items: visibleEvents(parsed.data.items) };
}

export function restrictedAssetDossier(body: unknown): z.infer<typeof dossier> | undefined {
  const parsed = dossier.safeParse(body);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  if (data.recentActivity) data.recentActivity = visibleEvents(data.recentActivity);
  if (data.documents)
    data.documents = data.documents.filter((row) => row.kind !== 'INSURANCE_POLICY');
  return data;
}
