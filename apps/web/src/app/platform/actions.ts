'use server';

import { z } from 'zod';

import { prospectivePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { currentReviewProfile } from '@/server/province';
import { csrfMatches } from '@/server/session';
import { plannerScope } from './planner-scope';
import { platformAccess } from './platform-access';

const reviewSchema = z.strictObject({
  reviewKey: z.string().regex(/^[0-9a-f]{64}$/),
  csrfToken: z.string().min(1),
});

/** A read-only check. Neither the draft nor any imported file leaves the browser. */
export async function checkProvincePlan(input: unknown): Promise<boolean> {
  const request = reviewSchema.safeParse(input);
  if (!request.success) return false;
  const { reviewKey, csrfToken } = request.data;
  try {
    const session = await currentSession();
    if (!session || !csrfMatches(session.csrfToken, csrfToken)) return false;
    const access = await platformAccess(session);
    if (!access?.operatorScope) return false;

    const profile = currentReviewProfile();
    if (!profile) return false;
    const navigation = prospectivePortalNavigation(session);
    return plannerScope(profile, access.operatorScope, navigation).plannerKey === reviewKey;
  } catch {
    // All refusals look alike, including unavailable or invalid deployment settings.
    return false;
  }
}
