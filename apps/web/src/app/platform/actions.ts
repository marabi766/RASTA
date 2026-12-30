'use server';

import { createHmac } from 'node:crypto';
import { z } from 'zod';

import { prospectivePortalNavigation, visiblePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { currentReviewProfile } from '@/server/province';
import { csrfMatches } from '@/server/session';
import { sessionRoles } from '@/server/session-organization';
import { plannerScope } from './planner-scope';
import { platformAccess } from './platform-access';

const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const reviewSchema = z.strictObject({
  reviewKey: fingerprint,
  csrfToken: z.string().min(1),
});
const destinationSchema = reviewSchema.extend({ entryKey: fingerprint });
const purposeSchema = z.literal('retain').optional();

type ScopedEntry = ReturnType<typeof plannerScope>['scoped'][number];
export type RequiredDestination = Pick<ScopedEntry, 'label' | 'providers'> & { key: string };
type ReviewedScope = Pick<ReturnType<typeof plannerScope>, 'scoped' | 'enabled'> & {
  destinationFor: (entry: ScopedEntry) => RequiredDestination;
};

/** A read-only check. Neither the draft nor any imported file leaves the browser. */
async function reviewedScope({
  reviewKey,
  csrfToken,
}: z.infer<typeof reviewSchema>): Promise<ReviewedScope | null> {
  try {
    const session = await currentSession();
    if (!session || !csrfMatches(session.csrfToken, csrfToken)) return null;
    const access = await platformAccess(session);
    const operator = access?.operatorScope;
    if (!operator) return null;

    const profile = currentReviewProfile();
    if (!profile) return null;
    const scope = plannerScope(
      profile,
      operator,
      prospectivePortalNavigation(session),
      visiblePortalNavigation(session),
      csrfToken,
    );
    const roles = sessionRoles(session);
    if (scope.plannerKey !== reviewKey || !roles) return null;
    const grants = [...roles].sort();
    return {
      scoped: scope.scoped,
      enabled: scope.enabled,
      destinationFor: ({ label, providers, entryKey }): RequiredDestination => ({
        label,
        providers,
        // Only a live selection receives this proof. A refresh can change its providers.
        key: createHmac('sha256', operator)
          .update(JSON.stringify([scope.sessionKey, grants, entryKey]))
          .digest('hex'),
      }),
    };
  } catch {
    // All refusals look alike, including unavailable or invalid deployment settings.
    return null;
  }
}

export async function checkProvincePlan(
  input: unknown,
  destinationKey?: unknown,
): Promise<boolean | { destination: RequiredDestination | null }> {
  const request = reviewSchema.safeParse(input);
  const key = fingerprint.optional().safeParse(destinationKey);
  if (!request.success || !key.success) return false;
  const scope = await reviewedScope(request.data);
  if (!scope || !key.data) return scope !== null;
  for (const entry of scope.scoped) {
    // A disabled module can be repaired. A missing grant on an enabled module cannot.
    if (!entry.liveHref && entry.providers.some((id) => scope.enabled.has(id))) continue;
    const destination = scope.destinationFor(entry);
    if (destination.key === key.data) return { destination };
  }
  return { destination: null };
}

export async function openProvinceDestination(
  input: unknown,
  purpose?: unknown,
): Promise<string | RequiredDestination | null> {
  const request = destinationSchema.safeParse(input);
  const mode = purposeSchema.safeParse(purpose);
  if (!request.success || !mode.success) return null;
  const scope = await reviewedScope(request.data);
  if (!scope) return null;
  const entry = scope.scoped.find(({ entryKey }) => entryKey === request.data.entryKey);
  if (!entry?.liveHref) return null;
  return mode.data === 'retain' ? scope.destinationFor(entry) : entry.liveHref;
}
