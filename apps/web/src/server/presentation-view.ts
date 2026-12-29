import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { pageHref } from './page-context';
import type { WebSession } from './session';
import { actingOrganizationId, sessionRoles } from './session-organization';

// A secondary assignment never replaces the original tenant or its primary presenter.
// Only explicitly listed IdP subjects qualify. No usernames, email matching or wildcards.
const extraPresenters = z.array(z.string().uuid());

function additionalPresenter(subject: string): boolean {
  const configured = process.env.RASTA_VIEW_ADDITIONAL_SUBJECTS;
  if (!configured) return false;
  try {
    const parsed = extraPresenters.safeParse(JSON.parse(configured));
    return parsed.success && parsed.data.includes(subject);
  } catch {
    return false;
  }
}

export function canPresent(session: WebSession): boolean {
  const primary = process.env.RASTA_VIEW_SUBJECT;
  const tenant = process.env.RASTA_VIEW_ORG;
  if (!primary || !tenant || actingOrganizationId(session) !== tenant) return false;
  const roles = sessionRoles(session);
  if (!roles?.includes('ORGANIZATION_ADMIN') || roles.includes('AUDITOR')) return false;
  return session.subject === primary || additionalPresenter(session.subject);
}

const id = z.string().regex(/^[a-f0-9]{14}$/);
const date = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();
const report = z.object({
  asOf: date,
  offices: z.array(
    z.object({
      id,
      name: z.string(),
      county: z.string(),
      district: z.string(),
      grade: count.nullable(),
      pending: count,
    }),
  ),
  agenda: z.array(z.object({ county: z.string(), date, count })),
  groups: z.array(
    z.object({
      id,
      product: id,
      title: z.string(),
      submitted: date,
      status: z.string(),
      amount: count,
      needs: count,
      threshold: count,
      opened: date,
      closes: date,
    }),
  ),
});

type Report = z.infer<typeof report>;
type PresentationView = Omit<Report, 'groups'> & {
  groups: (Report['groups'][number] & { href: string })[];
};

export async function presentationView(session: WebSession): Promise<PresentationView | null> {
  if (!canPresent(session)) return null;
  try {
    const data = report.parse(
      JSON.parse(await readFile('/var/lib/rasta-present/view.json', 'utf8')),
    );
    const groups = data.groups.map((g) => ({
      ...g,
      href: pageHref(session, '/procurement/insights', { group: g.id }) + '#selected-group',
    }));
    return { ...data, groups };
  } catch {
    return null;
  }
}
