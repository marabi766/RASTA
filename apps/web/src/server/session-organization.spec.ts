/**
 * @jest-environment node
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

import type { WebSession } from './session';
import {
  NoActingOrganization,
  UnresolvedSessionOrganization,
  actingOrganizationId,
  actingOrganizationLabel,
  actingScope,
  credentialHeaders,
  organizationLost,
  personalCredential,
  pinnedOrganizationFor,
  platformCredential,
  sessionAuthority,
  sessionOrganization,
  sessionRoles,
  sessionWriteRoles,
  tenantCredential,
  workReportScope,
} from './session-organization';
import { actingAccessToken } from '@/test/session-token';

/**
 * One organization per session (task 118, audit F2): the one it was pinned to
 * at sign-in, acted for only while its token grants it a role, sent with every
 * gateway call, and never moved to the token's active organization.
 */

const jwt = (claims: unknown): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

function session(org: string | null, overrides: Partial<WebSession> = {}): WebSession {
  return {
    subject: 'USR_1',
    username: 'u',
    organizationId: org,
    accessToken: actingAccessToken(org),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'r',
    csrfToken: 'c',
    issuedAt: 1_900_000_000,
    ...overrides,
  };
}

/** A token whose active organization is B, still granting A `rolesInA` (none: not a member). */
const activeInB = (rolesInA: string[] | null, rolesInB: string[] = ['OPERATOR']) =>
  jwt({
    org_id: 'ORG_B',
    org_ids: rolesInA === null ? ['ORG_B'] : ['ORG_A', 'ORG_B'],
    org_roles: [
      ...(rolesInA ?? []).map((role) => `ORG_A:${role}`),
      ...rolesInB.map((role) => `ORG_B:${role}`),
    ],
  });

describe('what a sign-in pins', () => {
  it('the access token’s active organization, as it names it', () => {
    expect(pinnedOrganizationFor(actingAccessToken('ORG_A'))).toBe('ORG_A');
    // Even one it grants nothing in: such a session is recovered, never acted for.
    expect(pinnedOrganizationFor(jwt({ org_id: 'ORG_A', org_ids: [], org_roles: [] }))).toBe(
      'ORG_A',
    );
  });

  it.each([
    ['a platform-wide token with no org_id', jwt({ realm_access: { roles: ['SYSTEM_ADMIN'] } })],
    ['an unreadable token', 'opaque'],
    ['an id the guard would refuse', jwt({ org_id: 'ORG_A:X' })],
    ['a non-string org_id', jwt({ org_id: 7 })],
  ])('none for %s', (_name, token) => {
    expect(pinnedOrganizationFor(token)).toBeNull();
  });
});

describe('the one answer every consumer reads', () => {
  it('is the pinned organization while the token grants it a role', () => {
    expect(sessionOrganization(session('ORG_A'))).toBe('ORG_A');
    expect(actingOrganizationId(session('ORG_A'))).toBe('ORG_A');
    expect(actingOrganizationLabel(session('ORG_A'))).toBe('ORG_A');
    expect(actingScope(session('ORG_A'))).toBe('organization:ORG_A');
  });

  it('stays the pinned organization after the account was switched to B elsewhere (audit F2)', () => {
    const switched = session('ORG_A', { accessToken: activeInB(['FLEET_MANAGER']) });
    expect(sessionOrganization(switched)).toBe('ORG_A');
    expect(actingOrganizationLabel(switched)).toBe('ORG_A');
    expect(organizationLost(switched)).toBe(false);
  });

  it('is none for a session pinned to none, labelled as such', () => {
    expect(actingOrganizationId(session(null))).toBeNull();
    expect(actingOrganizationLabel(session(null))).toBe('بدون سازمان فعال');
    // Its token may be active in B since: still none, never B.
    expect(sessionOrganization(session(null, { accessToken: actingAccessToken('ORG_B') }))).toBe(
      null,
    );
  });

  it.each([
    ['the pin is malformed', session('ORG_A:X')],
    ['the membership in A was removed', session('ORG_A', { accessToken: activeInB(null) })],
    ['every role in A was removed', session('ORG_A', { accessToken: activeInB([]) })],
    ['the token names none', session('ORG_A', { accessToken: actingAccessToken(null) })],
    ['the token does not resolve', session('ORG_A', { accessToken: 'opaque' })],
    [
      'A is held only with a role the portal does not know',
      session('ORG_A', { accessToken: activeInB(['NOT_A_ROLE']) }),
    ],
  ])('cannot act when %s: refused, never moved to B', (_name, value) => {
    expect(sessionOrganization(value)).toBeUndefined();
    expect(() => actingOrganizationId(value)).toThrow(UnresolvedSessionOrganization);
    expect(() => actingOrganizationLabel(value)).toThrow(UnresolvedSessionOrganization);
    expect(() => actingScope(value)).toThrow(UnresolvedSessionOrganization);
    expect(sessionAuthority(value)).toBeNull();
    expect(() => tenantCredential(value)).toThrow(UnresolvedSessionOrganization);
    expect(() => personalCredential(value)).toThrow(UnresolvedSessionOrganization);
    expect(() => platformCredential(value)).toThrow(UnresolvedSessionOrganization);
    expect(workReportScope(value)).toBeNull();
  });

  it('says the organization was lost only for a pinned one the token no longer grants', () => {
    expect(organizationLost(session('ORG_A', { accessToken: activeInB(null) }))).toBe(true);
    expect(organizationLost(session('ORG_A'))).toBe(false);
    expect(organizationLost(session(null))).toBe(false);
  });

  it('a session pinned to none whose token’s own organization grants nothing cannot act either', () => {
    const value = session(null, { accessToken: jwt({ org_id: 'ORG_B', org_ids: ['ORG_B'] }) });
    expect(sessionOrganization(value)).toBeUndefined();
    expect(organizationLost(value)).toBe(false);
  });
});

describe('what is drawn follows the pinned organization, not the token’s active one (addendum C)', () => {
  it('the roles are A’s, from the token’s tenant-bound claim for A', () => {
    const switched = session('ORG_A', {
      accessToken: activeInB(['FLEET_MANAGER'], ['ORGANIZATION_ADMIN']),
    });
    expect(sessionAuthority(switched)).toEqual({
      organizationId: 'ORG_A',
      roles: ['FLEET_MANAGER'],
    });
    expect(sessionRoles(switched)).toEqual(['FLEET_MANAGER']);
    expect(sessionWriteRoles(switched)).toEqual(['FLEET_MANAGER']);
  });

  it('a session pinned to none: global roles only, and no write form', () => {
    const none = session(null, {
      accessToken: jwt({ realm_access: { roles: ['SYSTEM_ADMIN'] } }),
    });
    expect(sessionRoles(none)).toEqual(['SYSTEM_ADMIN']);
    expect(sessionWriteRoles(none)).toBeNull();
  });
});

describe('what a gateway call is sent with', () => {
  it('a tenant call names the pinned organization beside the bearer', () => {
    const switched = session('ORG_A', { accessToken: activeInB(['OPERATOR']) });
    expect(credentialHeaders(tenantCredential(switched))).toEqual({
      authorization: `Bearer ${activeInB(['OPERATOR'])}`,
      'x-organization-id': 'ORG_A',
    });
  });

  it('a session pinned to none sends no tenant call at all — never a header-less one', () => {
    expect(() => tenantCredential(session(null))).toThrow(NoActingOrganization);
  });

  it('derives union report access only from the pinned organization after a switch', () => {
    const accessToken = activeInB(['OPERATOR'], ['UNION_ADMIN']);
    expect(workReportScope(session(null, { accessToken }))).toBeNull();
    expect(workReportScope(session('ORG_A', { accessToken }))).toBeNull();
    expect(workReportScope(session('ORG_B', { accessToken }))).toBe('tenant');
  });

  it('the person’s own record: the pinned organization when there is one, no header otherwise', () => {
    expect(credentialHeaders(personalCredential(session('ORG_A')))).toEqual({
      authorization: `Bearer ${actingAccessToken('ORG_A')}`,
      'x-organization-id': 'ORG_A',
    });
    expect(credentialHeaders(personalCredential(session(null)))).toEqual({
      authorization: `Bearer ${actingAccessToken(null)}`,
    });
  });

  it('refuses a credential this module did not mint', () => {
    expect(() => credentialHeaders({ accessToken: 't', organizationId: 'ORG_A' })).toThrow(
      /credential from session-organization/,
    );
    const minted = tenantCredential(session('ORG_A'));
    expect(() => credentialHeaders({ ...minted })).toThrow(/credential from session-organization/);
    expect(Object.isFrozen(minted)).toBe(true);
  });
});

/**
 * The class, closed mechanically: outside the session boundary no source file
 * reads a session's stored `organizationId` — every page label, filter,
 * profile read, form binding and remembered-submission tag goes through
 * `actingOrganizationId` (PR 405 review 1 listed 31 page reads, `viewOf` and
 * `submissionBinding`).
 */
describe('nothing outside the boundary reads the stored copy', () => {
  const SRC = join(__dirname, '..');
  /** Where the copy is written and checked — and nowhere else. */
  const BOUNDARY = new Set([
    'server/session-organization.ts',
    'server/session-refresh.ts',
    'server/session.ts',
    'app/auth/callback/route.ts',
  ]);
  /** A session's field read by name: `session.organizationId`, `gated.session?.organizationId`, `{ organizationId } = session`. */
  const READS = [
    /\b\w*[sS]ession\??\.organizationId\b/,
    /\{[^}]*\borganizationId\b[^}]*\}\s*=\s*\w*[sS]ession\b/,
  ];

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === 'test' ? [] : sources(path);
      return /\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it('finds no read in any page, component, action or server module', () => {
    const offenders = sources(SRC)
      .map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }))
      .filter(({ file }) => !BOUNDARY.has(file))
      .filter(({ text }) => READS.some((pattern) => pattern.test(text)))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('the guard itself sees a read when there is one', () => {
    expect(READS.some((pattern) => pattern.test('label(session.organizationId)'))).toBe(true);
    expect(READS.some((pattern) => pattern.test('gated.session?.organizationId'))).toBe(true);
    expect(READS.some((pattern) => pattern.test('const { organizationId } = session'))).toBe(true);
    expect(READS.some((pattern) => pattern.test('contract.organizationId'))).toBe(false);
  });

  function usesSessionCredential(body: string, beforeCall: string): boolean {
    if (/\baccessToken\b/.test(body) || body.match(/\bcredential\b/g)?.length !== 1) return false;
    if (
      /\bcredential: (tenantCredential|personalCredential|platformCredential)\(session\),/.test(
        body,
      )
    )
      return true;
    // A caller can retain the minted credential to check the response tenant.
    // Reject a binding from a previous function or a shadowed session/credential.
    // The binding can be inside the reader's try block. Respect that block's
    // closing brace at any indentation, just like a function's closing brace.
    const mint = /^[ \t]+const credential = tenantCredential\(session\);[ \t]*$/gm;
    const binding = [...beforeCall.matchAll(mint)].at(-1);
    if (!binding || !/^\s*credential,\s*$/m.test(body)) return false;
    const between = beforeCall.slice(binding.index + binding[0].length);
    return !/\b(?:session|credential)\b|^[ \t]*\}/m.test(between);
  }

  /**
   * Every gateway call names the session's organization (task 118): the
   * credential is the only way to send a bearer, and every call site mints it
   * from the session. The gateway also checks the resolved target of personal and platform reads.
   */
  function gatewayCalls(): { file: string; body: string; verified: boolean }[] {
    const CALL = /callGateway(?:<[^>]*>)?\(\{([\s\S]*?)\}\)/g;
    return sources(SRC)
      .filter((path) => !path.endsWith('server/gateway.ts'))
      .flatMap((path) =>
        [...readFileSync(path, 'utf8').matchAll(CALL)].map((match) => ({
          file: relative(SRC, path),
          body: match[1]!,
          verified: usesSessionCredential(match[1]!, match.input.slice(0, match.index)),
        })),
      );
  }

  it('every callGateway call passes a credential minted from the session', () => {
    const calls = gatewayCalls();
    expect(calls.length).toBeGreaterThanOrEqual(24);
    const offenders = calls.filter(({ verified }) => !verified);
    expect(offenders).toEqual([]);
  });

  it('limits personal credentials to the profile', () => {
    const personal = gatewayCalls().filter(({ body }) => body.includes('personalCredential('));
    expect(personal.map(({ file, body }) => [file, body.trim().replace(/\s+/g, ' ')])).toEqual([
      [
        'server/identity.ts',
        "baseUrl: env.API_GATEWAY_URL, path: '/v1/users/me', credential: personalCredential(session),",
      ],
    ]);
  });

  it('limits platform credentials to the organization directory, administration and report reads', () => {
    const platform = gatewayCalls().filter(({ body }) => body.includes('platformCredential('));
    expect(platform.map(({ file, body }) => [file, body.trim().replace(/\s+/g, ' ')])).toEqual([
      [
        'server/organizations.ts',
        "baseUrl: webServerEnv().API_GATEWAY_URL, path: '/v1/organizations?limit=100', credential: platformCredential(session),",
      ],
      [
        'server/platform-organizations.ts',
        'baseUrl: webServerEnv().API_GATEWAY_URL, path, credential: platformCredential(session),',
      ],
      [
        'server/work-report.ts',
        "baseUrl: webServerEnv().API_GATEWAY_URL, path: '/v1/audit-events?' + params, credential: platformCredential(session),",
      ],
    ]);
  });

  it('no source but the boundary names the header, mints a credential or reads authority from a bare token', () => {
    // Code, not prose: comments may say what the header is for.
    const code = (text: string) =>
      text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
        .join('\n');
    const offenders = sources(SRC)
      .map((path) => ({ file: relative(SRC, path), text: code(readFileSync(path, 'utf8')) }))
      .filter(({ file }) => file !== 'server/session-organization.ts')
      .filter(
        ({ file, text }) =>
          /x-organization-id/i.test(text) ||
          (file !== 'server/realm-roles.ts' &&
            /\btoken(Authority|ActiveOrganization)\(/.test(text)),
      )
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('the guards see a header-less call and a hand-built header when there is one', () => {
    const CALL = /callGateway(?:<[^>]*>)?\(\{([\s\S]*?)\}\)/g;
    const body = [
      ...'callGateway<unknown>({ baseUrl, path, accessToken: session.accessToken, })'.matchAll(
        CALL,
      ),
    ][0]![1]!;
    expect(usesSessionCredential(body, '')).toBe(false);
    const binding = '\n  const credential = tenantCredential(session);';
    expect(usesSessionCredential('credential,', binding)).toBe(true);
    const nested = '\n  try {\n    const credential = tenantCredential(session);';
    expect(usesSessionCredential('credential,', nested + '\n    const response = await ')).toBe(
      true,
    );
    expect(usesSessionCredential('credential,', nested + '\n  } catch {\n    ')).toBe(false);
    expect(usesSessionCredential('credential,', nested.replace('session', 'other'))).toBe(false);
    expect(usesSessionCredential('credential,', binding.replace('session', 'other'))).toBe(false);
    expect(usesSessionCredential('credential,', binding + '\n}\nfunction other() {')).toBe(false);
    expect(usesSessionCredential('credential,', binding + '\n{ const credential = other;')).toBe(
      false,
    );
    expect(usesSessionCredential('credential,', binding + '\n{ const session = other;')).toBe(
      false,
    );
    expect(/x-organization-id/i.test("headers: { 'X-Organization-Id': org }")).toBe(true);
  });

  it('the shared tenant label only shows the pinned organization', () => {
    const label = readFileSync(join(SRC, 'app/PortalTenantName.tsx'), 'utf8');
    expect(label).toContain('const id = actingOrganizationId(session)');
    expect(label).toContain('<OrganizationName session={session} id={id} />');
    expect(label).toContain('fetchOrganization(session, id)');
    expect(label).toContain('result.data.id === id');
  });

  type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

  function unwrap(value: ts.Expression): ts.Expression {
    return ts.isParenthesizedExpression(value) ? unwrap(value.expression) : value;
  }

  function prop(tag: Tag, name: string): ts.Expression | undefined {
    const attributes = tag.attributes.properties;
    if (attributes.some(ts.isJsxSpreadAttribute)) return undefined;
    const matches = attributes.filter((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
    const attribute = matches[0];
    if (matches.length !== 1 || !attribute || !ts.isJsxAttribute(attribute)) return undefined;
    const init = attribute.initializer;
    const value = init && ts.isJsxExpression(init) ? init.expression : init;
    return value && unwrap(value);
  }

  // Only an earlier const in this block can attest to a binding. Never
  // borrow a binding from another function or across a shadowing boundary.
  function localConst(tag: Tag, name: string): ts.Expression | undefined {
    const block = ts.findAncestor(tag, (node) => ts.isBlock(node) || ts.isFunctionLike(node));
    if (!block || !ts.isBlock(block)) return undefined;
    for (const statement of block.statements) {
      if (statement.end > tag.pos) break;
      if (!ts.isVariableStatement(statement)) continue;
      const list = statement.declarationList;
      if (!(list.flags & ts.NodeFlags.Const)) continue;
      const binding = list.declarations.find((d) => d.name.getText() === name);
      if (binding?.initializer) return unwrap(binding.initializer);
    }
    return undefined;
  }

  function pinnedName(value: ts.Expression): boolean {
    if (ts.isJsxSelfClosingElement(value)) {
      return (
        value.tagName.getText() === 'PortalTenantName' &&
        prop(value, 'session')?.getText() === 'session'
      );
    }
    return /^actingOrganization(Label|Id)\(session\)$/.test(value.getText());
  }

  function tenantLabel(tag: Tag, label: ts.Expression, path: string): boolean {
    if (pinnedName(label)) return true;
    if (path === 'app/wallet/page.tsx') {
      const value = ts.isIdentifier(label) ? localConst(tag, label.text) : label;
      if (!value || !ts.isConditionalExpression(value)) return false;
      // A conditional must never let a different tenant supply the other arm.
      const branches = [unwrap(value.whenTrue), unwrap(value.whenFalse)];
      return (
        branches.some(pinnedName) &&
        branches.every(
          (branch) =>
            pinnedName(branch) ||
            branch.kind === ts.SyntaxKind.NullKeyword ||
            branch.getText() === 'undefined' ||
            (ts.isStringLiteral(branch) &&
              ['سازمان فعال', 'بدون سازمان فعال'].includes(branch.text)),
        )
      );
    }
    // Three pages already have the organization's name from a session-bound read.
    const text = label.getText().replace(/\s+/g, ' ');
    const pinned = (name: string): boolean =>
      localConst(tag, name)?.getText() === 'actingOrganizationId(session)';
    switch (path) {
      case 'app/page.tsx':
        return (
          pinned('actingOrganization') &&
          text ===
            "organizationName ?? (actingOrganization ? 'سازمان فعال' : actingOrganizationLabel(session))"
        );
      case 'app/organizations/page.tsx':
        return (
          pinned('organizationId') &&
          text ===
            "organization?.kind === 'OK' && organization.data.id === organizationId ? organization.data.name : organizationId ? 'سازمان فعال' : 'بدون سازمان فعال'"
        );
      case 'app/search/page.tsx':
        return (
          text === 'organizationName' &&
          localConst(tag, text)?.getText().replace(/\s+/g, ' ') ===
            "actingOrganizationId(session) ? entries.find(({ group }) => group === 'organization')?.title ?? 'سازمان فعال' : actingOrganizationLabel(session)"
        );
      default:
        return false;
    }
  }

  const platformPages = new Set([
    'app/platform/organizations/page.tsx',
    'app/platform/organizations/[id]/members/page.tsx',
    'app/platform/organizations/pending/page.tsx',
  ]);

  function shells(text: string, path: string): { scoped: boolean; labelled: boolean }[] {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const results: { scoped: boolean; labelled: boolean }[] = [];
    function visit(node: ts.Node): void {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        node.tagName.getText() === 'AppShell'
      ) {
        const key = prop(node, 'key');
        const scope = key && ts.isIdentifier(key) ? localConst(node, key.text) : key;
        const bar = prop(node, 'topBar');
        const label =
          bar && ts.isJsxSelfClosingElement(bar) && bar.tagName.getText() === 'TopBar'
            ? prop(bar, 'organizationName')
            : undefined;
        results.push({
          scoped: scope?.getText() === 'actingScope(session)',
          labelled:
            !!label &&
            (platformPages.has(path)
              ? ts.isStringLiteral(label) && label.text === 'مدیریت سامانه'
              : tenantLabel(node, label, path)),
        });
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return results;
  }

  const tenant = '<PortalTenantName session={session} />';
  const walletPath = 'app/wallet/page.tsx';
  const settingsPath = 'app/procurement/aggregation-settings/page.tsx';
  const shell = (key: string, label: string = tenant): string =>
    `<AppShell ${key} topBar={<TopBar organizationName={${label}} />} />`;

  it('accepts a pinned conditional wallet label and a settings key minted in the same block', () => {
    const wallet = shell(
      'key={actingScope(session)}',
      `visible ? (${tenant}) : 'بدون سازمان فعال'`,
    );
    const settings = `function Page() {
      const scope = actingScope(session);
      return ${shell('key={scope}')};
    }`;
    expect(shells(wallet, walletPath)).toEqual([{ scoped: true, labelled: true }]);
    expect(shells(settings, settingsPath)).toEqual([{ scoped: true, labelled: true }]);
  });

  it.each([
    ['', 'const scope = actingScope(session);'],
    ['key={actingScope(other)}', ''],
    ['key={scope}', 'const scope = actingScope(other);'],
    ['key={scope}', 'let scope = actingScope(session);'],
    ['key={scope}', 'function other() { const scope = actingScope(session); }'],
  ])('rejects an unverified key %s after %s', (key, before) => {
    const page = `function Page() { ${before} return ${shell(key)}; }`;
    expect(shells(page, settingsPath)).toEqual([{ scoped: false, labelled: true }]);
  });

  it('rejects a spread that can replace both the key and the top bar', () => {
    const spread = `<AppShell key={actingScope(session)} topBar={<TopBar organizationName={${tenant}} />} {...props} />`;
    expect(shells(spread, settingsPath)).toEqual([{ scoped: false, labelled: false }]);
  });

  it('checks both branches when the wallet label is bound locally', () => {
    const page = (fallback: string): string => `function Page() {
      const label = hidden ? ${fallback} : ${tenant};
      return ${shell('key={actingScope(session)}', 'label')};
    }`;
    expect(shells(page('null'), walletPath)).toEqual([{ scoped: true, labelled: true }]);
    expect(shells(page('other.name'), walletPath)).toEqual([{ scoped: true, labelled: false }]);
  });

  it('does not trust an outer scope shadowed by a callback parameter', () => {
    const page = `function Page() {
      const scope = actingScope(session);
      return (scope) => ${shell('key={scope}')};
    }`;
    expect(shells(page, settingsPath)).toEqual([{ scoped: false, labelled: true }]);
  });

  it.each([
    'other.name',
    'actingOrganizationLabel(other)',
    '<PortalTenantName session={other} />',
    `visible ? ${tenant} : other.name`,
    `visible ? <PortalTenantName session={other} /> : ${tenant}`,
    `visible ? ${tenant} : 'ORG_B'`,
  ])('rejects a foreign label %s even with another pinned shell and helper call', (label) => {
    const key = 'key={actingScope(session)}';
    const page = `actingOrganizationId(session); <>${shell(key)}${shell(key, label)}</>`;
    expect(shells(page, walletPath)).toEqual([
      { scoped: true, labelled: true },
      { scoped: true, labelled: false },
    ]);
  });

  it('scopes every shell and labels tenant pages through the session helpers', () => {
    const pages = sources(join(SRC, 'app')).filter((path) => path.endsWith('page.tsx'));
    const shellPages = pages.filter((path) => readFileSync(path, 'utf8').includes('<AppShell'));
    expect(shellPages.length).toBeGreaterThanOrEqual(39);
    for (const file of shellPages) {
      const path = relative(SRC, file);
      const text = readFileSync(file, 'utf8');
      if (platformPages.has(path))
        expect(text).toContain('if (!canReadPlatformOrganizations(session)) notFound()');
      const checks = shells(text, path);
      expect(checks.length).toBeGreaterThan(0);
      for (const check of checks) {
        expect({ path, ...check }).toEqual({ path, scoped: true, labelled: true });
      }
    }
  });
});
