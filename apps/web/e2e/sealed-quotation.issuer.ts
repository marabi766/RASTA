import type { KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';

export function issuerServer(publicKey: KeyObject, kid: string): Server {
  return createServer((req, res) => {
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
