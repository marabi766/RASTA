import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { INSURANCE_FIXTURE_DAYS } from '@rasta/contracts/dist/common/insurance-quotes';
import { BUYER, STRANGER } from '../../src/test/return-fixtures';
import type { BrowserContext } from '../expect';
import { customer, isCustomer, replayAsStranger, userId } from './province-insurance-session';
import { signInMember } from './settlement-session';

type Lookup = 'NEW_SALE_STATUS' | 'RENEWAL_STATUS';

const assetId = 'AST-TEST-1';
const path = '/assets/' + assetId;
const api = '/v1' + path + '/';
const policyId = 'INS-TEST-1';
export const policyNumber = 'POL-TEST-417';
export const evidencePolicyNumber = 'POL-TEST-552';
export const insurerName = 'بیمه نمونه';
export const ownerName = 'سازمان مالک نمونه';
export const strangerName = 'سازمان دوم نمونه';
const daysUntilExpiry = 5;
const offers = {
  sampleA: {
    status: 'AVAILABLE',
    currency: 'IRR',
    premiumMinor: '500000',
    deductibleMinor: '35000',
  },
  sampleB: {
    status: 'AVAILABLE',
    currency: 'IRR',
    premiumMinor: '510000',
    deductibleMinor: '25000',
  },
};

// An independently verified posting supplied by the rewards contract. Simulation
// receipts never create postings, and a revocation offsets the same issuance once.
export class VerifiedIssuanceFixture {
  readonly issuanceId = 'private-verified-issuance-417';
  readonly originalPoints = 12_345;
  private revoked = false;

  revoke(): void {
    this.revoked = true;
  }

  get compensationPoints(): number {
    return this.revoked ? -this.originalPoints : 0;
  }
}

function issuanceHistory(award?: VerifiedIssuanceFixture) {
  const { originalPoints = 0, compensationPoints = 0 } = award ?? {};
  const remainingPoints = originalPoints + compensationPoints;
  return {
    source: 'FIXTURE',
    history: award
      ? [{ issuanceId: award.issuanceId, originalPoints, compensationPoints, remainingPoints }]
      : [],
    summary: {
      originalPoints: String(originalPoints),
      compensationPoints: String(compensationPoints),
      remainingPoints: String(remainingPoints),
    },
  };
}

export interface PolicyHistoryFixture {
  period: 'sale' | 'renewal';
  comparison: 'UNAVAILABLE' | 'MATCH';
  issuance: 'ABSENT' | 'ISSUED' | 'REVOKED' | 'FORBIDDEN';
}

interface InsuranceScenario {
  unavailableSaleSibling?: boolean;
  confirmation?: 'DELIVER' | 'LOST';
  verified?: VerifiedIssuanceFixture;
  history?: PolicyHistoryFixture;
}

function contract({
  verified,
  confirmation = 'LOST',
  history,
  unavailableSaleSibling,
}: InsuranceScenario) {
  const today = new Date();
  function midnight(offset: number): string {
    const date = new Date(today);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString();
  }
  function windowAt(start: number) {
    return {
      coverage: 'THIRD_PARTY',
      validFrom: midnight(start),
      validTo: midnight(start + INSURANCE_FIXTURE_DAYS),
    };
  }
  const current = {
    policyNumber,
    insurerName,
    validTo: midnight(daysUntilExpiry),
    daysUntilExpiry,
    premiumMinor: '420000',
  };
  const ownershipBinding = randomBytes(32).toString('base64url');
  const sale = {
    source: 'FIXTURE',
    window: windowAt(1),
    offers: structuredClone(offers),
    coverageOverlap: true,
    saleBindings: {
      sampleA: randomBytes(32).toString('base64url'),
      sampleB: randomBytes(32).toString('base64url'),
    },
  };
  const renewal = {
    source: 'FIXTURE',
    window: windowAt(daysUntilExpiry),
    offers: structuredClone(offers),
    ownershipBinding,
  };
  function raisePremiumByOneRial(period: PolicyHistoryFixture['period']): void {
    const selected = period === 'sale' ? sale.offers.sampleB : renewal.offers.sampleA;
    selected.premiumMinor = (BigInt(selected.premiumMinor) + 1n).toString();
  }
  const sourcePolicy = {
    id: policyId,
    organizationId: BUYER,
    assetId,
    ...windowAt(daysUntilExpiry - INSURANCE_FIXTURE_DAYS),
    ...current,
    insuredValueMinor: null,
    status: 'ACTIVE',
    renewalEligible: true,
  };
  // Only the independent policy read can supply evidence. Simulation never writes history.
  function readPolicies(res: ServerResponse): void {
    if (!history) return respond(res, 200, [sourcePolicy]);
    if (history.issuance === 'FORBIDDEN') return respond(res, 403, { code: 'FORBIDDEN' });
    const verification = { source: 'FIXTURE', result: history.comparison, live: 'UNCONFIRMED' };
    const source = { ...sourcePolicy, verification };
    if (history.issuance === 'ABSENT') return respond(res, 200, [source]);
    const start = history.period === 'sale' ? 1 : daysUntilExpiry;
    const match = {
      ...sourcePolicy,
      ...windowAt(start),
      id: 'INS-TEST-2',
      policyNumber: evidencePolicyNumber,
      insurerName: 'بیمهٔ مستقل نمونه',
      premiumMinor: '630000',
      daysUntilExpiry: start + INSURANCE_FIXTURE_DAYS,
      renewalEligible: false,
    };
    const issuance = {
      source: 'OFFLINE',
      assetId,
      policyId: match.id,
      status: history.issuance,
      verified: true,
      simulated: false,
    };
    return respond(res, 200, [
      source,
      { ...match, verification: { ...verification, result: 'UNAVAILABLE' }, issuance },
      // Same dates, without a verification record for the current owner.
      { ...match, id: 'INS-TEST-3', policyNumber: 'POL-TEST-553' },
    ]);
  }
  const reads = new Map<string, unknown>([
    [
      'dossier',
      {
        asset: {
          id: assetId,
          organizationId: BUYER,
          name: 'لودر نمونه',
          type: 'LOADER',
          status: 'ACTIVE',
          version: 1,
        },
        compliance: {
          operable: false,
          blockers: ['The most recent technical inspection failed'],
          activeInsurance: current,
        },
        costs: { maintenanceMinor: '0', partsAndOrdersMinor: '0', totalMinor: '0', entryCount: 0 },
        documents: [],
        recentActivity: [],
      },
    ],
    ['insurance-claims', []],
    ['inspections', []],
    ['insurance-quotes?includeOverlap=true', sale],
    ['insurance-quotes?renewalPolicyId=' + policyId + '&bindOwnership=true', renewal],
  ]);
  const receipts = new Map<string, { reference: string; operation: string }>();
  const lookups = new Map<Lookup, { key: string; body: unknown }>();
  const policyRefreshes = new Set<string>();
  const evidence = {
    calls: [] as string[],
    denied: [] as string[],
    historyReads: 0,
    quoteReads: 0,
    refusalLookups: 0,
    issued: [] as string[],
    originals: [] as string[],
    resolved: [] as string[],
    rewardReads: 0,
    issuanceReads: 0,
    stranger: { rewardReads: 0, issuanceReads: 0 },
  };

  // Match the exact reviewed terms for each call. A status lookup cannot mint a receipt.
  function simulate(req: IncomingMessage, res: ServerResponse, body: unknown): void {
    const key = req.headers['idempotency-key'];
    const token = req.headers.authorization?.split(' ')[1];
    if (typeof key === 'string' && key && token) {
      for (const renew of [false, true]) {
        const sample = renew ? 'sampleA' : 'sampleB';
        const { window, offers: quoted } = renew ? renewal : sale;
        const offer = quoted[sample];
        const terms = {
          // Only a sale carries the overlap the buyer reviewed. Check it on confirmation and recovery.
          selection: {
            kind: 'REVIEWED',
            sample,
            window,
            offer,
            ...(!renew && sale.coverageOverlap && { coverageOverlap: true }),
            ...(!renew && { adapterBinding: sale.saleBindings[sample] }),
          },
          receipt: 'BOUND_V1',
          ...(renew && { renewalPolicyId: policyId, ownershipBinding }),
        };
        const operation = renew ? 'RENEWAL_SIMULATION' : 'NEW_SALE';
        const status = renew ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
        let saved = receipts.get(key);
        // Only the bound status check for a new sale may request a terminal refusal.
        // A receipt replay does not need this field. Never accept it on a dispatch.
        const refusalLookup =
          !renew &&
          isDeepStrictEqual(body, {
            ...terms,
            operation: status,
            includeRefusal: true,
          });
        if (isDeepStrictEqual(body, { ...terms, ...(renew && { operation }) })) {
          evidence.calls.push(operation);
          if (saved) return respond(res, 409);
          const reference = 'SIM-' + randomUUID();
          saved = { operation, reference };
          receipts.set(key, saved);
          evidence.originals.push(reference);
          evidence.issued.push(operation);
          // The simulated issuance survives the transport loss. No policy or payment is created.
          if (confirmation === 'LOST') {
            res.destroy();
            return;
          }
        } else if (
          saved?.operation === operation &&
          (refusalLookup || isDeepStrictEqual(body, { ...terms, operation: status }))
        ) {
          evidence.calls.push(status);
          if (refusalLookup) evidence.refusalLookups++;
          evidence.resolved.push(saved.reference);
          lookups.set(status, { key, body });
        } else {
          continue;
        }
        const receiptProof = createHmac('sha256', token)
          .update(
            JSON.stringify([
              'rasta:insurance-simulation:v1',
              BUYER,
              assetId,
              key,
              saved.reference,
              sample,
              window.coverage,
              window.validFrom,
              window.validTo,
              offer.currency,
              offer.premiumMinor,
              offer.deductibleMinor,
              ...(!renew && sale.coverageOverlap ? [true] : []),
              ...(renew ? [policyId, ownershipBinding] : [sale.saleBindings[sample]]),
            ]),
          )
          .digest('base64url');
        return respond(res, 200, {
          status: 'SIMULATED',
          reference: saved.reference,
          receiptProof,
        });
      }
    }
    evidence.calls.push('invalid simulation');
    respond(res, 400);
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const org = req.headers['x-organization-id'];
    if ((org !== BUYER && org !== STRANGER) || !isCustomer(org, req.headers.authorization)) {
      evidence.calls.push('invalid session');
      return respond(res, 401);
    }
    if (
      req.method !== 'GET' &&
      (req.method !== 'POST' || req.url !== api + 'insurance-simulations')
    ) {
      evidence.calls.push('unexpected mutation');
      return respond(res, 405);
    }
    if (req.url === '/v1/organizations/' + org) {
      return respond(res, 200, {
        id: org,
        name: org === BUYER ? ownerName : strangerName,
        type: 'COMPANY',
        status: 'ACTIVE',
        createdAt: midnight(-1),
        updatedAt: midnight(-1),
      });
    }
    const rewardEvidence = org === BUYER ? evidence : evidence.stranger;
    if (req.url === '/v1/rewards/me') {
      rewardEvidence.rewardReads++;
      return respond(res, 200, {
        balance: { organizationId: org, userId, totalPoints: 0, lifetimeCreditMinor: '0' },
        rewards: [],
      });
    }
    if (req.url === '/v1/rewards/me/issuance?limit=25&sortDir=desc') {
      rewardEvidence.issuanceReads++;
      return respond(res, 200, issuanceHistory(org === BUYER ? verified : undefined));
    }
    if (!req.url?.startsWith(api)) return respond(res, 404);
    const resource = req.url.slice(api.length);
    if (org !== BUYER) {
      evidence.denied.push(resource);
      return respond(res, 404);
    }
    if (req.method === 'GET') {
      if (resource === 'insurance-policies' || resource.startsWith('insurance-policies?')) {
        // A refresh is distinct from the plain dossier read. Only the two opaque
        // query fields for one fresh comparison may accompany this fixture.
        if (resource.includes('?')) {
          const params = new URLSearchParams(resource.slice(resource.indexOf('?') + 1));
          const check = params.get('checkId') ?? '';
          const checks = params.get('verificationChecks') ?? '';
          if (
            params.size !== 2 ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(check) ||
            !/^[A-Za-z0-9_-]{43}$/.test(checks) ||
            policyRefreshes.has(check)
          ) {
            return respond(res, 400);
          }
          policyRefreshes.add(check);
        }
        evidence.historyReads++;
        return readPolicies(res);
      }
      const data = reads.get(resource);
      if (data === sale || data === renewal) evidence.quoteReads++;
      if (data === sale && unavailableSaleSibling) {
        return respond(res, 200, {
          ...sale,
          offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: sale.offers.sampleB },
        });
      }
      return respond(res, data === undefined ? 404 : 200, data);
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        evidence.calls.push('invalid JSON');
        return respond(res, 400);
      }
      simulate(req, res, body);
    });
  }
  // Replay only requests already accepted for the customer, changing the tenant authority.
  async function foreignLookup(origin: string, operation: Lookup): Promise<Response> {
    const lookup = lookups.get(operation);
    if (!lookup) throw new Error('Missing successful status lookup');
    return replayAsStranger(origin + api + 'insurance-simulations', lookup);
  }
  return { evidence, handle, foreignLookup, raisePremiumByOneRial };
}

function respond(res: ServerResponse, status: number, body: unknown = { code: 'NOT_FOUND' }): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export function buildId(): string {
  return readFileSync(resolve(__dirname, '../../.next/BUILD_ID'), 'utf8').trim();
}

interface InsurancePortal {
  url: string;
  evidence: ReturnType<typeof contract>['evidence'];
  raisePremiumByOneRial: ReturnType<typeof contract>['raisePremiumByOneRial'];
  switchTenant: (target?: BrowserContext) => Promise<void>;
  foreignLookup: (operation: Lookup) => Promise<Response>;
}

export async function withInsurancePortal(
  context: BrowserContext,
  run: (portal: InsurancePortal) => Promise<void>,
  scenario: InsuranceScenario = {},
): Promise<void> {
  const { handle, evidence, foreignLookup, raisePremiumByOneRial } = contract(scenario);
  const gateway = createServer(handle);
  const secret = randomBytes(32).toString('hex');
  let child: ChildProcess | undefined;
  try {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const origin = 'http://127.0.0.1:' + address.port;
    child = fork(resolve(__dirname, 'settlement-portal.mjs'), [], {
      cwd: resolve(__dirname, '../..'),
      execArgv: [],
      stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'ipc'],
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        WEB_COOKIE_SECURE: 'false',
        WEB_REDIS_URL: 'redis://127.0.0.1:1',
        WEB_SESSION_SECRET: secret,
        OIDC_CLIENT_ID: 'rasta-web',
        OIDC_ISSUER_URL: origin,
        API_GATEWAY_URL: origin,
        RASTA_PROVINCE_PROFILE: JSON.stringify({
          provinceId: 'insurance-fixture',
          modules: ['parts', 'insurance', 'rewards'],
        }),
      },
    });
    const output = child.stdio[3];
    if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
    const channel = createInterface({ input: output });
    const [url] = await Promise.race([
      once(channel, 'line'),
      once(child, 'exit').then(() => {
        throw new Error('Insurance portal exited during startup');
      }),
    ]);
    channel.close();
    if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
      throw new Error('Invalid portal origin');
    await signInMember(context, url, secret, customer(BUYER));
    await run({
      url: url + path,
      evidence,
      raisePremiumByOneRial,
      switchTenant: (target = context) => signInMember(target, url, secret, customer(STRANGER)),
      foreignLookup: (operation) => foreignLookup(origin, operation),
    });
  } finally {
    if (child?.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}
