// Test process only. Loaded as a data URL so no workspace path joins the module graph.
import { writeSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { Server, Socket } from 'node:net';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const loopback = '127.0.0.1';
const report = (event) =>
  writeSync(3, JSON.stringify({ ...event, maxRSS: process.resourceUsage().maxRSS }) + '\n');

registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith('file:') && !fileURLToPath(result.url).startsWith(root + sep)) {
      report({ violation: 'outside deployment' });
      throw new Error('Module outside deployment');
    }
    return result;
  },
});

// Never bind a public interface or dial a broker, identity provider or other local daemon.
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once('listening', () => report({ port: this.address().port }));
  const callback = args.at(-1);
  return listen.call(this, 0, loopback, ...(typeof callback === 'function' ? [callback] : []));
};
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'number' ? args[1] : options.host;
  const port = typeof options === 'number' ? options : options.port;
  if (host !== loopback || !process.env.SMOKE_PORTS.split(',').includes(String(port))) {
    report({ violation: 'unexpected connection' });
    throw new Error('Unexpected connection');
  }
  return connect.apply(this, args);
};

const require = createRequire(join(root, 'start.mjs'));
if (process.env.SMOKE_DATABASE) {
  const { PrismaClient } = require('./dist/generated/prisma');
  const prisma = new PrismaClient({ datasourceUrl: process.env[process.env.SMOKE_DATABASE] });
  try {
    await prisma.$connect();
    throw new Error('Unexpected database');
  } catch (error) {
    if (!['P1001', 'P1017'].includes(error.errorCode)) throw error;
    report({ prisma: error.errorCode });
  } finally {
    await prisma.$disconnect();
  }
}
process.on('exit', (code) => report({ code }));
