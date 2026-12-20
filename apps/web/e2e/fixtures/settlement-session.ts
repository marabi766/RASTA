import { SESSION_COOKIE, newCsrfToken, sealSession } from '../../src/server/session';
import { BUYER, STRANGER, accessToken } from '../../src/test/return-fixtures';
import type { BrowserContext } from '../expect';

function token(org: string): string {
  return accessToken(org, ['ORGANIZATION_ADMIN']);
}

export function isFixtureSession(
  org: string | string[] | undefined,
  authorization: string | undefined,
): boolean {
  return (org === BUYER || org === STRANGER) && authorization === 'Bearer ' + token(org);
}

export async function signIn(
  context: BrowserContext,
  origin: string,
  secret: string,
  organizationId: typeof BUYER | typeof STRANGER,
): Promise<void> {
  await signInMember(context, origin, secret, {
    organizationId,
    subject: 'fixture-' + organizationId,
    accessToken: token(organizationId),
  });
}

export async function signInMember(
  context: BrowserContext,
  origin: string,
  secret: string,
  member: { organizationId: string; subject: string; accessToken: string },
): Promise<void> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const value = sealSession(
    {
      ...member,
      username: 'operator',
      issuedAt,
      accessTokenExpiresAt: issuedAt + 3600,
      refreshToken: 'fixture',
      csrfToken: newCsrfToken(),
    },
    secret,
  );
  await context.addCookies([
    { name: SESSION_COOKIE, value, url: origin, httpOnly: true, sameSite: 'Strict' },
  ]);
}
