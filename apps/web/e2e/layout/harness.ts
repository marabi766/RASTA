import type { BrowserContext } from '../expect';
import { LAYOUT_ORIGIN, layoutSessionSecret } from './constants';
import { BUYER_TOKEN, LAYOUT_ORGANIZATION, unsignedToken } from './identity.mjs';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../../src/server/session';

/**
 * The throwaway portal and gateway behind the phone-layout suite.
 *
 * `playwright.config.ts` starts a second copy of the portal on `LAYOUT_PORT`,
 * pointed at `mock-gateway.mjs` on `LAYOUT_GATEWAY_PORT`, so a page can be
 * rendered **populated** without a live stack: the portal reads its data on the
 * server, where a browser test cannot intercept it. The session is sealed here
 * with the layout portal's own secret (random per run, passed to both through
 * the environment — never a repository value) and holds a synthetic token.
 * The token is unsigned: the portal only decodes it to choose what to
 * draw, and the gateway it talks to is the fixture server above.
 */
export { LAYOUT_ORGANIZATION };

/**
 * Every role that draws a navigation entry, so the menu is as long as the
 * longest a person sees (the demo run's was sixteen items).
 */
const ROLES = [
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'PROCUREMENT_USER',
  'CONTRACTOR',
  'UNION_ADMIN',
  'SUPPLIER',
  'WORKSHOP',
];

const tokens = {
  member: unsignedToken(ROLES),
  buyer: BUYER_TOKEN,
  platform: unsignedToken(ROLES, true),
  'platform-auditor': unsignedToken([...ROLES, 'AUDITOR'], true),
};

/** Signs `context` in to the layout portal with a long-lived session. */
export async function installLayoutSession(
  context: BrowserContext,
  role: keyof typeof tokens = 'member',
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const token = tokens[role];
  const sealed = sealSession(
    {
      subject: 'layout-subject',
      username: 'layout.admin',
      organizationId: LAYOUT_ORGANIZATION,
      accessToken: token,
      accessTokenExpiresAt: now + 6 * 60 * 60,
      refreshToken: 'layout-refresh',
      csrfToken: newCsrfToken(),
      issuedAt: now,
    },
    layoutSessionSecret(),
  );
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: sealed,
      url: LAYOUT_ORIGIN,
      httpOnly: true,
      secure: false,
      sameSite: 'Strict',
      expires: now + 6 * 60 * 60,
    },
  ]);
}
