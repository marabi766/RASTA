import { Suspense } from 'react';

import { fetchOrganization } from '@/server/organizations';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, actingOrganizationLabel } from '@/server/session-organization';

const ACTIVE_ORGANIZATION = 'سازمان فعال';

async function OrganizationName({ session, id }: { session: WebSession; id: string }) {
  const result = await fetchOrganization(session, id);
  return result.kind === 'OK' && result.data.id === id ? result.data.name : ACTIVE_ORGANIZATION;
}

export function PortalTenantName({ session }: { session: WebSession }) {
  const id = actingOrganizationId(session);
  if (!id) return actingOrganizationLabel(session);

  return (
    <Suspense fallback={ACTIVE_ORGANIZATION}>
      <OrganizationName session={session} id={id} />
    </Suspense>
  );
}
