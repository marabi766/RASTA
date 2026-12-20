'use strict';
const http = require('node:http'),
  fs = require('node:fs');
const { createRequire } = require('node:module');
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
const cache = new Map();
function portal(name) {
  if (!portalModules.has(name)) throw Error('Unsupported portal module: ' + name);
  if (cache.has(name)) return cache.get(name);
  const src = fs.readFileSync('src/server/' + name + '.ts', 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = {};
  cache.set(name, mod);
  new Function('exports', 'require', js)(mod, (id) =>
    id.startsWith('./') ? portal(id.slice(2)) : req(id),
  );
  return mod;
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
      const a = await fetch(new URL(path, base), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(4500),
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
    if (/^http[0-9]{3}$/.test(e.message)) console.warn(e.message);
    send({});
  }
});
function listen(sock) {
  return server.listen(sock, () => fs.chmodSync(sock, 0o660));
}

if (require.main === module) {
  const sock = '/run/rasta-audience/check.sock';
  fs.rmSync(sock, { force: true });
  listen(sock);
}
module.exports = { listen, portal };
