import process from 'node:process';
import http from 'node:http';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const req = createRequire(process.cwd() + '/package.json');
const ts = req('typescript');
// Exact local dependencies of the portal session boundary, including its query validators.
const portalModules = new Set([
  'session',
  'session-organization',
  'realm-roles',
  'organization-directory-query',
  'pending-registration-query',
]);

const paths = new Map(
  [...portalModules].map((name) => [
    name,
    pathToFileURL(process.cwd() + '/src/server/' + name + '.ts'),
  ]),
);
const sources = new Map([...paths.values()].map((url) => [url.href, url]));
function source(name) {
  if (!paths.has(name)) throw Error('Unsupported portal module: ' + name);
  return paths.get(name);
}
// Restrict resolution and transpilation to this adapter's synchronous bootstrap.
const hooks = registerHooks({
  resolve(id, context, next) {
    if (sources.has(context.parentURL) && id.startsWith('.')) {
      if (!id.startsWith('./')) throw Error('Unsupported portal module: ' + id);
      return { url: source(id.slice(2)).href, shortCircuit: true };
    }
    return next(id, context);
  },
  load(url, context, next) {
    if (!sources.has(url)) return next(url, context);
    const src = fs.readFileSync(sources.get(url), 'utf8');
    const js = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return { format: 'commonjs', source: js, shortCircuit: true };
  },
});
const cache = new Map();
try {
  cache.set('session', req('./src/server/session.ts'));
  cache.set('session-organization', req('./src/server/session-organization.ts'));
  cache.set('realm-roles', req('./src/server/realm-roles.ts'));
  cache.set('organization-directory-query', req('./src/server/organization-directory-query.ts'));
  cache.set('pending-registration-query', req('./src/server/pending-registration-query.ts'));
} finally {
  hooks.deregister();
}
function portal(name) {
  source(name);
  return cache.get(name);
}
const { openSession, sessionSecondsLeft } = portal('session');
const { sessionRoles, personalCredential, credentialHeaders, actingOrganizationId } =
  portal('session-organization');
const { globalRealmRoles } = portal('realm-roles');
const env = process.env;
const base = env.API_GATEWAY_URL;
const server = http.createServer(async (r, res) => {
  function send(x) {
    res.end(JSON.stringify(x));
  }
  try {
    if (r.method !== 'GET' || !['/check', '/directory'].includes(r.url)) return send({});
    const session = openSession(r.headers.cookie || '', env.WEB_SESSION_SECRET);
    if (
      !session ||
      sessionSecondsLeft(session, Number(env.WEB_SESSION_MAX_AGE_SECONDS || 43200)) <= 0 ||
      session.accessTokenExpiresAt <= Date.now() / 1000
    )
      return send({});
    const headers = credentialHeaders(personalCredential(session));
    async function api(path) {
      const a = await globalThis.fetch(new globalThis.URL(path, base), {
        headers,
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(4500),
      });
      if (!a.ok) throw Error('http' + a.status);
      return a.json();
    }
    const me = await api('/v1/users/me');
    const org = actingOrganizationId(session);
    const member = me.memberships?.find((m) => m.organizationId === org && m.status === 'ACTIVE');
    if (me.status !== 'ACTIVE' || !me.id) return send({});
    const global = globalRealmRoles(session.accessToken);
    const roles = sessionRoles(session).filter((role) =>
      role === 'SYSTEM_ADMIN' ? global.includes(role) : member?.roles?.includes(role),
    );
    if (r.url === '/directory') {
      if (!global.includes('SYSTEM_ADMIN')) return send({});
      const items = [],
        seen = new Set();
      let cursor = '';
      do {
        const result = await api(
          '/v1/organizations?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        );
        for (const it of result.items)
          if (it.id && it.name && !seen.has(it.id)) {
            items.push({ id: it.id, name: it.name });
            seen.add(it.id);
          }
        if (!result.nextCursor || cursor === result.nextCursor) break;
        cursor = result.nextCursor;
      } while (items.length < 5000);
      return send({ items });
    }
    send({ id: me.id, org: member ? org : null, roles });
  } catch (e) {
    if (/^http[0-9]{3}$/.test(e.message)) globalThis.console.warn(e.message);
    send({});
  }
});
function listen(sock) {
  return server.listen(sock, () => fs.chmodSync(sock, 0o660));
}

if (import.meta.main) {
  const sock = '/run/rasta-audience/check.sock';
  fs.rmSync(sock, { force: true });
  listen(sock);
}
export { listen, portal };
