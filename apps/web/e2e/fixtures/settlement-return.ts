import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import { isFixtureSession, signIn } from './settlement-session';
import type { Transaction } from '../../src/server/transactions';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  RETURN_ID,
  type STRANGER,
  SUPPLIER,
} from '../../src/test/return-fixtures';
import type { BrowserContext } from '../expect';

const payment = {
  transactionId: 'TXN-1',
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  currency: 'IRR',
  grossAmountMinor: COMPLETED_ORDER.totalAmountMinor,
};
export const settlement = {
  ...payment,
  id: 'STL_' + 'B'.repeat(26),
  journalId: 'JRN-1',
  commissionAmountMinor: '0',
  netAmountMinor: payment.grossAmountMinor,
  settledAt: '2026-10-03T09:00:00.000Z',
};
const resolvedAt = '2026-10-12T08:00:00.000Z';
const resolved = { status: 'RESOLVED', resolvedAt };
export const detailPath = `/settlements/${settlement.id}`;
export const settlementPath = '/v1' + detailPath;
export const transactionPath = `/v1/transactions/${settlement.transactionId}`;
const requestPath = `/v1/returns/${RETURN_ID}`;
const orderPath = `/v1/orders/${COMPLETED_ORDER.id}`;
const shipmentPath = `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`;
const reversalPath = `${settlementPath}/returns/${RETURN_ID}`;
export const evidencePaths = [requestPath, orderPath, shipmentPath, reversalPath];

type Evidence = 'PENDING' | 'MISMATCH' | 'APPLIED';

function payerResponse(path: string, evidence: Evidence): unknown {
  switch (path) {
    case '/v1/transactions?limit=20&status=SETTLED&transactionType=MARKETPLACE_ORDER&cursor=TXN-2':
      return {
        items: [payerResponse(transactionPath, evidence)],
        nextCursor: null,
        hasMore: false,
      };
    case settlementPath:
      return settlement;
    case transactionPath:
      return {
        id: settlement.transactionId,
        organizationId: settlement.payerOrganizationId,
        counterpartyOrganizationId: settlement.payeeOrganizationId,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        status: evidence === 'APPLIED' ? 'PARTIALLY_REVERSED' : 'SETTLED',
        currency: settlement.currency,
        grossAmountMinor: settlement.grossAmountMinor,
        commissionAmountMinor: settlement.commissionAmountMinor,
        netAmountMinor: settlement.netAmountMinor,
        sourceType: 'ORDER',
        sourceReference: COMPLETED_ORDER.id,
        occurredAt: COMPLETED_ORDER.createdAt,
        createdAt: COMPLETED_ORDER.createdAt,
        disputedAt: null,
        disputeId: null,
        disputeReason: null,
        resolvedDisputeId: null,
        disputeResolvedAt: null,
        disputeResolution: null,
        failureReason: null,
        settledAt: settlement.settledAt,
        settlement: { id: settlement.id, settledAt: settlement.settledAt },
      } satisfies Transaction;
    case requestPath:
      return { ...AUTHORIZED, ...resolved, returnShipmentId: INSPECTED_SHIPMENT.id };
    case orderPath:
      return {
        ...COMPLETED_ORDER,
        economicTransactionId: payment.transactionId,
        economicSettlementId: settlement.id,
      };
    case shipmentPath:
      return {
        items: [
          {
            ...INSPECTED_SHIPMENT,
            ...resolved,
            lines: INSPECTED_SHIPMENT.lines.map((line) => ({ ...line, receivedQuantity: 1 })),
            dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 1 }],
          },
        ],
      };
    case reversalPath:
      return {
        ...payment,
        transactionId: evidence === 'MISMATCH' ? 'TXN-2' : payment.transactionId,
        orderId: COMPLETED_ORDER.id,
        settlementId: settlement.id,
        returnRequestId: RETURN_ID,
        simulated: true,
        outcome:
          evidence === 'PENDING'
            ? { status: 'PENDING' }
            : { status: 'APPLIED', grossMinor: '8900000' },
      };
    default:
      return undefined;
  }
}

interface SettlementPortal {
  origin: string;
  withoutParts: string;
  signIn(org: typeof BUYER | typeof STRANGER): Promise<void>;
  setEvidence(value: Evidence): void;
  takeRequests(): string[];
}

// Only the read gateway is substituted. Both deployments must accept the same
// cookie and signed lookup so an invalid session cannot mask a missing gate.
export async function withSettlementPortal(
  context: BrowserContext,
  run: (portal: SettlementPortal) => Promise<void>,
): Promise<void> {
  const secret = randomBytes(32).toString('hex');
  const requests: string[] = [];
  let evidence: Evidence = 'PENDING';
  const gateway = createServer((req, res) => {
    const path = req.url ?? '';
    const org = req.headers['x-organization-id'];
    const authenticated = isFixtureSession(org, req.headers.authorization);
    let body: unknown;
    if (req.method !== 'GET' || !authenticated) {
      requests.push('unexpected request');
    } else if (!path.startsWith('/v1/organizations/')) {
      // Ignore the shell's tenant label. Count even unknown paths to catch extra reads.
      requests.push(path);
      if (path.startsWith('/v1/settlements?')) {
        const paid = new URLSearchParams(path.split('?')[1]).get('incoming') === 'false';
        body = { items: org === BUYER && paid ? [settlement] : [] };
      } else if (org === BUYER) {
        body = payerResponse(path, evidence);
      }
    }
    res
      .writeHead(body ? 200 : 404, { 'content-type': 'application/json' })
      .end(JSON.stringify(body ?? { code: 'NOT_FOUND' }));
  });
  const children: ChildProcess[] = [];
  async function launch(parts: boolean): Promise<string> {
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const api = `http://127.0.0.1:${address.port}`;
    const modules = ['procurement', 'rfq', 'inventory'];
    if (parts) modules.push('parts', 'return-shipments');
    const child = fork(resolve(__dirname, 'settlement-portal.mjs'), [], {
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
        OIDC_ISSUER_URL: api,
        API_GATEWAY_URL: api,
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'settlement-fixture', modules }),
      },
    });
    children.push(child);
    const output = child.stdio[3];
    if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
    const channel = createInterface({ input: output });
    const [url] = await Promise.race([
      once(channel, 'line'),
      once(child, 'exit').then(() => {
        throw new Error('Settlement fixture stopped during startup');
      }),
    ]);
    channel.close();
    if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
      throw new Error('Invalid portal origin');
    return url;
  }
  try {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const origin = await launch(true);
    const withoutParts = await launch(false);
    await run({
      origin,
      withoutParts,
      setEvidence(value) {
        evidence = value;
      },
      takeRequests: () => requests.splice(0),
      signIn: (org) => signIn(context, origin, secret, org),
    });
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}
