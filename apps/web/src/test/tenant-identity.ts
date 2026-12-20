import { text } from 'node:stream/consumers';

import type { ReactElement } from 'react';
import { prerenderToNodeStream } from 'react-dom/static';

import type { Organization } from '@/server/organizations';

export function organizationProfile(
  id: string,
  name: string,
): Pick<Organization, 'id' | 'name' | 'type' | 'status' | 'createdAt' | 'updatedAt'> {
  return {
    id,
    name,
    type: 'ORGANIZATION',
    status: 'ACTIVE',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** Wait for the async tenant name. Static markup alone only shows the Suspense fallback. */
export async function renderTenantPage(
  tree: ReactElement,
): Promise<{ html: string; labels: string[] }> {
  const { prelude } = await prerenderToNodeStream(tree);
  const html = await text(prelude);
  const labels = Array.from(
    html.matchAll(/<span\b[^>]*\bdata-workspace-tenant\b[^>]*>([\s\S]*?)<\/span>/g),
    (match) => match[1]!.replace(/<!--.*?-->/g, ''),
  );
  return { html, labels };
}
