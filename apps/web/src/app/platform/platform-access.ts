import { createHmac } from 'node:crypto';
import { webServerEnv } from '@/server/env';
import { fetchCurrentUser } from '@/server/identity';
import { fetchProvinceAdministration } from '@/server/province-overview';
import { globalRealmRoles } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';

// Bind local work to both the sealed login and the verified platform account.
// Keep identifiers server-side and allow the same operator to refresh a token.
function plannerOperatorScope(session: WebSession, userId: string): string | null {
  if (!session.subject.trim() || !userId.trim()) return null;
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/province-planner/v1',
        actingScope(session),
        session.subject,
        userId,
      ]),
    )
    .digest('base64url');
}

/** The page and every export require the same live directory and identity checks. */
export async function platformAccess(session: WebSession): Promise<{
  board: Awaited<ReturnType<typeof fetchProvinceAdministration>>['board'];
  identity: Awaited<ReturnType<typeof fetchCurrentUser>>;
  operatorScope: string | null;
} | null> {
  if (!globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN')) return null;

  const [{ board, canViewConfiguration }, identity] = await Promise.all([
    fetchProvinceAdministration(session),
    fetchCurrentUser(session),
  ]);
  const operatorScope =
    canViewConfiguration && identity.kind === 'USER' && identity.user.status === 'ACTIVE'
      ? plannerOperatorScope(session, identity.user.id)
      : null;

  return { board, identity, operatorScope };
}
