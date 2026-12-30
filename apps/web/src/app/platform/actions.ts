'use server';

import { z } from 'zod';

import { prospectivePortalNavigation, visiblePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { currentReviewProfile } from '@/server/province';
import { csrfMatches } from '@/server/session';
import { plannerScope } from './planner-scope';
import { platformAccess } from './platform-access';

const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const reviewSchema = z.strictObject({
  reviewKey: fingerprint,
  csrfToken: z.string().min(1),
});
const destinationSchema = reviewSchema.extend({ entryKey: fingerprint });

/** A read-only check. Neither the draft nor any imported file leaves the browser. */
async function reviewedScope({
  reviewKey,
  csrfToken,
}: z.infer<typeof reviewSchema>): Promise<ReturnType<typeof plannerScope> | null> {
  try {
    const session = await currentSession();
    if (!session || !csrfMatches(session.csrfToken, csrfToken)) return null;
    const access = await platformAccess(session);
    if (!access?.operatorScope) return null;

    const profile = currentReviewProfile();
    if (!profile) return null;
    const scope = plannerScope(
      profile,
      access.operatorScope,
      prospectivePortalNavigation(session),
      visiblePortalNavigation(session),
    );
    return scope.plannerKey === reviewKey ? scope : null;
  } catch {
    // All refusals look alike, including unavailable or invalid deployment settings.
    return null;
  }
}

export async function checkProvincePlan(input: unknown): Promise<boolean> {
  const request = reviewSchema.safeParse(input);
  return request.success && (await reviewedScope(request.data)) !== null;
}

export async function openProvinceDestination(input: unknown): Promise<string | null> {
  const request = destinationSchema.safeParse(input);
  if (!request.success) return null;
  const scope = await reviewedScope(request.data);
  return scope?.scoped.find(({ entryKey }) => entryKey === request.data.entryKey)?.liveHref ?? null;
}
