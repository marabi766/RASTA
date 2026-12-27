/**
 * @jest-environment node
 *
 * Server code, tested in the environment it runs in. The portal's default is
 * jsdom, which is right for components and wrong here: this file is about
 * `fetch`, `Response` and `node:crypto`, and a browser-shaped environment
 * would be testing a different runtime than the one that serves the request.
 */
import { CredentialEnvironmentRefusedError, refuseAlteredEnvironment } from '@rasta/config';

import {
  GatewayOriginError,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
  callGateway,
  callGatewayWrite,
  type GatewayCall,
  gatewayUrl,
  GatewayNeverSentError,
  neverSent,
  parseRetryAfter,
} from './gateway';
import {
  personalCredential,
  platformCredential,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { actingAccessToken } from '@/test/session-token';
import { rfqProfile } from '@/test/procurement/profiles';
import { taggedReceipt } from '@/test/procurement/quotation-receipt';
import type { RfqDetail } from './rfqs';
import type { QuotationReceipt } from './rfq-quotation';

/**
 * The single seam of the FU-249 environment check: credential-fetch.ts imports
 * it from here. The real check, unless a test stubs it on purpose.
 */
jest.mock('@rasta/config', () => {
  const actual = jest.requireActual<typeof import('@rasta/config')>('@rasta/config');
  return { ...actual, refuseAlteredEnvironment: jest.fn(actual.refuseAlteredEnvironment) };
});
const environmentCheck = jest.mocked(refuseAlteredEnvironment);
const REAL_ENVIRONMENT_CHECK =
  jest.requireActual<typeof import('@rasta/config')>('@rasta/config').refuseAlteredEnvironment;

const ORG = 'ORG-DEH-0001';
const TOKEN = actingAccessToken(ORG);
const CREDENTIAL = tenantCredential({ accessToken: TOKEN, organizationId: ORG });

/**
 * ADR-058 § 3 said the browser talks only to the API Gateway, and added that
 * the rule would be closed by a test rather than a sentence in a README.
 *
 * This is that test. It matters because every platform control — JWT
 * verification, tenant resolution, rate limiting, correlation, the circuit
 * breaker — lives in the gateway, and a call that went straight to a service
 * port would run with none of them and would look completely normal while
 * doing it.
 */

const GATEWAY = 'http://gateway.test:3000';
const MOUNT = GATEWAY + '/portal';
const VERSION_MOUNT = GATEWAY + '/v1';
const TOP_UP_REFERENCE = '/v1/wallets/WLT_00000000000000000000000001/top-up/reference';
const TOP_UP_READ = { topUpSubmissionId: 'sub_' + 'Ab_9-'.repeat(7) + 'X2z' };
const versionMountCases = [VERSION_MOUNT, VERSION_MOUNT + '/'].flatMap((baseUrl) =>
  ['/v1/', 'v1/'].map((prefix) => ({ baseUrl, prefix })),
);

describe('the portal may call the gateway and nothing else', () => {
  it('builds a URL for a gateway path', () => {
    expect(gatewayUrl(GATEWAY, '/v1/users/me')).toBe('http://gateway.test:3000/v1/users/me');
  });

  it('refuses a service port, which is the mistake it exists for', () => {
    // `localhost:3106` is marketplace-service. A page that fetched it directly
    // would work in development and bypass every control in production.
    expect(() => gatewayUrl(GATEWAY, 'http://localhost:3106/v1/orders')).toThrow(
      GatewayOriginError,
    );
  });

  it('refuses another host entirely', () => {
    expect(() => gatewayUrl(GATEWAY, 'https://evil.test/v1/users/me')).toThrow(GatewayOriginError);
    expect(() => gatewayUrl(GATEWAY, '//evil.test/v1/users/me')).toThrow(GatewayOriginError);
  });

  it('refuses the same host on another port', () => {
    // The origin includes the port, and a different port is a different
    // service — which is the whole point.
    expect(() => gatewayUrl(GATEWAY, 'http://gateway.test:3106/v1/orders')).toThrow(
      GatewayOriginError,
    );
  });

  it('keeps a base path when the gateway is mounted under one', () => {
    expect(gatewayUrl(MOUNT + '/', '/portal')).toBe(MOUNT);
    expect(gatewayUrl(MOUNT, '/portal/v1/assets')).toBe(MOUNT + '/v1/assets');
    expect(gatewayUrl('https://api.test/rasta/', 'v1/assets')).toBe(
      'https://api.test/rasta/v1/assets',
    );
    expect(() => gatewayUrl('https://api.test/rasta/', '/elsewhere/v1/assets')).toThrow(
      GatewayOriginError,
    );
  });

  it.each([MOUNT, MOUNT + '/'])('applies the mount exactly once under %s', (baseUrl) => {
    const path = '/v1/assets/A%2FB?next=/v1/assets&name=a%2Bb';
    for (const input of [path, path.slice(1), '/portal' + path]) {
      expect(gatewayUrl(baseUrl, input)).toBe(MOUNT + path);
    }
  });

  it.each(versionMountCases)(
    'keeps the API version under $baseUrl for $prefix',
    ({ baseUrl, prefix }) => {
      const resource = 'assets/A%2FB/?next=/v1/assets&name=a%2Bb';
      const expected = VERSION_MOUNT + '/v1/' + resource;
      expect(gatewayUrl(baseUrl, prefix + resource)).toBe(expected);
      expect(gatewayUrl(baseUrl, prefix + 'v1/' + resource)).toBe(expected);
      expect(() => gatewayUrl(baseUrl, prefix + '%2e%2e/users/me')).toThrow(GatewayOriginError);
      expect(() => gatewayUrl(baseUrl, prefix + 'v1/../audit-events')).toThrow(GatewayOriginError);
    },
  );

  it.each([
    '/portal-other/v1/ledger',
    '/portal2/v1/users/me',
    '../portal%2Fv1/ledger',
    '/v10/users/me',
    '/v1/%2e%2e/other',
    '/v1/../../portal-other/v1/users/me',
    '//other.test/v1/users/me',
    GATEWAY + '/v1/users/me',
  ])('refuses an out-of-scope target before sending credentials to %s', async (path) => {
    const baseUrl = MOUNT + '/';
    const fetchImpl = jest.fn(async () => new Response('{}'));
    await expect(
      callGateway({ baseUrl, path, credential: CREDENTIAL, fetchImpl }),
    ).rejects.toBeInstanceOf(GatewayOriginError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(() => gatewayUrl(baseUrl, path)).toThrow(GatewayOriginError);
  });
});

describe('provincial economic access', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(versionMountCases)(
    'blocks disabled operations under $baseUrl for $prefix before sending a request',
    async ({ baseUrl, prefix }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['inventory'] }),
      });
      await jest.isolateModulesAsync(async () => {
        const { callGateway, callGatewayWrite } = await import('./gateway');
        const { tenantCredential } = await import('./session-organization');
        const credential = tenantCredential({ accessToken: TOKEN, organizationId: ORG });
        const fetchImpl = jest.fn(async () => new Response(null, { status: 409 }));
        await expect(
          callGateway({ baseUrl, path: TOP_UP_REFERENCE, credential, fetchImpl }, TOP_UP_READ),
        ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
        for (const resource of ['orders', 'demand-requests/', 'rfqs/R1/quotations', 'ledger']) {
          await expect(
            callGatewayWrite({
              baseUrl,
              path: prefix + resource,
              credential,
              method: 'POST',
              idempotencyKey: 'test-disabled-request',
              fetchImpl,
            }),
          ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
        }
        expect(fetchImpl).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    { modules: ['procurement'], economic: false, returns: false },
    { modules: ['parts'], economic: true, returns: true },
    { modules: ['procurement', 'rfq'], economic: true, returns: false },
    { modules: ['rewards'], economic: true, returns: false },
  ])(
    'checks the resolved target before fetch for $modules',
    async ({ modules, economic, returns }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules }),
      });
      // Both the deployment cache and the credential issuer belong to this isolated bundle.
      await jest.isolateModulesAsync(async () => {
        const { callGateway, callGatewayWrite, GatewayOriginError } = await import('./gateway');
        const { tenantCredential } = await import('./session-organization');
        const credential = tenantCredential({ accessToken: TOKEN, organizationId: ORG });
        const siblingFetch = jest.fn(async () => new Response('{}'));
        await expect(
          callGateway({
            baseUrl: MOUNT + '/',
            path: '/portal-other/v1/ledger',
            credential,
            fetchImpl: siblingFetch,
          }),
        ).rejects.toBeInstanceOf(GatewayOriginError);
        expect(siblingFetch).not.toHaveBeenCalled();

        for (const [method, path, allowed, baseUrl = GATEWAY, body] of [
          ['GET', '/v1/wallets/me?currency=IRR', economic],
          ['GET', '/v1/wallets/provider', economic],
          ['POST', '/v1/wallets/W1/top-up', economic],
          ['GET', '/v1/transactions?limit=1', economic],
          ['POST', '/v1/transactions/T1/dispute', economic],
          ['GET', '/v1/payment-intents?limit=1', economic],
          ['GET', '/v1/payment-intents/P1/reconciliation', economic],
          ['POST', '/v1/payment-intents/P1/refund', economic, GATEWAY, { reason: 'test refund' }],
          ['GET', '/v1/commissions', economic],
          ['GET', '/v1/commissions/rules', economic],
          ['GET', '/v1/ledger/accounts', economic],
          ['GET', '/v1/ledger/accounts', economic, MOUNT],
          [
            'POST',
            '/v1/payment-intents/P1/refund',
            economic,
            MOUNT + '/',
            { reason: 'test refund' },
          ],
          ['GET', '/portal/v1/ledger', economic, MOUNT + '/'],
          ['GET', 'v1/%4CEDGER/journals/J1', economic, GATEWAY + '/portal/'],
          ['GET', '/v1/settlements', economic],
          ['GET', '/v1/settlements/S1?next=/returns', economic],
          ['GET', '/v1/aggregations/../%57ALLETS//me', economic],
          ['GET', 'v1/transactions/T1', economic, GATEWAY + '/portal/'],
          ['POST', '/v1/settlements/S1/returns/R1', returns],
          ['GET', '/v1/settlements/S1//%72ETURNS/R1', returns],
          ['GET', 'v1/settlements/S1%2Freturns/R1', returns, GATEWAY + '/portal/'],
        ] as const) {
          // A selected service can still refuse the request. Preserve its answer.
          const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
            async () => new Response(null, { status: 409 }),
          );
          const input = { baseUrl, path, credential, fetchImpl };
          const idempotencyKey = 'test-economic-request';
          const request =
            method === 'GET'
              ? callGateway(input)
              : callGatewayWrite({ ...input, method, idempotencyKey, body });
          if (!allowed) {
            await expect(request).rejects.toMatchObject({
              status: 403,
              problem: { code: 'FORBIDDEN' },
            });
            expect(fetchImpl).not.toHaveBeenCalled();
            continue;
          }
          await expect(request).rejects.toMatchObject({ status: 409 });
          expect(fetchImpl).toHaveBeenCalledTimes(1);
          const init = fetchImpl.mock.calls[0]?.[1];
          expect(init?.method).toBe(method);
          expect(init?.body).toBe(JSON.stringify(body));
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + TOKEN);
          expect(headers.get('x-organization-id')).toBe(ORG);
          expect(headers.get('idempotency-key')).toBe(method === 'GET' ? null : idempotencyKey);
        }
      });
    },
  );
});

describe('what goes on the wire', () => {
  function fakeFetch(response: Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response;
    }) as typeof fetch;
    return { impl, calls };
  }

  describe('credential scopes', () => {
    const globalAdmin = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
    const platform = actingAccessToken(null, [], globalAdmin);
    const directory = '/v1/users/organization-directory/ORG-TEST-B';
    const assigned = actingAccessToken(ORG, ['OPERATOR'], globalAdmin);
    const pending = '/v1/registration-requests?status=PENDING&limit=5';
    const switched = actingAccessToken('ORG-B', [], {
      org_ids: [ORG, 'ORG-B'],
      org_roles: [ORG + ':UNION_ADMIN', 'ORG-B:OPERATOR'],
    });

    describe('wallet top-up reference', () => {
      const credential = tenantCredential({ organizationId: ORG, accessToken: switched });
      const read = { baseUrl: GATEWAY, path: TOP_UP_REFERENCE, credential };

      it.each([
        [GATEWAY, TOP_UP_REFERENCE],
        [MOUNT, '/portal' + TOP_UP_REFERENCE],
        [VERSION_MOUNT, TOP_UP_REFERENCE.slice(1)],
      ] as const)(
        'forwards the submission only in the pinned tenant GET header under %s',
        async (baseUrl, path) => {
          const { impl, calls } = fakeFetch(new Response('{}'));
          await callGateway({ ...read, baseUrl, path, fetchImpl: impl }, TOP_UP_READ);
          expect(calls).toHaveLength(1);
          const { url, init } = calls[0]!;
          expect(url).toBe(baseUrl + TOP_UP_REFERENCE);
          expect(init).toMatchObject({ method: 'GET', redirect: 'manual', cache: 'no-store' });
          expect(init.body).toBeUndefined();
          expect(Object.fromEntries(new Headers(init.headers))).toEqual({
            accept: 'application/json',
            authorization: 'Bearer ' + switched,
            'x-organization-id': ORG,
            'x-correlation-id': expect.any(String),
            'x-top-up-submission': TOP_UP_READ.topUpSubmissionId,
          });
        },
      );

      it('does not attach a prior submission to another read with the same credential', async () => {
        const { impl, calls } = fakeFetch(new Response('{}'));
        const path = '/v1/wallets/WLT-TEST/top-up/reference';
        await callGateway({ ...read, method: 'GET', path, fetchImpl: impl }, TOP_UP_READ);
        expect(new Headers(calls[0]!.init.headers).get('x-top-up-submission')).toBe(
          TOP_UP_READ.topUpSubmissionId,
        );
        const ordinary = fakeFetch(new Response('{}'));
        await callGateway({ ...read, path: '/v1/wallets/me', fetchImpl: ordinary.impl });
        expect(new Headers(ordinary.calls[0]!.init.headers).has('x-top-up-submission')).toBe(false);
      });

      it('keeps the submission and credentials on the gateway across URL and redirect checks', async () => {
        const foreign = 'https://other.test' + TOP_UP_REFERENCE;
        const { impl, calls } = fakeFetch(
          new Response(null, { status: 307, headers: { location: foreign } }),
        );
        await expect(
          callGateway({ ...read, path: foreign, fetchImpl: impl }, TOP_UP_READ),
        ).rejects.toBeInstanceOf(GatewayOriginError);
        expect(calls).toHaveLength(0);
        await expect(callGateway({ ...read, fetchImpl: impl }, TOP_UP_READ)).rejects.toMatchObject({
          status: 503,
          reason: 'TRANSPORT',
        });
        expect(calls.map(({ url }) => url)).toEqual([GATEWAY + TOP_UP_REFERENCE]);
      });

      it.each([
        '/v1/wallets/me',
        '/v1/wallets/WLT-A/top-up',
        '/v1/orders/WLT-A/top-up/reference',
        '/v1/wallets/ORG-A/top-up/reference',
        '/v1/wallets/WLT-A%2FB/top-up/reference',
        '/v1/wallets/WLT-A/../WLT-B/top-up/reference',
        TOP_UP_REFERENCE + '/',
        TOP_UP_REFERENCE + '?other=1',
        TOP_UP_REFERENCE + '#fragment',
        '/v1/other' + TOP_UP_REFERENCE,
      ])('refuses the submission on %s before sending', async (path) => {
        const fetchImpl = jest.fn();
        await expect(callGateway({ ...read, path, fetchImpl }, TOP_UP_READ)).rejects.toThrow(
          /top-up reference/,
        );
        expect(fetchImpl).not.toHaveBeenCalled();
      });

      it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
        'refuses a submission on %s through either entry',
        async (method) => {
          const fetchImpl = jest.fn();
          const request = { ...read, method, fetchImpl };
          // @ts-expect-error Exercise a non-GET sent by untyped code.
          await expect(callGateway(request, TOP_UP_READ)).rejects.toThrow(/read sends only GET/);
          // @ts-expect-error The writer has no reference option, even for this route.
          await expect(callGatewayWrite(request, TOP_UP_READ)).rejects.toThrow(/read option/);
          expect(fetchImpl).not.toHaveBeenCalled();
        },
      );

      it.each([
        undefined,
        null,
        123,
        '',
        'SUB_' + 'x'.repeat(38),
        'sub_' + 'x'.repeat(37),
        'sub_' + 'x'.repeat(39),
        'sub_' + 'x'.repeat(37) + ' ',
        TOP_UP_READ.topUpSubmissionId + '\r\nAuthorization: other',
        { toString: () => TOP_UP_READ.topUpSubmissionId },
      ])('refuses malformed submission #%# without disclosing it', async (topUpSubmissionId) => {
        const fetchImpl = jest.fn();
        // @ts-expect-error Non-string header values must fail at runtime too.
        await expect(callGateway({ ...read, fetchImpl }, { topUpSubmissionId })).rejects.toThrow(
          /^invalid top-up submission$/,
        );
        expect(fetchImpl).not.toHaveBeenCalled();
      });

      it('refuses getters, inherited fields and extra options without invoking caller code', async () => {
        const fetchImpl = jest.fn();
        const getter = jest.fn(() => TOP_UP_READ.topUpSubmissionId);
        const invalidOptions: unknown[] = [
          null,
          TOP_UP_READ.topUpSubmissionId,
          [TOP_UP_READ],
          Object.create(TOP_UP_READ),
          Object.defineProperty({}, 'topUpSubmissionId', { get: getter }),
          Object.defineProperty({ ...TOP_UP_READ }, 'extra', { get: getter }),
          Object.defineProperty({ ...TOP_UP_READ }, Symbol('extra'), { get: getter }),
          { ...TOP_UP_READ, headers: { authorization: 'other' } },
          { ...TOP_UP_READ, method: 'POST' },
          { ...TOP_UP_READ, [Symbol('extra')]: 'other' },
        ];
        for (const options of invalidOptions) {
          // @ts-expect-error Exercise malformed options supplied by untyped callers.
          await expect(callGateway({ ...read, fetchImpl }, options)).rejects.toThrow(
            /invalid top-up submission/,
          );
        }
        expect(getter).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
      });

      it('still requires a minted tenant credential', async () => {
        const fetchImpl = jest.fn();
        for (const other of [
          personalCredential({ organizationId: ORG, accessToken: switched }),
          platformCredential({ organizationId: null, accessToken: platform }),
        ]) {
          await expect(
            callGateway({ ...read, credential: other, fetchImpl }, TOP_UP_READ),
          ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
        }
        await expect(
          callGateway({ ...read, credential: { ...credential }, fetchImpl }, TOP_UP_READ),
        ).rejects.toThrow(/credential from session-organization/);
        expect(fetchImpl).not.toHaveBeenCalled();
      });
    });

    it.each(versionMountCases)(
      'uses the same credential scope and target under $baseUrl for $prefix',
      async ({ baseUrl, prefix }) => {
        for (const [resource, organizationId, accessToken, issue] of [
          ['users/me', null, actingAccessToken(null), personalCredential],
          ['users/me', ORG, switched, personalCredential],
          ['assets/A1/', ORG, TOKEN, tenantCredential],
          ['audit-events?limit=10', ORG, switched, tenantCredential],
          ['audit-events?limit=10', null, platform, platformCredential],
        ] as const) {
          const { impl, calls } = fakeFetch(new Response('{}'));
          await callGateway({
            baseUrl,
            path: prefix + resource,
            credential: issue({ organizationId, accessToken }),
            fetchImpl: impl,
          });
          expect(calls).toHaveLength(1);
          expect(calls[0]!.url).toBe(VERSION_MOUNT + '/v1/' + resource);
          const headers = new Headers(calls[0]!.init.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + accessToken);
          expect(headers.get('x-organization-id')).toBe(organizationId);
        }
      },
    );

    it.each(versionMountCases)(
      'refuses restricted reads under $baseUrl for $prefix before fetch',
      async ({ baseUrl, prefix }) => {
        const { impl, calls } = fakeFetch(new Response('{}'));
        const personal = personalCredential({ organizationId: ORG, accessToken: switched });
        for (const [resource, credential] of [
          ['audit-events?limit=10', CREDENTIAL],
          ['%41UDIT-EVENTS/', CREDENTIAL],
          ['v1/audit-events/', CREDENTIAL],
          ['registration-requests', CREDENTIAL],
          ['users/organization-directory/ORG-B', CREDENTIAL],
          ['users/me/', personal],
          ['audit-events', personal],
        ] as const) {
          await expect(
            callGateway({ baseUrl, path: prefix + resource, credential, fetchImpl: impl }),
          ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
        }
        expect(calls).toHaveLength(0);
      },
    );

    it.each([
      'v1/registration-requests',
      pending,
      '/v1/audit-events?limit=10',
      '/v1/users%2Forganization-directory/ORG-B',
      '/portal' + pending,
      'other/%2e%2e' + directory,
      'v1/audit-events?limit=10',
      '/portal//v1/%72egistration-requests/',
      'v1/AUDIT-EVENTS',
      'v1/users%5Corganization-directory/ORG-B',
      'v1/other%2F..%2Fregistration-requests',
      'v1/%ZZ',
    ])('refuses a mounted tenant read of %s before fetch', async (path) => {
      const { impl, calls } = fakeFetch(new Response('{}'));
      await expect(
        callGateway({ baseUrl: MOUNT + '/', path, credential: CREDENTIAL, fetchImpl: impl }),
      ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
      expect(calls).toHaveLength(0);
    });

    it.each([
      pending + '&limit=50',
      pending.replace('registration', '%72egistration'),
      '/portal' + pending + '&limit=50',
      '/portal' + pending.replace('registration', '%72egistration'),
    ])('requires an exact path and query for mounted platform GET %s', async (path) => {
      const { impl, calls } = fakeFetch(new Response('{}'));
      await expect(
        callGateway({
          baseUrl: MOUNT,
          path,
          credential: platformCredential({ organizationId: null, accessToken: platform }),
          fetchImpl: impl,
        }),
      ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
      expect(calls).toHaveLength(0);
    });

    it('refuses a mounted tenant write to the registration list before fetch', async () => {
      const { impl, calls } = fakeFetch(new Response('{}'));
      await expect(
        callGatewayWrite({
          baseUrl: MOUNT,
          path: '/portal/v1/registration-requests',
          method: 'POST',
          credential: CREDENTIAL,
          idempotencyKey: 'test-registration',
          fetchImpl: impl,
        }),
      ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
      expect(calls).toHaveLength(0);
    });

    it.each([
      [pending + '&cursor=next_2', null, platform, platformCredential],
      [directory, ORG, assigned, platformCredential],
      ['/v1/users/me', ORG, switched, personalCredential],
      ['/v1/audit-events?limit=10', ORG, switched, tenantCredential],
    ] as const)(
      'sends authorized mounted GET %s once with the session pin',
      async (path, organizationId, accessToken, issue) => {
        const { impl, calls } = fakeFetch(new Response('{}'));
        await callGateway({
          baseUrl: MOUNT + '/',
          path: 'other/..' + path,
          credential: issue({ organizationId, accessToken }),
          fetchImpl: impl,
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe(MOUNT + path);
        expect(calls[0]!.init.method).toBe('GET');
        const headers = new Headers(calls[0]!.init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + accessToken);
        expect(headers.get('x-organization-id')).toBe(organizationId);
      },
    );

    it.each([
      ['/v1/users/me', null, actingAccessToken(null), personalCredential],
      ['/v1/users/me', ORG, switched, personalCredential],
      [directory, null, platform, platformCredential],
      [directory + '?membersAfter=M_2&pendingAfter=P_2', ORG, assigned, platformCredential],
      [pending, null, platform, platformCredential],
      ['/v1/registration-requests?status=PENDING&limit=100&cursor=page_2', null, platform, platformCredential],
      [
        pending + '&cursor=next_2',
        ORG,
        actingAccessToken(ORG, ['OPERATOR'], globalAdmin),
        platformCredential,
      ],
      ['/v1/organizations?limit=100', null, platform, platformCredential],
      [
        '/v1/organizations/ORG-B',
        ORG,
        actingAccessToken(ORG, ['OPERATOR'], globalAdmin),
        platformCredential,
      ],
      ['/v1/audit-events?limit=10', null, platform, platformCredential],
      ['/v1/audit-events', ORG, switched, tenantCredential],
    ] as const)(
      'sends GET %s with the session pin %s',
      async (path, organizationId, accessToken, issue) => {
        const { impl, calls } = fakeFetch(new Response('{}'));
        await callGateway({
          baseUrl: GATEWAY,
          path,
          credential: issue({ organizationId, accessToken }),
          fetchImpl: impl,
        });
        expect(calls).toHaveLength(1);
        const headers = new Headers(calls[0]!.init.headers);
        expect(headers.get('x-organization-id')).toBe(organizationId);
        expect(headers.get('authorization')).toBe('Bearer ' + accessToken);
      },
    );

    it('refuses to issue credentials when a forged global role is the only tenant grant', () => {
      const session = {
        organizationId: ORG,
        accessToken: actingAccessToken(ORG, ['SYSTEM_ADMIN']),
      };
      for (const issue of [personalCredential, platformCredential, tenantCredential]) {
        expect(() => issue(session)).toThrow(UnresolvedSessionOrganization);
      }
    });

    const forgedAdmin = actingAccessToken(ORG, ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN']);
    const deniedReads = [
      [directory, ORG, actingAccessToken(ORG, ['ORGANIZATION_ADMIN'])],
      [directory, ORG, forgedAdmin],
      [directory, null, assigned],
      [directory + '?membersAfter=x&membersAfter=y', null, platform],
      [directory + '?pendingAfter=%2F', null, platform],
      [directory + '?organizationId=ORG-TEST-A', null, platform],
      [directory + '/roles', null, platform],
      ['/v1/users/organization-directory/all', null, platform],
      [pending, ORG, forgedAdmin],
      [pending, null, actingAccessToken(ORG, ['OPERATOR'], globalAdmin)],
      ['/v1/registration-requests', null, platform],
      ['/v1/registration-requests?status=APPROVED&limit=5', null, platform],
      ['/v1/registration-requests?status=PENDING&limit=50', null, platform],
      ['/v1/registration-requests?status=PENDING&limit=101', null, platform],
      ['/v1/registration-requests?status=PENDING&limit=100&limit=5', null, platform],
      ['/v1/registration-requests?status=APPROVED&limit=100', null, platform],
      [pending + '&status=APPROVED', null, platform],
      [pending + '&username=test', null, platform],
      [pending + '&cursor=a&cursor=b', null, platform],
      [pending + '&cursor=%2F', null, platform],
      ['/v1/registration-requests/test/approve', null, platform],
      ['/v1/orders', null, platform],
      ['/v1/demand-requests', null, platform],
      ['/v1/rfqs/a/quotations/mine', null, platform],
      ['/v1/organizations/ORG-B/members', null, platform],
      ['/v1/organizations/ORG-B%2Fmembers', null, platform],
      ['/v1/organizations/../orders', null, platform],
      ['/v1/dashboards/fleet', ORG, TOKEN],
      ['/v1/organizations', ORG, forgedAdmin],
      ['/v1/organizations', null, actingAccessToken(ORG, ['OPERATOR'], globalAdmin)],
      ['/v1/audit-events', ORG, TOKEN],
      ['/v1/audit-events', ORG, actingAccessToken(ORG, ['SYSTEM_ADMIN', 'UNION_ADMIN'])],
      ['/v1/audit-events', ORG, actingAccessToken(ORG, ['AUDITOR', 'UNION_ADMIN'], globalAdmin)],
      ['/v1/audit-events', null, actingAccessToken(ORG, ['UNION_ADMIN'], globalAdmin)],
    ] as const;

    it.each([
      [directory, ORG, assigned, tenantCredential],
      [directory.toUpperCase(), ORG, assigned, tenantCredential],
      [directory, null, platform, personalCredential],
      [pending, ORG, actingAccessToken(ORG, ['OPERATOR'], globalAdmin), tenantCredential],
      [pending, null, platform, personalCredential],
      ['/v1/organizations', null, platform, personalCredential],
      ['/v1/audit-events', null, platform, personalCredential],
      ['/v1/audit-events', ORG, switched, personalCredential],
      ['/v1/users/me', null, platform, platformCredential],
      ['/v1/audit-events', ORG, switched, platformCredential],
      ['/v1/audit-events', 'ORG-B', switched, tenantCredential],
      [
        '/v1/audit-events',
        ORG,
        actingAccessToken(ORG, ['AUDITOR', 'UNION_ADMIN']),
        tenantCredential,
      ],
      [
        '/v1/audit-events',
        ORG,
        actingAccessToken(ORG, ['UNION_ADMIN'], globalAdmin),
        tenantCredential,
      ],
      ...deniedReads.map((row) => [...row, personalCredential] as const),
      ...deniedReads.map((row) => [...row, platformCredential] as const),
    ] as const)(
      'refuses GET %s outside the session authority (%s) before fetch',
      async (path, organizationId, accessToken, issue) => {
        const { impl, calls } = fakeFetch(new Response('{}'));
        await expect(
          callGateway({
            baseUrl: GATEWAY,
            path,
            credential: issue({ organizationId, accessToken }),
            fetchImpl: impl,
          }),
        ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
        expect(calls).toHaveLength(0);
      },
    );

    it.each([
      ['/v1/users/me', personalCredential],
      [directory, platformCredential],
      [pending, platformCredential],
      ['/v1/organizations', platformCredential],
    ] as const)('never sends a write to the read path %s', async (path, issue) => {
      const { impl, calls } = fakeFetch(new Response('{}'));
      await expect(
        callGatewayWrite({
          baseUrl: GATEWAY,
          path,
          method: 'POST',
          credential: issue({ organizationId: null, accessToken: platform }),
          fetchImpl: impl,
        }),
      ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
      expect(calls).toHaveLength(0);
    });
  });

  it('carries the bearer token and a correlation id, and never caches', () => {
    const { impl, calls } = fakeFetch(
      new Response(JSON.stringify({ id: 'USR_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    return callGateway<{ id: string }>({
      baseUrl: GATEWAY,
      path: '/v1/users/me',
      credential: CREDENTIAL,
      fetchImpl: impl,
      correlationId: 'COR_1',
    }).then((result) => {
      expect(result.data).toEqual({ id: 'USR_1' });
      expect(result.correlationId).toBe('COR_1');

      const headers = calls[0]!.init.headers as Record<string, string>;
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      // Every call names the organization the session is pinned to (audit F2).
      expect(headers['x-organization-id']).toBe(ORG);
      expect(headers['x-correlation-id']).toBe('COR_1');
      // A tenant's data cached by the framework between two people's requests
      // is the worst bug this file could have.
      expect(calls[0]!.init.cache).toBe('no-store');
    });
  });

  it('sends the replay deadline beside the key, as one canonical integer (D-065)', async () => {
    const { impl, calls } = fakeFetch(new Response('{}', { status: 201 }));
    await callGatewayWrite({
      baseUrl: GATEWAY,
      path: '/v1/projects',
      method: 'POST',
      body: {},
      credential: CREDENTIAL,
      idempotencyKey: 'key-0001',
      replayDeadline: 1_900_000_000_123,
      fetchImpl: impl,
    });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('key-0001');
    expect(headers['idempotency-replay-deadline']).toBe('1900000000123');
  });

  it('sends no deadline header unless one is given', async () => {
    const { impl, calls } = fakeFetch(new Response('{}', { status: 201 }));
    await callGatewayWrite({
      baseUrl: GATEWAY,
      path: '/v1/projects',
      method: 'POST',
      body: {},
      credential: CREDENTIAL,
      idempotencyKey: 'key-0001',
      fetchImpl: impl,
    });
    expect(calls[0]!.init.headers as Record<string, string>).not.toHaveProperty(
      'idempotency-replay-deadline',
    );
  });

  it.each([
    ['without a key', undefined, 1_900_000_000_123],
    ['zero', 'k', 0],
    ['negative', 'k', -5],
    ['fractional', 'k', 1.5],
    ['unsafe', 'k', 2 ** 53],
    ['not a number', 'k', Number.NaN],
  ])('refuses before fetching a deadline that is %s', async (_n, key, deadline) => {
    const { impl, calls } = fakeFetch(new Response('{}', { status: 201 }));
    await expect(
      callGatewayWrite({
        baseUrl: GATEWAY,
        path: '/v1/projects',
        method: 'POST',
        body: {},
        credential: CREDENTIAL,
        idempotencyKey: key,
        replayDeadline: deadline,
        fetchImpl: impl,
      }),
    ).rejects.toThrow(/replay deadline/);
    expect(calls).toHaveLength(0);
  });

  it('mints a correlation id when the caller has none', async () => {
    const { impl } = fakeFetch(new Response('{}', { status: 200 }));
    const result = await callGateway({
      baseUrl: GATEWAY,
      path: '/v1/users/me',
      credential: CREDENTIAL,
      fetchImpl: impl,
    });
    expect(result.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reports a refusal by status and correlation id, and reads nothing from the body', async () => {
    // The body can carry a tenant's data and this error is rendered to a
    // person. docs/16 § 16.11 puts the correlation id in the error state
    // precisely so support can find the rest without the page showing it.
    const { impl } = fakeFetch(
      new Response(JSON.stringify({ secret: 'another tenant’s data' }), { status: 503 }),
    );

    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: '/v1/users/me',
        credential: CREDENTIAL,
        fetchImpl: impl,
        correlationId: 'COR_2',
      }),
    ).rejects.toMatchObject({ status: 503, correlationId: 'COR_2' });

    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: '/v1/users/me',
        credential: CREDENTIAL,
        fetchImpl: impl,
      }),
    ).rejects.toBeInstanceOf(GatewayRequestError);
  });

  it('refuses before it fetches when the path is not the gateway', async () => {
    const { impl, calls } = fakeFetch(new Response('{}', { status: 200 }));
    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: 'https://evil.test/steal',
        credential: CREDENTIAL,
        fetchImpl: impl,
      }),
    ).rejects.toBeInstanceOf(GatewayOriginError);
    // The token did not leave the process.
    expect(calls).toHaveLength(0);
  });
});

describe('a transport failure never escapes as a bare throw', () => {
  it('turns a rejected fetch into a safe UNAVAILABLE outcome', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: '/v1/users/me',
        credential: CREDENTIAL,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('gives up on a call that never answers, rather than hanging on it forever', async () => {
    // A stand-in for what `fetch` actually does when its `signal` fires: it
    // rejects with an `AbortError`, it does not simply never resolve.
    const impl = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      })) as unknown as typeof fetch;

    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: '/v1/users/me',
        credential: CREDENTIAL,
        fetchImpl: impl,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('treats a malformed body on a 2xx as an outage rather than an unhandled rejection', async () => {
    const impl = (async () =>
      new Response('not json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    await expect(
      callGateway({
        baseUrl: GATEWAY,
        path: '/v1/users/me',
        credential: CREDENTIAL,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ status: 502 });
  });
});

describe('a read keeps today’s outcome; a write learns the outcome is unknown (Codex #106)', () => {
  const rejecting = (error: unknown) =>
    (async () => {
      throw error;
    }) as unknown as typeof fetch;

  it('marks a failure after dispatch as outcome-unknown, still a 503 GatewayRequestError', async () => {
    const error = await callGateway({
      baseUrl: GATEWAY,
      path: '/v1/drivers',
      credential: CREDENTIAL,
      fetchImpl: rejecting(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).toBeInstanceOf(GatewayOutcomeUnknownError);
    expect(error).toMatchObject({ status: 503, reason: 'TRANSPORT' });
  });

  it('marks an unreadable 2xx as outcome-unknown, still a 502 GatewayRequestError', async () => {
    const error = await callGateway({
      baseUrl: GATEWAY,
      path: '/v1/drivers',
      credential: CREDENTIAL,
      fetchImpl: (async () =>
        new Response('not json', {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewayOutcomeUnknownError);
    expect(error).toMatchObject({ status: 502, reason: 'UNREADABLE_BODY' });
  });

  it('keeps a failure before anything was sent a plain 503', async () => {
    const error = await callGateway({
      baseUrl: GATEWAY,
      path: '/v1/drivers',
      credential: CREDENTIAL,
      fetchImpl: rejecting(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewayRequestError);
    expect(error).not.toBeInstanceOf(GatewayOutcomeUnknownError);
    expect(error).toBeInstanceOf(GatewayNeverSentError);
    expect(error).toMatchObject({ status: 503 });
  });

  it('finds a never-sent code however deep undici nests it', () => {
    expect(neverSent({ cause: { cause: { code: 'EAI_AGAIN' } } })).toBe(true);
    expect(neverSent({ cause: { code: 'ECONNRESET' } })).toBe(false);
    expect(neverSent(new DOMException('aborted', 'TimeoutError'))).toBe(false);
    expect(neverSent(undefined)).toBe(false);
  });
});

describe('supplier quotation receipt checks through the gateway', () => {
  const supplier = {
    subject: 'user',
    username: 'supplier',
    organizationId: ORG,
    accessToken: actingAccessToken(ORG, ['SUPPLIER']),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
  const rfq: RfqDetail = {
    id: 'RFQ-1',
    organizationId: 'ORG-A',
    aggregationId: 'AGG-1',
    productId: 'product',
    buyerFields: false,
    version: 1,
    procurementNature: 'INQUIRY',
    status: 'PUBLISHED',
    totalQuantity: 3,
    issuedAt: '2026-12-16T08:00:00.000Z',
    quotationClosingAt: '2026-12-16T09:00:00.000Z',
    closedAt: null,
    cancelledAt: null,
    criteria: [
      { code: 'Q', label: 'کیفیت', weightBp: 10000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
    ],
  };
  const receipt: QuotationReceipt = {
    quotationId: 'QOT-1',
    rfqId: rfq.id,
    status: 'SUBMITTED',
    revision: 1,
    receivedAt: '2026-12-16T08:01:00.000Z',
    contentCommitment: 'a'.repeat(64),
    receipt: 'b'.repeat(64),
    withdrawnAt: null,
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    [
      'explicitly empty 200',
      () => new Response(null, { headers: { 'content-length': '0' } }),
      { kind: 'UNAVAILABLE' },
    ],
    ['empty 200 without length', () => new Response(null), { kind: 'UNAVAILABLE' }],
    ['204', () => new Response(null, { status: 204 }), { kind: 'ABSENT' }],
    [
      'authenticated 200',
      (init?: RequestInit) => Response.json(taggedReceipt(receipt, init, rfq.organizationId)),
      { kind: 'UPDATED', receipt },
    ],
  ] as const)('interprets %s on GET /quotations/mine', async (_, respond, expected) => {
    jest.useFakeTimers({ now: Date.parse('2026-12-16T08:02:00.000Z') });
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      API_GATEWAY_URL: GATEWAY,
      OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'synthetic-quotation-test-session-key',
      RASTA_PROVINCE_PROFILE: rfqProfile,
    });
    const transport = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(rfq))
      .mockImplementationOnce(async (_, init) => respond(init))
      .mockRejectedValue(new Error('Unexpected gateway call'));
    await jest.isolateModulesAsync(async () => {
      const { checkReceipt, mintQuotation } = await import('./rfq-quotation');
      const fields = mintQuotation(supplier, rfq);
      expect(fields).not.toBeNull();
      const result = await checkReceipt(supplier, {
        baseline: fields?.baseline,
        csrfToken: supplier.csrfToken,
      });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport).toHaveBeenNthCalledWith(
        2,
        GATEWAY + '/v1/rfqs/RFQ-1/quotations/mine',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ 'x-organization-id': ORG }),
        }),
      );
      expect(result).toEqual(expected);
    });
  });
});

describe('a success with no body', () => {
  /**
   * `POST /v1/memberships/:id/revoke` is `@HttpCode(204)`, and so is every
   * other endpoint whose result is the absence of something. Parsing an empty
   * body as JSON throws, and the throw would arrive *after* the service had
   * already done the work — the write reported as failed, the person retrying
   * something that already happened.
   */
  const noBody = (status: number, headers: Record<string, string> = {}) =>
    (async () => new Response(null, { status, headers })) as unknown as typeof fetch;

  it.each([200, 201, 202, 204])(
    'checks the RFQ receipt status %i at the gateway',
    async (status) => {
      const response = callGatewayWrite({
        baseUrl: GATEWAY,
        path: '/v1/rfqs/RFQ-1/purchase-order/receipt',
        method: 'POST',
        credential: CREDENTIAL,
        body: {},
        fetchImpl: async () =>
          status === 204
            ? new Response(null, { status })
            : Response.json({ approvalId: 'approval' }, { status }),
      });
      if (status === 200)
        await expect(response).resolves.toMatchObject({ data: { approvalId: 'approval' } });
      else await expect(response).rejects.toMatchObject({ reason: 'RECEIPT_MISMATCH' });
    },
  );

  it('reads a 204 as a success carrying nothing', async () => {
    const response = await callGatewayWrite({
      baseUrl: GATEWAY,
      path: '/v1/memberships/MBR_1/revoke',
      method: 'POST',
      body: { reason: 'پایان همکاری' },
      credential: CREDENTIAL,
      fetchImpl: noBody(204),
    });

    expect(response.data).toBeUndefined();
    expect(response.correlationId).toEqual(expect.any(String));
  });

  it('takes no success heard after the deadline: a late 204 is an unknown outcome (PR #722 r2 F2)', async () => {
    let now = 1_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    const late = (async () => {
      now += 60_000;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    try {
      const error = await callGatewayWrite({
        baseUrl: GATEWAY,
        path: '/v1/memberships/MBR_1/revoke',
        method: 'POST',
        credential: CREDENTIAL,
        timeoutMs: 100,
        fetchImpl: late,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GatewayOutcomeUnknownError);
      expect(error).toMatchObject({ reason: 'TRANSPORT' });
    } finally {
      clock.mockRestore();
    }
  });

  it('takes no success whose parsing crossed the deadline (PR #722 r2 F2)', async () => {
    let now = 1_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    const nativeParse = JSON.parse.bind(JSON);
    const crossing = jest.spyOn(JSON, 'parse').mockImplementation(((text: string) => {
      now += 60_000;
      return nativeParse(text) as unknown;
    }) as typeof JSON.parse);
    try {
      const error = await callGateway({
        baseUrl: GATEWAY,
        path: '/v1/assets',
        credential: CREDENTIAL,
        timeoutMs: 100,
        fetchImpl: (async () =>
          new Response('{"id":"A"}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GatewayOutcomeUnknownError);
    } finally {
      crossing.mockRestore();
      clock.mockRestore();
    }
  });

  it('reads an explicitly empty 200 the same way', async () => {
    const response = await callGatewayWrite({
      baseUrl: GATEWAY,
      path: '/v1/memberships/MBR_1/revoke',
      method: 'POST',
      credential: CREDENTIAL,
      fetchImpl: noBody(200, { 'content-length': '0' }),
    });

    expect(response.data).toBeUndefined();
  });

  it('still parses a body when there is one', async () => {
    const withBody = (async () =>
      new Response(JSON.stringify({ id: 'MBR_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const response = await callGatewayWrite<{ id: string }>({
      baseUrl: GATEWAY,
      path: '/v1/memberships/MBR_1/roles',
      method: 'POST',
      credential: CREDENTIAL,
      fetchImpl: withBody,
    });

    expect(response.data).toEqual({ id: 'MBR_1' });
  });
});

describe('Retry-After (round 1 on PR 171)', () => {
  it('reads delay-seconds, the only form the platform sends', () => {
    expect(parseRetryAfter('1')).toBe(1);
    expect(parseRetryAfter(' 30 ')).toBe(30);
  });

  it('is null when absent, a date, or anything else', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull();
    expect(parseRetryAfter('-1')).toBeNull();
    expect(parseRetryAfter('1.5')).toBeNull();
    expect(parseRetryAfter('')).toBeNull();
  });
});

describe('FU-219 gateway runtime boundary', () => {
  /** The read entry, typed to accept what these tests hand it on purpose. */
  const readEntry = callGateway as typeof callGatewayWrite;
  const request = (fetchImpl: typeof fetch): GatewayCall => ({
    baseUrl: GATEWAY,
    path: '/v1/x',
    credential: CREDENTIAL,
    fetchImpl,
  });
  it.each([
    'baseUrl',
    'path',
    'credential',
    'correlationId',
    'method',
    'body',
    'idempotencyKey',
    'replayDeadline',
    'fetchImpl',
    'timeoutMs',
  ])('refuses an accessor on %s without invoking it', async (key) => {
    const transport = jest.fn();
    const call = request(transport);
    const getter = jest.fn(() => {
      Object.assign(call, { method: 'POST' });
      return undefined;
    });
    Object.defineProperty(call, key, { get: getter });
    for (const send of [readEntry, callGatewayWrite])
      await expect(send(call)).rejects.toThrow(/own data properties/);
    expect(getter).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });
  it.each([
    ['method POST', { method: 'POST' }, /read sends only GET/],
    ['method PUT', { method: 'PUT' }, /read sends only GET/],
    ['method PATCH', { method: 'PATCH' }, /read sends only GET/],
    ['method DELETE', { method: 'DELETE' }, /read sends only GET/],
    ['method null', { method: null }, /read sends only GET/],
    ['method get', { method: 'get' }, /read sends only GET/],
    ['method " GET"', { method: ' GET' }, /read sends only GET/],
    ['a String object GET', { method: new String('GET') }, /read sends only GET/],
    ['a body, even undefined', { body: undefined }, /read refuses write properties/],
    ['an idempotency key, even undefined', { idempotencyKey: undefined }, /read refuses write/],
    ['a replay deadline, even undefined', { replayDeadline: undefined }, /read refuses write/],
  ])('refuses %s at the read entry', async (_label, properties, refusal) => {
    const transport = jest.fn();
    await expect(
      readEntry({ ...request(transport), ...properties } as GatewayCall),
    ).rejects.toThrow(refusal);
    expect(transport).not.toHaveBeenCalled();
  });
  it.each([undefined, 'GET', 'HEAD', 'post'])(
    'refuses a write entry call whose method is %s',
    async (method) => {
      const transport = jest.fn();
      const call = method === undefined ? request(transport) : { ...request(transport), method };
      await expect(callGatewayWrite(call as GatewayCall)).rejects.toThrow(
        /write needs a write method/,
      );
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it('uses only captured own data, including non-enumerable fields', async () => {
    const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
      async () => new Response('{}'),
    );
    const call = request(transport);
    Object.setPrototypeOf(call, { method: 'POST', body: 'inherited' });
    await readEntry(call);
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', body: undefined });
    Object.defineProperty(call, 'method', { value: 'POST' });
    await expect(readEntry(call)).rejects.toThrow(/read sends only GET/);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('captures a proxy descriptor snapshot once and keeps its method through body serialization', async () => {
    const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
      async () => new Response('{}'),
    );
    const call = { ...request(transport), method: 'POST' as const, body: {} };
    call.body = {
      toJSON: () => {
        Object.assign(call, { method: 'DELETE' });
        return {};
      },
    };
    const descriptors = jest.fn(Reflect.getOwnPropertyDescriptor);
    const proxy = new Proxy(call, {
      getOwnPropertyDescriptor: descriptors,
      get() {
        throw new Error('must not read caller values');
      },
    });
    await callGatewayWrite(proxy);
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    expect(descriptors).toHaveBeenCalledTimes(Reflect.ownKeys(call).length);
  });
  it.each([
    ['correlationId', 'string'],
    ['idempotencyKey', 'string'],
    ['replayDeadline', 'number'],
    ['timeoutMs', 'number'],
    ['fetchImpl', 'function'],
  ])('refuses a %s that is not a %s, running none of its code', async (key, type) => {
    const transport = jest.fn();
    const toString = jest.fn(() => 'k');
    const value = { toString, valueOf: toString };
    const call = { ...request(transport), method: 'POST', [key]: value } as GatewayCall;
    await expect(callGatewayWrite(call)).rejects.toThrow(`${key} must be a ${type}`);
    expect(toString).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });
  it('refuses missing own required fields and unknown properties', async () => {
    const transport = jest.fn();
    for (const call of [
      Object.create(request(transport)),
      { ...request(transport), surprise: true },
      { ...request(transport), [Symbol('method')]: 'POST' },
    ])
      await expect(readEntry(call)).rejects.toThrow(/own data|unclassified/);
    expect(transport).not.toHaveBeenCalled();
  });

  /**
   * Both properties hold while `Object.prototype` is polluted. With the FU-249
   * check in force (#967) the call is refused before anything is sent, and
   * reported as never sent — a 503 `GatewayNeverSentError`, never an unknown
   * outcome that would hold a write nobody sent. The FU-219 property, that the
   * gateway takes no method, key or transport from the prototype, is its own
   * resolution: proven with that check stubbed at its single seam.
   */
  type Check = 'in force' | 'stubbed';
  const CHECKS: Check[] = ['in force', 'stubbed'];

  /** Runs `work` with `properties` on Object.prototype, removed before any assertion. */
  async function polluted<R>(
    check: Check,
    properties: Record<string, unknown>,
    work: () => Promise<R>,
  ) {
    environmentCheck.mockClear();
    if (check === 'stubbed') environmentCheck.mockImplementation(() => undefined);
    for (const [key, value] of Object.entries(properties))
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    try {
      return await work().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    } finally {
      for (const key of Object.keys(properties)) delete (Object.prototype as never)[key];
      environmentCheck.mockImplementation(REAL_ENVIRONMENT_CHECK);
    }
  }
  /** The outcome of a send the environment check refused: nothing left, and callers know it. */
  function expectRefusedBeforeSending(outcome: { value?: unknown; error?: unknown }) {
    expect(outcome.error).toBeInstanceOf(GatewayNeverSentError);
    expect(outcome.error).not.toBeInstanceOf(GatewayOutcomeUnknownError);
    expect(outcome.error).toMatchObject({ status: 503 });
    expect(environmentCheck.mock.results).toEqual([
      { type: 'throw', value: expect.any(CredentialEnvironmentRefusedError) },
    ]);
    expect(environmentCheck.mock.results[0]?.value).toMatchObject({ reason: 'prototype' });
  }
  const INHERITED = {
    method: 'POST',
    body: 'inherited',
    idempotencyKey: 'inherited-key',
    replayDeadline: 1,
    timeoutMs: 1,
  };

  it.each(CHECKS)(
    'reads a plain read literal as GET when Object.prototype carries write fields, check %s (PR-949 r1 F2)',
    async (check) => {
      const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
        async () => new Response('{}'),
      );
      const inheritedFetch = jest.fn();
      const outcome = await polluted(check, { ...INHERITED, fetchImpl: inheritedFetch }, () =>
        callGateway({
          baseUrl: GATEWAY,
          path: '/v1/x',
          credential: CREDENTIAL,
          fetchImpl: transport,
        }),
      );
      expect(inheritedFetch).not.toHaveBeenCalled();
      if (check === 'in force') {
        expectRefusedBeforeSending(outcome);
        expect(transport).not.toHaveBeenCalled();
        return;
      }
      expect(outcome).toEqual({ value: expect.anything() });
      expect(environmentCheck).toHaveBeenCalledWith(transport);
      const init = transport.mock.calls[0]![1]!;
      expect(init.method).toBe('GET');
      expect(Object.hasOwn(init, 'body') && init.body).toBe(undefined);
      expect(Object.keys(init.headers as object).sort()).toEqual(
        ['accept', 'authorization', 'x-correlation-id', 'x-organization-id'].sort(),
      );
    },
  );

  it.each(CHECKS)(
    'never takes an inherited fetchImpl: the call goes to the default transport, check %s',
    async (check) => {
      const global = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('{}'));
      const inheritedFetch = jest.fn();
      try {
        const outcome = await polluted(check, { fetchImpl: inheritedFetch }, () =>
          callGateway({ baseUrl: GATEWAY, path: '/v1/x', credential: CREDENTIAL }),
        );
        expect(inheritedFetch).not.toHaveBeenCalled();
        if (check === 'in force') {
          expectRefusedBeforeSending(outcome);
          expect(global).not.toHaveBeenCalled();
          return;
        }
        expect(outcome).toEqual({ value: expect.anything() });
        expect(environmentCheck).toHaveBeenCalledWith(global);
        expect(global).toHaveBeenCalledTimes(1);
        expect(global.mock.calls[0]![1]!.method).toBe('GET');
      } finally {
        global.mockRestore();
      }
    },
  );

  it.each(CHECKS)(
    'a write takes neither its method nor its key from Object.prototype, check %s',
    async (check) => {
      const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
        async () => new Response('{}'),
      );
      const base = {
        baseUrl: GATEWAY,
        path: '/v1/x',
        credential: CREDENTIAL,
        fetchImpl: transport,
      };
      // Refused by the gateway's own snapshot, before the transport is reached.
      const refused = await polluted(check, { method: 'DELETE' }, () => callGatewayWrite(base));
      expect(refused).toEqual({
        error: expect.objectContaining({
          message: expect.stringMatching(/write needs a write method/),
        }),
      });
      expect(environmentCheck).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      const outcome = await polluted(check, { ...INHERITED, method: 'DELETE' }, () =>
        callGatewayWrite({ ...base, method: 'PUT' }),
      );
      if (check === 'in force') {
        expectRefusedBeforeSending(outcome);
        expect(transport).not.toHaveBeenCalled();
        return;
      }
      expect(outcome).toEqual({ value: expect.anything() });
      expect(environmentCheck).toHaveBeenCalledWith(transport);
      const init = transport.mock.calls[0]![1]!;
      expect(init.method).toBe('PUT');
      expect(Object.hasOwn(init, 'body') && init.body).toBe(undefined);
      expect(Object.keys(init.headers as object)).not.toContain('idempotency-key');
      expect(Object.keys(init.headers as object)).not.toContain('idempotency-replay-deadline');
    },
  );
});
