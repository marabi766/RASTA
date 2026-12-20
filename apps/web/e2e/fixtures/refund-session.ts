import { SESSION_COOKIE, newCsrfToken, sealSession } from '../../src/server/session';
import { BUYER, STRANGER, accessToken } from '../../src/test/return-fixtures';
import type { BrowserContext } from '../expect';

const sessions = {
  admin: {
    organizationId: BUYER,
    token: accessToken(BUYER, ['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN']),
  },
  member: { organizationId: BUYER, token: accessToken(BUYER, ['ORGANIZATION_ADMIN']) },
  outsider: {
    organizationId: STRANGER,
    token: accessToken(STRANGER, ['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN']),
  },
};

export type Actor = keyof typeof sessions;
export function isAdministrator(
  org: string | string[] | undefined,
  authorization: string | undefined,
): boolean {
  return org === BUYER && authorization === 'Bearer ' + sessions.admin.token;
}

export async function signIn(
  context: BrowserContext,
  origin: string,
  secret: string,
  actor: Actor,
): Promise<string> {
  const csrfToken = newCsrfToken();
  const { organizationId, token } = sessions[actor];
  const issuedAt = Math.floor(Date.now() / 1000);
  const value = sealSession(
    {
      subject: 'fixture-' + organizationId,
      organizationId,
      username: 'operator',
      accessToken: token,
      issuedAt,
      accessTokenExpiresAt: issuedAt + 3600,
      refreshToken: 'fixture',
      csrfToken,
    },
    secret,
  );
  await context.addCookies([
    { name: SESSION_COOKIE, value, url: origin, httpOnly: true, sameSite: 'Strict' },
  ]);

  return csrfToken;
}
