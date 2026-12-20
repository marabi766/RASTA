'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { notificationId } from '@/server/notifications';
import { pageHref } from '@/server/page-context';
import { actingOrganizationId } from '@/server/session-organization';
import { signPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
import { requestDigest } from '@/server/unresolved-request';
import { writeThroughGateway } from '@/server/write';

const INBOX = '/activity-center';
const MESSAGE_FIELD = 'notification';
const READ_CHECK_PURPOSE = 'notification-read-recheck';
const READ_CHECK_TTL_SECONDS = 15 * 60;

export async function markNotificationRead(form: FormData): Promise<void> {
  const session = await currentSession();
  if (!session) redirect('/login');
  const organizationId = actingOrganizationId(session);
  if (!organizationId) redirect(INBOX);
  const id = notificationId.safeParse(form.get(MESSAGE_FIELD));
  const submissionId = form.get(SUBMISSION_FIELD);
  if (
    !id.success ||
    [MESSAGE_FIELD, CSRF_FIELD, SUBMISSION_FIELD].some(
      (field) => form.getAll(field).length !== 1,
    ) ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(submissionId, session)
  ) {
    redirect(pageHref(session, INBOX, { error: 'state' }));
  }
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/notifications/' + encodeURIComponent(id.data) + '/read',
    body: {},
    submissionId,
    schema: z.object({ id: z.literal(id.data), state: z.literal('READ') }),
    mapping: { paths: {}, fallback: 'خواندن اعلان تأیید نشد.' },
  });
  if (reply.kind === 'UNKNOWN_OUTCOME' || reply.kind === 'IN_PROGRESS') {
    // Signed payloads are readable. Only carry a keyed reference to the inbox item.
    const tag = requestDigest(session, READ_CHECK_PURPOSE, [organizationId, id.data]);
    const recheck = signPayload(session, READ_CHECK_PURPOSE, { tag }, READ_CHECK_TTL_SECONDS);
    redirect(pageHref(session, INBOX, { recheck }));
  }
  if (reply.kind === 'FORBIDDEN' || reply.kind === 'NOT_FOUND') {
    redirect(pageHref(session, INBOX, { error: 'denied' }));
  }
  if (reply.kind !== 'CREATED') redirect(pageHref(session, INBOX, { error: 'read' }));
  revalidatePath(INBOX);
  revalidatePath('/calendar');
}
