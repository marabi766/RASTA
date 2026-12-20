'use strict';
// Started from apps/web by test_audience.py with a private socket and an empty environment.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const gateway = 'https://gateway.invalid';
const secret = randomBytes(32).toString('hex');
process.env.API_GATEWAY_URL = gateway;
process.env.WEB_SESSION_SECRET = secret;
const { listen, portal } = require('./audience.cjs');
const { sealSession } = portal('session');
assert.throws(() => portal('../server/session'), /Unsupported portal module/);

const now = Math.floor(Date.now() / 1000);
const first = 'ORG-ONE';
const second = 'ORG-TWO';
const profiles = new Map();
function session(id, org, roles, { admin = false, expired = false } = {}) {
  // The token's active organization moved after login. The session pin must still win.
  const claims = {
    sub: id,
    org_id: second,
    org_ids: [first, second],
    org_roles: roles.map((role) => first + ':' + role).concat(second + ':DRIVER'),
    realm_access: { roles: admin ? ['SYSTEM_ADMIN'] : [] },
  };
  const token = 'test.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test';
  profiles.set('Bearer ' + token, { id, org, reads: 0 });
  return (
    'rasta_session=' +
    sealSession(
      {
        subject: id,
        username: id,
        organizationId: org,
        accessToken: token,
        accessTokenExpiresAt: expired ? now - 1 : now + 600,
        refreshToken: 'unused',
        csrfToken: 'unused',
        issuedAt: now - 60,
      },
      secret,
    )
  );
}
const cookies = {
  admin: session('admin', null, [], { admin: true }),
  driver: session('driver', first, ['DRIVER', 'SUPPLIER']),
  switched: session('driver', second, ['DRIVER']),
  other: session('other', second, ['DRIVER']),
  operator: session('operator', first, ['OPERATOR']),
  revoked: session('revoked', first, ['DRIVER']),
  expired: session('expired', first, ['DRIVER'], { expired: true }),
};

// Only the upstream gateway is simulated. Never forward a request to the network.
global.fetch = async (url, { headers, redirect }) => {
  const profile = profiles.get(headers.authorization);
  if (
    !profile ||
    url.origin !== gateway ||
    redirect !== 'error' ||
    (headers['x-organization-id'] ?? null) !== profile.org
  ) {
    throw Error('Unexpected gateway credential');
  }
  if (url.pathname === '/v1/users/me') {
    profile.reads++;
    const revoked = profile.id === 'revoked' && profile.reads > 1;
    return Response.json({
      id: profile.id,
      status: 'ACTIVE',
      memberships: [
        { organizationId: second, roles: ['DRIVER'], status: 'ACTIVE' },
        {
          organizationId: first,
          roles: ['DRIVER', 'OPERATOR'],
          status: revoked ? 'INACTIVE' : 'ACTIVE',
        },
      ],
    });
  }
  if (url.pathname === '/v1/organizations' && url.searchParams.get('limit') === '100') {
    // The adapter must independently deny non-admins even if the gateway returns data.
    return Response.json({ items: [{ id: first, name: 'یک', privateField: 'omit' }] });
  }
  throw Error('Unexpected gateway path');
};

listen(process.argv[2]).once('listening', () =>
  process.stdout.write(JSON.stringify(cookies) + '\n'),
);
