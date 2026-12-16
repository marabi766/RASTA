'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { notificationId } from '@/server/notifications';
import { actingOrganizationId } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';
import { writeThroughGateway } from '@/server/write';

const INBOX = '/activity-center';
const MESSAGE_FIELD = 'notification';

export async function markNotificationRead(form: FormData): Promise<void> {
  const session = await currentSession();
  const id = notificationId.safeParse(form.get(MESSAGE_FIELD));
  const submissionId = form.get(SUBMISSION_FIELD);
  if (
    !session ||
    !actingOrganizationId(session) ||
    !id.success ||
    [MESSAGE_FIELD, CSRF_FIELD, SUBMISSION_FIELD].some(
      (field) => form.getAll(field).length !== 1,
    ) ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(submissionId, session)
  ) {
    redirect(INBOX + '?error=state');
  }
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/notifications/' + encodeURIComponent(id.data) + '/read',
    body: {},
    submissionId,
    schema: z.object({ id: z.literal(id.data), state: z.literal('READ') }),
    mapping: { paths: {}, fallback: 'خواندن اعلان تأیید نشد.' },
  });
  if (reply.kind !== 'CREATED') redirect(INBOX + '?error=read');
  revalidatePath(INBOX);
  revalidatePath('/calendar');
}
