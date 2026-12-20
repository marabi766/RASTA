/* global process:readonly */
// Each province profile is cached for the lifetime of the Next server.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { env, exit } from 'node:process';
import { writeSync } from 'node:fs';
import next from 'next';

if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(env.API_GATEWAY_URL ?? '')) {
  throw new Error('Expected the private settlement fixture');
}
process.on('disconnect', () => exit(0));

const hostname = '127.0.0.1';
const server = createServer().listen(0, hostname);
await once(server, 'listening');
const { port } = server.address();
env.WEB_PUBLIC_ORIGIN = `http://${hostname}:${port}`;
const app = next({ dev: false, hostname, port });
await app.prepare();
server.on('request', app.getRequestHandler());
writeSync(3, env.WEB_PUBLIC_ORIGIN + '\n');
