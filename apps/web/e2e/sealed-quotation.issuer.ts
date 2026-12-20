import type { KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';

type FixtureMember = readonly [organizationId: string, role: string, userId: string];

export function issuerServer(
  publicKey: KeyObject,
  kid: string,
  members: ReadonlyMap<string, FixtureMember> = new Map(),
): Server {
  return createServer((req, res) => {
    // Only registered test sessions have an active membership. The real
    // gateway must verify the bearer and forward the matching subject.
    if (req.url === '/v1/users/me' && req.method === 'GET') {
      const member = members.get(req.headers.authorization ?? '');
      if (!member || req.headers['x-user-id'] !== member[2]) {
        res.writeHead(403).end();
        return;
      }
      const [organizationId, role, id] = member;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id,
          username: id,
          status: 'ACTIVE',
          activeOrganizationId: organizationId,
          memberships: [{ organizationId, status: 'ACTIVE', roles: [role] }],
        }),
      );
      return;
    }
    if (req.url !== '/certs' || req.method !== 'GET') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }],
      }),
    );
  });
}
