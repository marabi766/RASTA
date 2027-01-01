import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { AllExceptionsFilter, RolesGuard, upgradeContext } from '@rasta/nest-common';
import { AssetController } from '../src/asset/asset.controller';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { IdempotencyStore } from '../src/asset/idempotency';
import { assetEnvSchema } from '../src/config/env';
import { ClaimService } from '../src/insurance/claim.service';
import { InsuranceService } from '../src/insurance/insurance.service';
import { recordTestContext } from './record-context';

// Resolve Next's source aliases inside these tests only. Run the actual portal signing,
// gateway and receipt verification code without importing the web tree into the service build.
const web = join(__dirname, '../../../apps/web/src');
for (const name of [
  'app/assets/[id]/insurance-form-fields',
  'lib/asset-document-fields',
  'lib/asset-fields',
  'lib/asset-form-fields',
  'lib/asset-record-fields',
  'lib/driver-fields',
  'lib/form-fields',
  'lib/form-issues',
  'lib/format',
  'lib/labels',
  'lib/own-key',
  'lib/page-context',
  'lib/place-order-fields',
  'lib/province-api',
  'lib/release-messages',
  'lib/repair-order-fields',
  'lib/usage-fields',
]) {
  jest.doMock(`@/${name}`, () => jest.requireActual(join(web, name)), { virtual: true });
}
export const env = {
  API_GATEWAY_URL: 'http://127.0.0.1:3100',
  WEB_SESSION_SECRET: randomUUID(),
  WEB_SESSION_MAX_AGE_SECONDS: 3600,
};
jest.doMock(join(web, 'server/env'), () => ({ webServerEnv: () => env }));
export const { actingAccessToken } = jest.requireActual<{
  actingAccessToken: (
    organizationId: string,
    roles: readonly string[],
    extra?: Record<string, unknown>,
  ) => string;
}>(join(web, 'test/session-token'));
const { tokenPerson } = jest.requireActual<{
  tokenPerson: (token: string) => { actorId: string; platformUser: boolean } | null;
}>(join(web, 'server/realm-roles'));
interface PortalSession {
  subject: string;
  username: string;
  organizationId: string;
  role: string;
  accessToken: string;
  csrfToken: string;
}

export function portalSession(
  organizationId: string,
  role = 'FLEET_MANAGER',
  beneficiary?: string,
): PortalSession {
  return {
    subject: beneficiary ?? 'USR_1',
    username: 'manager',
    organizationId,
    role,
    accessToken: actingAccessToken(
      organizationId,
      [role],
      beneficiary ? { sub: beneficiary, rasta_uid: beneficiary } : undefined,
    ),
    csrfToken: randomUUID(),
  };
}

type PortalAction<Args extends unknown[]> = (
  actor: PortalSession,
  id: string,
  ...args: Args
) => Promise<unknown>;
export const portal = jest.requireActual<{
  fetchInsurancePolicies: PortalAction<[]>;
  fetchPolicyIssuance: PortalAction<[unknown, string, unknown?]>;
  fetchReceiptPolicies: PortalAction<[string | null, string]>;
  recoverReceiptPolicyVerification: PortalAction<
    [string | null, string, { policyId: string; receiptSnapshot: string }]
  >;
  refreshPolicyVerifications: PortalAction<[readonly { policyId: string; token: string }[]]>;
  fetchInsuranceQuotes: PortalAction<[renewal?: { id: string; renewalEligible: true }]>;
  freshInsuranceComparison: PortalAction<[string | null, string, string]>;
  reviewInsuranceQuote: PortalAction<[string | null, string, 'COMPARE'?]>;
  confirmInsuranceSimulation: PortalAction<
    [
      string | null,
      string,
      ('CONFIRM' | 'NEW_SALE_STATUS' | 'PENDING_SALE_STATUS' | 'RENEWAL_STATUS')?,
    ]
  >;
  recoverInsuranceNewSale: PortalAction<[string]>;
  recoverInsuranceSaleChoice: PortalAction<[string, unknown, unknown]>;
  recoverReviewedInsuranceNewSale: PortalAction<
    [string, unknown, ('REVIEW' | 'SAVED' | 'ATTEMPT')?]
  >;
  recoverInsuranceRenewal: PortalAction<
    [
      string,
      (
        | 'UNIQUE'
        | 'PRICE_CHOICES'
        | 'SAVED_CHOICES'
        | { choice: string }
        | { inspectPending: string }
        | { reconcilePending: string }
      )?,
    ]
  >;
  recoverReviewedInsuranceRenewal: PortalAction<
    [
      string,
      string,
      (
        | 'REVIEW'
        | 'SAVED'
        | 'SAVED_CHOICES'
        | 'REVIEW_WITH_CHOICES'
        | 'RECONCILE_WITH_CHOICES'
        | { choice: string }
      )?,
    ]
  >;
}>(join(web, 'server/asset-records'));

export const profile = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
  '{"provinceId":"sample","modules":["insurance"]}',
);

export function freezePortalTime(now: Date): void {
  jest.useFakeTimers({
    now,
    doNotFake: [
      'nextTick',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'performance',
      'hrtime',
      'queueMicrotask',
    ],
  });
}

export async function createInsurancePortalApp(
  repository: AssetRepository,
  insurance: InsuranceService,
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [AssetController],
    providers: [
      { provide: AssetRepository, useValue: repository },
      { provide: AssetService, useValue: {} },
      { provide: InsuranceService, useValue: insurance },
      { provide: ClaimService, useValue: {} },
      { provide: IdempotencyStore, useValue: {} },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.use(recordTestContext);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const person = tokenPerson(req.get('authorization')?.replace(/^Bearer /, '') ?? '');
    upgradeContext({
      platformUserId: person?.platformUser === true && person.actorId === req.get('test-user'),
    });
    next();
  });
  app.useGlobalGuards(new RolesGuard(new Reflector()));
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
  app.useGlobalFilters(new AllExceptionsFilter(logger as never));
  await app.init();
  return app;
}

// Keep the real portal request, controller, guards and response parsing in the loop.
// Only these authenticated routes can reach the in-process HTTP fixture.
export function connectInsurancePortal(
  session: PortalSession,
  assetId: string,
  currentApp: () => INestApplication,
  hooks: {
    renewalPolicyId?: string;
    renewalPolicyIds?: readonly string[];
    beforePost?: () => Promise<void>;
    onSimulation?: (response: request.Response, key: string | null, body: unknown) => string;
    onQuote?: (response: request.Response) => void;
    onPolicies?: (response: request.Response) => void;
    onIssuance?: (response: request.Response) => void;
  },
): void {
  const assetPath = `/v1/assets/${assetId}`;
  const renewalQuote = (policyId: string): string =>
    `${assetPath}/insurance-quotes?renewalPolicyId=${encodeURIComponent(policyId)}&bindOwnership=true`;
  const renewalQuotes = new Set(hooks.renewalPolicyIds?.map(renewalQuote));
  if (hooks.renewalPolicyId) renewalQuotes.add(renewalQuote(hooks.renewalPolicyId));
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const headers = new Headers(init?.headers);
    const method = init?.method ?? 'GET';
    const post = method === 'POST' && path === `${assetPath}/insurance-simulations`;
    const quote =
      method === 'GET' &&
      (path === `${assetPath}/insurance-quotes?includeOverlap=true` || renewalQuotes.has(path));
    const list =
      method === 'GET' &&
      url.pathname === `${assetPath}/insurance-policies` &&
      (!url.search ||
        /^\?checkId=[a-f0-9-]{36}&verificationChecks=[A-Za-z0-9_-]{43}(?:\.[A-Za-z0-9_-]{43}){0,49}$/.test(
          url.search,
        ));
    const issuance =
      method === 'GET' &&
      url.pathname === `${assetPath}/insurance-policies/issuance` &&
      /^\?checkId=[a-f0-9-]{36}&issuanceCheck=[A-Za-z0-9_-]{43}$/.test(url.search);
    if (
      url.origin !== env.API_GATEWAY_URL ||
      headers.get('authorization') !== `Bearer ${session.accessToken}` ||
      !init ||
      !('cache' in init) ||
      init.cache !== 'no-store' ||
      (!post && !quote && !(list && hooks.onPolicies) && !(issuance && hooks.onIssuance))
    )
      throw new Error('Unexpected portal request');
    if (post) await hooks.beforePost?.();
    const server: Server = currentApp().getHttpServer();
    const address = server.address();
    const http = request(
      typeof address === 'string' ? `http+unix://${encodeURIComponent(address)}` : server,
    );
    const req = post ? http.post(path) : http.get(path);
    req
      .set(Object.fromEntries(headers.entries()))
      .set('test-org', session.organizationId)
      .set('test-role', session.role)
      .set('test-user', session.subject);
    if (typeof init.body === 'string') req.send(init.body);
    const response = await req;
    if (list) hooks.onPolicies?.(response);
    if (issuance) hooks.onIssuance?.(response);
    if (quote) hooks.onQuote?.(response);
    const text =
      post && hooks.onSimulation
        ? hooks.onSimulation(
            response,
            headers.get('idempotency-key'),
            JSON.parse(String(init.body)),
          )
        : response.text;
    return new Response(text, {
      status: response.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}
