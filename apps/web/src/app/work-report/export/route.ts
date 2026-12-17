import { currentSession } from '@/server/current-session';
import { pageParams } from '@/server/page-context';
import { globalRealmRoles } from '@/server/realm-roles';
import { sessionRoles } from '@/server/session-organization';
import { fetchWorkReport, workReportFilters } from '@/server/work-report';

function csvField(value: string): string {
  const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function GET(request: Request): Promise<Response> {
  const session = await currentSession();
  if (!session) return new Response(null, { status: 401 });
  if (
    !globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN') ||
    sessionRoles(session)?.includes('AUDITOR')
  )
    return new Response(null, { status: 403 });

  // An export is for the exact page displayed. Never fall back to a default
  // report on a context mismatch, ambiguous query or expired snapshot.
  const params = new URL(request.url).searchParams;
  const query = Object.fromEntries(params);
  if (Object.keys(query).length !== params.size) return new Response(null, { status: 400 });
  const bound = await pageParams(session, query);
  const filters = workReportFilters(bound);
  if (
    bound.days !== filters.days ||
    bound.end !== new Date(filters.end).toISOString() ||
    bound.actorType !== filters.actorType ||
    bound.outcome !== filters.outcome ||
    bound.cursor !== filters.cursor
  )
    return new Response(null, { status: 400 });
  const report = await fetchWorkReport(session, filters);
  if (report.kind === 'FORBIDDEN') return new Response(null, { status: 403 });
  if (report.kind === 'UNAVAILABLE') return new Response(null, { status: 503 });

  const rows = [
    ['occurred_at_utc', 'actor_type', 'action', 'resource_type', 'source_service', 'outcome'],
    ...report.data.items.map((event) => [
      event.occurredAt,
      event.actorType,
      event.action,
      event.resourceType,
      event.sourceService,
      event.outcome,
    ]),
  ];
  const csv = '\ufeff' + rows.map((row) => row.map(csvField).join(',')).join('\r\n') + '\r\n';
  return new Response(csv, {
    headers: {
      'Cache-Control': 'private, no-store',
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="rasta-work-report.csv"',
    },
  });
}
