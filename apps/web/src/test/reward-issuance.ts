import type { credentialFetch } from '@/server/credential-fetch';
import type { WebSession } from '@/server/session';
import { sessionOrganization } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

export const rewardsUrl = 'http://gateway.test:3000/v1/rewards/me';
export const issuanceUrl = rewardsUrl + '/issuance';
export const issuancePageUrl = issuanceUrl + '?limit=25';
export const revocationsUrl = issuanceUrl + '/revocations?limit=25';
export const revokedOutcomesUrl = issuanceUrl + '/revoked-outcomes?limit=25';
export const issuanceOutcomesUrl = issuanceUrl + '/outcomes?limit=25';
const userId = 'USR-TEST';
export const issued = {
  issuanceId: 'private-active',
  originalPoints: 12345,
  compensationPoints: 0,
  remainingPoints: 12345,
};
export const revoked = {
  issuanceId: 'private-revoked',
  originalPoints: 2001,
  compensationPoints: -2001,
  remainingPoints: 0,
};
export const issuedStatement = {
  originalPoints: '12345',
  compensationPoints: '0',
  remainingPoints: '12345',
};
export const reversedStatement = {
  originalPoints: '2001',
  compensationPoints: '-2001',
  remainingPoints: '0',
};
export const summary = {
  originalPoints: '14346',
  compensationPoints: '-2001',
  remainingPoints: '12345',
};
export const fixture = { source: 'FIXTURE', history: [issued, revoked], summary };
export const mixed = {
  source: 'FIXTURE',
  history: [
    issued,
    revoked,
    { ...issued, issuanceId: 'private-third', originalPoints: 55, remainingPoints: 55 },
    { ...revoked, issuanceId: 'private-fourth', originalPoints: 99, compensationPoints: -99 },
  ],
  summary: { originalPoints: '14500', compensationPoints: '-2100', remainingPoints: '12400' },
};
export const empty = {
  source: 'FIXTURE',
  history: [],
  summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
};

export function member(organizationId = 'ORG-A', roles = ['DRIVER']): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { sub: 'subject', rasta_uid: userId }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

export function stubReads(
  request: jest.MockedFunction<typeof credentialFetch>,
  session: WebSession,
  data: unknown,
  status: number,
  json: typeof Response.json = Response.json,
): void {
  const organizationId = sessionOrganization(session);
  request.mockImplementation(async (url) => {
    if (!organizationId) return json({}, { status: 403 });
    if (
      String(url) === issuanceUrl ||
      String(url) === issuancePageUrl ||
      String(url).startsWith(issuancePageUrl + '&cursor=')
    )
      return json(data, { status });
    if (String(url) === rewardsUrl) {
      const balance = {
        organizationId,
        userId,
        totalPoints: 57,
        lifetimeCreditMinor: '990001',
      };
      const purchase = {
        organizationId,
        userId,
        id: 'RWD_' + String(1).padStart(26, '0'),
        triggerEvent: 'ORDER_COMPLETED',
        grantedAt: '2026-04-04T10:00:00.000Z',
        points: 43,
        ruleId: 'private-rule',
        sourceReference: 'private-order',
        monetised: false,
        journalId: null,
        creditAmountMinor: '0',
        currency: 'IRR',
      };
      return json({ balance, rewards: [purchase] });
    }
    return json({}, { status: 403 });
  });
}
