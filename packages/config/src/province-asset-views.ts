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

// AssetService sends free text. Only disclose known lifecycle and inspection
// reasons, even if a future policy blocker changes wording. The portal renders
// unknown labels verbatim, so the fallback is already in Persian.
const PUBLIC_BLOCKERS = new Set([
  'Asset status is REGISTERED',
  'Asset status is ACTIVE',
  'Asset status is ASSIGNED',
  'Asset status is IDLE',
  'Asset status is IN_MAINTENANCE',
  'Asset status is OUT_OF_SERVICE',
  'Asset status is DECOMMISSIONED',
  'No technical inspection on record',
  'The most recent technical inspection failed',
  'The technical inspection certificate has expired',
]);
const DISPATCH_RESTRICTION = 'اعزام این دستگاه محدود شده است';

function visibleBlockers(reasons: string[]): string[] {
  const visible = new Set<string>();
  for (const reason of reasons) {
    visible.add(PUBLIC_BLOCKERS.has(reason) ? reason : DISPATCH_RESTRICTION);
  }
  return [...visible];
}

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
  const { data } = parsed;
  const items = visibleEvents(data.items);
  // An older upstream may have paginated on a row we just removed. Never
  // forward that identifier or advertise a continuation we cannot verify.
  if (
    data.nextCursor &&
    data.items.some((entry) => entry['id'] === data.nextCursor && !items.includes(entry))
  ) {
    return { items, nextCursor: null, hasMore: false };
  }
  return { ...data, items };
}

export function restrictedAssetDossier(body: unknown): z.infer<typeof dossier> | undefined {
  const parsed = dossier.safeParse(body);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  if (data.compliance.blockers)
    data.compliance.blockers = visibleBlockers(data.compliance.blockers);
  if (data.recentActivity) data.recentActivity = visibleEvents(data.recentActivity);
  if (data.documents)
    data.documents = data.documents.filter((row) => row.kind !== 'INSURANCE_POLICY');
  return data;
}
