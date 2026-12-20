/** @jest-environment node */

import { revalidatePath } from 'next/cache';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import { personalInbox } from '@/server/notifications';
import { pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { mintSubmissionId } from '@/server/submission';
import { tenantGate } from '@/server/tenant-gate';
import { actingAccessToken } from '@/test/session-token';

import { markNotificationRead } from './actions';
import { Center } from './Center';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 't'.repeat(48),
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));

const ids = ['ORG-TEST-A', 'ORG-TEST-B'];
const session: WebSession = {
  subject: 'test-reader',
  username: 'test-reader',
  organizationId: 'ORG-TEST-B',
  accessToken: actingAccessToken('ORG-TEST-A', [], {
    org_ids: ids,
    org_roles: ids.map((id) => id + ':ORGANIZATION_ADMIN'),
  }),
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  accessTokenExpiresAt: 2000000000,
  issuedAt: 1900000000,
};
const tenantless = { ...session, organizationId: null, accessToken: actingAccessToken(null, []) };
const message = {
  id: 'NTF_test',
  state: 'UNREAD',
  severity: 'INFO',
  title: 'نمونه',
  body: 'پیام',
  createdAt: '2024-03-20T08:00:00Z',
};
const write = jest.mocked(callGatewayWrite);
const read = jest.mocked(callGateway);
const current = jest.mocked(currentSession);

function submission(): FormData {
  const form = new FormData();
  form.set('notification', message.id);
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  return form;
}

beforeEach(() => {
  jest.clearAllMocks();
  current.mockResolvedValue(session);
});

it.each(['/calendar', '/activity-center'])(
  'allows only page reads outside a tenant at %s',
  async (pathname) => {
    expect(tenantGate({ pathname, method: 'GET', organization: null })).toBe('PASS');
    expect(tenantGate({ pathname, method: 'POST', organization: null })).toBe('HIDE');
    await expect(
      Center({ session: tenantless, calendar: pathname === '/calendar' }),
    ).rejects.toThrow('/account/no-organization');
    expect(await personalInbox(tenantless)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  },
);

it('projects only needed personal fields under the pinned organization', async () => {
  read.mockResolvedValueOnce({
    correlationId: 'test',
    data: {
      items: [{ ...message, actionPath: '/private', subjectId: 'private' }],
      hasMore: false,
      nextCursor: null,
    },
  });
  expect(await personalInbox(session)).toEqual({ items: [message], hasMore: false });
  const [request] = read.mock.calls[0]!;
  expect(request.path).toBe('/v1/notifications?limit=100');
  expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
});

it('distinguishes partial results from invalid or unavailable inboxes', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...message, id: 'NTF_' + i }));
  read.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items, hasMore: true, nextCursor: 'opaque' },
  });
  expect(await personalInbox(session)).toEqual({ items, hasMore: true });
  for (const malformed of [
    [message, message],
    [{ ...message, state: 'DISMISSED' }],
    [{ ...message, id: '../' }],
  ]) {
    read.mockResolvedValueOnce({
      correlationId: 'test',
      data: { items: malformed, hasMore: false, nextCursor: null },
    });
    expect(await personalInbox(session)).toBeNull();
  }
  read.mockRejectedValueOnce(new Error('offline'));
  expect(await personalInbox(session)).toBeNull();
});

it('rejects invalid CSRF, identifiers, duplicates and unbound submissions before writing', async () => {
  for (const [field, value] of [
    [CSRF_FIELD, 'wrong'],
    ['notification', '../x'],
    [SUBMISSION_FIELD, 'other'],
  ] as const) {
    const form = submission();
    form.set(field, value);
    await expect(markNotificationRead(form)).rejects.toThrow(
      new Error(pageHref(session, '/activity-center', { error: 'state' })),
    );
  }
  const duplicate = submission();
  duplicate.append('notification', 'other');
  await expect(markNotificationRead(duplicate)).rejects.toThrow(
    new Error(pageHref(session, '/activity-center', { error: 'state' })),
  );
  expect(write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it('refuses a stale form after an organization switch or sign-out', async () => {
  const form = submission();
  const switched = { ...session, organizationId: 'ORG-TEST-A' };
  current
    .mockResolvedValueOnce(switched)
    .mockResolvedValueOnce(tenantless)
    .mockResolvedValueOnce(null);
  await expect(markNotificationRead(form)).rejects.toThrow(
    new Error(pageHref(switched, '/activity-center', { error: 'state' })),
  );
  await expect(markNotificationRead(form)).rejects.toThrow(new Error('/activity-center'));
  await expect(markNotificationRead(form)).rejects.toThrow(new Error('/login'));
  expect(write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it('reuses the signed key and the pinned tenant on a repeated read acknowledgement', async () => {
  const form = submission();
  for (let i = 0; i < 2; i++) {
    jest.mocked(revalidatePath).mockClear();
    write.mockResolvedValueOnce({ correlationId: 'test', data: { id: message.id, state: 'READ' } });
    await markNotificationRead(form);
    expect(revalidatePath).toHaveBeenCalledTimes(2);
    expect(revalidatePath).toHaveBeenCalledWith('/activity-center');
    expect(revalidatePath).toHaveBeenCalledWith('/calendar');
  }
  expect(write).toHaveBeenCalledTimes(2);
  for (const [request] of write.mock.calls) {
    expect(request).toMatchObject({
      method: 'POST',
      path: '/v1/notifications/NTF_test/read',
      body: {},
      idempotencyKey: form.get(SUBMISSION_FIELD),
    });
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
});

it.each([
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
] as const)('handles a documented %i without disclosing object access', async (status, code) => {
  write.mockRejectedValueOnce(new GatewayRequestError(status, 'test', { code, message: 'test' }));
  await expect(markNotificationRead(submission())).rejects.toThrow(
    new Error(pageHref(session, '/activity-center', { error: 'denied' })),
  );
  expect(revalidatePath).not.toHaveBeenCalled();
});

it('never confirms a different message, unread response or lost reply', async () => {
  write
    .mockResolvedValueOnce({ correlationId: 'test', data: { id: 'other', state: 'READ' } })
    .mockResolvedValueOnce({ correlationId: 'test', data: message })
    .mockRejectedValueOnce(new GatewayRequestError(403, 'test'))
    .mockRejectedValueOnce(
      new GatewayRequestError(409, 'test', { code: 'CONFLICT', message: 'test' }, 2),
    )
    .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'test', 'TRANSPORT'));
  for (let i = 0; i < 5; i++)
    await expect(markNotificationRead(submission())).rejects.toThrow(/[?&]recheck=/);
  expect(write).toHaveBeenCalledTimes(5);
  expect(revalidatePath).not.toHaveBeenCalled();
});
