import { z } from 'zod';

const OWNERSHIP_REQUIRED = 'برای فعال‌سازی دستگاه، سند مالکیت یا کارت شناسایی دستگاه را ثبت کنید.';
const OWNERSHIP_REFUSALS = new Set([
  OWNERSHIP_REQUIRED,
  'The asset cannot be activated without an ownership title or registration card.',
  'The asset cannot be activated without an insurance policy currently in force and an ownership title or registration card.',
]);
const PUBLIC_TRANSFER_REFUSALS = new Set([
  'The asset already belongs to that organization',
  'The receiving organization is not active and cannot take ownership',
  'The asset is ASSIGNED. End the assignment or repair before transferring it.',
  'The asset is IN_MAINTENANCE. End the assignment or repair before transferring it.',
  'The asset still has open work with its current owner. End the assignment or repair before transferring it.',
]);

// Only for lifecycle POST refusals (422). An older owner may send raw reasons,
// a newer one already projected them. Both must yield the same public message.
export function restrictedAssetRefusal(
  operation: string | undefined,
): ((message: string) => string) | undefined {
  switch (operation) {
    case 'activate':
    case 'status':
      return (message) =>
        OWNERSHIP_REFUSALS.has(message) ? OWNERSHIP_REQUIRED : 'شرایط فعال‌سازی دستگاه کامل نیست.';
    case 'transfer':
      return (message) =>
        PUBLIC_TRANSFER_REFUSALS.has(message)
          ? message
          : 'در حال حاضر انتقال مالکیت دستگاه امکان‌پذیر نیست.';
    default:
      return undefined;
  }
}

// Q-98. An asset kind describes the use of a document, its class comes
// from document-service. Unknown and historical unverified pairs stay private.
export const ASSET_DOCUMENT_CLASSES = {
  OWNERSHIP_TITLE: 'OTHER',
  REGISTRATION_CARD: 'OTHER',
  INSURANCE_POLICY: 'INSURANCE_POLICY',
  TECHNICAL_INSPECTION: 'INSPECTION_REPORT',
  PURCHASE_INVOICE: 'OTHER',
  MANUAL: 'OTHER',
  PHOTO: 'DAMAGE_PHOTO',
  OTHER: 'OTHER',
} as const;

export function isPublicAssetDocument(value: unknown): boolean {
  if (
    !value ||
    typeof value !== 'object' ||
    'claimId' in value ||
    !('kind' in value) ||
    !('documentClass' in value)
  )
    return false;
  return Object.entries(ASSET_DOCUMENT_CLASSES).some(
    ([kind, documentClass]) =>
      documentClass !== 'INSURANCE_POLICY' &&
      value.kind === kind &&
      value.documentClass === documentClass,
  );
}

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
      (entry.category !== 'DOCUMENT' || isPublicAssetDocument(entry.detail)),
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
  if (data.documents) data.documents = data.documents.filter(isPublicAssetDocument);
  return data;
}
