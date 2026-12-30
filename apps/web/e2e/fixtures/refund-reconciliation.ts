import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { type Actor, isAdministrator, signIn } from './refund-session';
import { BUYER, STRANGER } from '../../src/test/return-fixtures';
import { test as base, type BrowserContext } from '../expect';

const createdAt = '2026-10-10T07:00:00.000Z';
const escalatedAt = '2026-10-10T09:00:00.000Z';
export const requeuedAt = '2026-10-10T11:00:00.000Z';
const reopenedAt = '2026-10-10T12:00:00.000Z';
export const payment = 'PAY-A-1';
export const otherPayment = 'PAY-A-2';
export const queuePath = '/v1/payment-intents/reconciliation/escalated';
export const detailPath = `/v1/payment-intents/${payment}/reconciliation`;
export const requeuePath = detailPath + '/requeue';
const task = {
  id: 'PRT_' + '2'.repeat(26),
  kind: 'REFUND',
  status: 'ESCALATED',
  attempts: 5,
  lastOutcome: 'private-outcome',
  escalatedAt,
};
const other = { ...task, paymentIntentId: otherPayment, id: 'PRT_' + '1'.repeat(26) };
export const expectedTask = {
  expectedTaskId: task.id,
  expectedStatus: task.status,
  expectedEscalatedAt: escalatedAt,
};
const detail = {
  ...task,
  createdAt,
  nextAttemptAt: escalatedAt,
  resolution: null,
  resolvedBy: null,
  doneAt: null,
};
const receipt = {
  ...detail,
  status: 'PENDING',
  attempts: 0,
  lastOutcome: 'REQUEUED',
  nextAttemptAt: requeuedAt,
};
const rejected = {
  id: 'PRR_' + '1'.repeat(26),
  paymentIntentId: payment,
  taskId: task.id,
  status: 'REJECTED',
  providerOutcome: 'NOT_REACHED',
  reason: 'private-proposal',
  evidenceReference: 'private-evidence',
  fourEyes: true,
  proposedBy: 'private-proposer',
  proposedAt: '2026-10-10T10:00:00.000Z',
  decidedBy: 'private-reviewer',
  decidedAt: '2026-10-10T10:15:00.000Z',
  decisionReason: 'private-decision',
};
const wallet = {
  id: 'WLT_' + '1'.repeat(26),
  organizationId: BUYER,
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: '0',
  pendingBalanceMinor: '0',
  availableBalanceMinor: '0',
  createdAt,
  updatedAt: createdAt,
};
const empty = { items: [], hasMore: false, nextCursor: null };
export const walletPath = '/v1/wallets/me';
export const paymentPath = `/v1/payment-intents/${payment}`;
export const amountMinor = '9007199254740993';
export const remainingMinor = '42017';
export const creditId = 'TXN-A';
const captured = {
  id: payment,
  walletId: wallet.id,
  organizationId: BUYER,
  amountMinor,
  currency: wallet.currency,
  createdAt,
  capturedAt: createdAt,
  transactionId: creditId,
  simulated: true,
  provider: 'mock',
  providerReference: 'private-reference',
  status: 'CAPTURED',
  failureReason: 'REFUND_UNKNOWN',
  refundedAt: null,
};
export const creditPath = `/v1/transactions/${captured.transactionId}`;
const credit = {
  id: captured.transactionId,
  organizationId: BUYER,
  counterpartyOrganizationId: null,
  transactionType: 'WALLET_TOP_UP',
  businessLine: null,
  status: 'SETTLED',
  grossAmountMinor: amountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: amountMinor,
  currency: wallet.currency,
  occurredAt: createdAt,
  sourceType: 'PAYMENT_INTENT',
  sourceReference: payment,
  disputedAt: null,
  disputeReason: null,
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  settledAt: createdAt,
  failureReason: null,
  createdAt,
  settlement: null,
  createdBy: 'private-actor',
};
// Keep the journal and payment fixed when testing the original posting.
// The two amounts would compare equal if converted to a JavaScript number.
const shortAmount = (BigInt(amountMinor) - 1n).toString();
const credits = {
  matching: credit,
  denied: { ...credit, message: 'private-denial' },
  foreign: { ...credit, organizationId: STRANGER },
  differentPayment: { ...credit, sourceReference: otherPayment },
  shortByOneRial: { ...credit, grossAmountMinor: shortAmount, netAmountMinor: shortAmount },
};
// ADR-064 separates provider confirmation from the ledger reversal. These are
// pinned gateway reads, not a local implementation of a payment processor.
export const refundJournalPostedAt = '2026-10-10T11:04:00.000Z';
const refundedAt = '2026-10-10T11:05:00.000Z';
const refunded = { ...captured, status: 'REFUNDED', failureReason: null, refundedAt };
const closedCase = {
  ...receipt,
  status: 'DONE',
  resolution: 'REFUNDED',
  resolvedBy: 'private-resolver',
  doneAt: refundedAt,
};
const snapshots = {
  delayed: captured,
  unknown: captured,
  unknownWithoutCredit: captured,
  reversing: { ...captured, failureReason: 'REFUNDED_NOT_REVERSED' },
  refunded,
  refundedWithoutJournal: refunded,
  refundedWithoutPostingTime: refunded,
  refundedDelayed: refunded,
  denied: captured,
};
export interface Portal {
  origin: string;
  reads: string[];
  paymentReads: string[];
  pinPayment(snapshot: keyof typeof snapshots): void;
  pinCredit(snapshot: keyof typeof credits): void;
  writes: { path: string; key: string | undefined; body: unknown }[];
  committed: ReadonlyMap<string, string>;
  removeSelected(): void;
  reopen(): void;
  signIn(actor: Actor): Promise<string>;
}

async function serve(
  context: BrowserContext,
  provide: (portal: Portal) => Promise<void>,
): Promise<void> {
  const secret = randomBytes(32).toString('hex');
  const reads: Portal['reads'] = [];
  const paymentReads: string[] = [];
  let snapshot: keyof typeof snapshots | undefined;
  let creditSnapshot: keyof typeof credits = 'matching';
  const writes: Portal['writes'] = [];
  const committed = new Map<string, string>();
  let phase: 'original' | 'absent' | 'reopened' = 'original';
  const gateway = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const reply = (data: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    };
    const admin = isAdministrator(req.headers['x-organization-id'], req.headers.authorization);
    if (req.method !== 'GET') {
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) raw += chunk;
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const header = req.headers['idempotency-key'];
      const key = typeof header === 'string' ? header : undefined;
      writes.push({ path, key, body });
      if (!admin) return reply({}, 403);
      if (
        req.method !== 'POST' ||
        path !== requeuePath ||
        !key ||
        !body ||
        typeof body !== 'object' ||
        !('expectedTaskId' in body) ||
        body.expectedTaskId !== expectedTask.expectedTaskId ||
        !('expectedStatus' in body) ||
        body.expectedStatus !== expectedTask.expectedStatus ||
        !('expectedEscalatedAt' in body) ||
        body.expectedEscalatedAt !== expectedTask.expectedEscalatedAt ||
        !('reason' in body) ||
        typeof body.reason !== 'string'
      )
        return reply({}, 400);
      // The write commits before the response is lost. Subsequent reads see that commit.
      if (!committed.has(key)) {
        committed.set(key, body.reason);
        phase = 'absent';
        return reply({}, 504);
      }
      if (committed.get(key) !== body.reason) return reply({}, 409);
      return reply(receipt);
    }
    if (path.includes('/reconciliation')) reads.push(path);
    if (path === walletPath || /^\/v1\/(?:payment-intents|transactions)\/[^/]+$/.test(path))
      paymentReads.push(path);
    if (!admin) return reply({}, 403);
    const current = phase === 'reopened' ? reopenedAt : escalatedAt;
    if (snapshot) {
      const intent = snapshots[snapshot];
      const reversed = intent.status === 'REFUNDED';
      switch (path) {
        case walletPath:
          if (snapshot === 'denied') return reply(wallet);
          return reply({
            ...wallet,
            ledgerBalanceMinor: reversed
              ? remainingMinor
              : (BigInt(remainingMinor) + BigInt(amountMinor)).toString(),
            pendingBalanceMinor: reversed ? '0' : amountMinor,
            availableBalanceMinor: remainingMinor,
            updatedAt: reversed ? refundedAt : createdAt,
          });
        case '/v1/payment-intents':
          return reply({ items: snapshot === 'denied' ? [] : [intent] });
        case paymentPath:
          if (snapshot === 'delayed' || snapshot === 'refundedDelayed') return reply({}, 504);
          if (snapshot === 'denied') return reply({ ...intent, message: 'private-denial' }, 403);
          // Only the detail route supplies independent journal evidence.
          if (snapshot === 'unknownWithoutCredit') return reply(intent);
          if (snapshot === 'refunded')
            return reply({
              ...intent,
              creditJournal: 'POSTED',
              refundJournal: 'POSTED',
              refundJournalPostedAt,
            });
          if (snapshot === 'refundedWithoutPostingTime')
            return reply({ ...intent, creditJournal: 'POSTED', refundJournal: 'POSTED' });
          return reply({ ...intent, creditJournal: 'POSTED' });
        case creditPath:
          return reply(credits[creditSnapshot], creditSnapshot === 'denied' ? 403 : 200);
      }
    }
    switch (path) {
      case walletPath:
        return reply(wallet);
      case `/v1/wallets/${wallet.id}/holds`:
      case '/v1/payment-intents':
      case '/v1/transactions':
        return reply(empty);
      case '/v1/wallets/provider':
        return reply({ provider: 'mock', simulated: true });
      case '/v1/wallets/provider/disclosure':
        return reply({ simulated: true });
      case queuePath:
        return reply({
          ...empty,
          items:
            phase === 'absent'
              ? [other]
              : [{ ...task, paymentIntentId: payment, escalatedAt: current }, other],
        });
      case detailPath: {
        // Case closure is observable even when the payment lacks a posted journal.
        const intent = snapshot && snapshots[snapshot];
        const requeued = intent?.status === 'REFUNDED' ? closedCase : receipt;
        return reply({
          paymentIntentId: payment,
          failureReason: intent ? intent.failureReason : 'private-failure',
          task:
            phase === 'absent'
              ? requeued
              : { ...detail, escalatedAt: current, nextAttemptAt: current },
          resolutions: [rejected],
          requeues:
            phase === 'original'
              ? []
              : Array.from(committed.values(), (reason, index) => ({
                  id: 'PRQ_' + String(index + 1).padStart(26, '0'),
                  taskId: task.id,
                  reason,
                  requestedBy: 'private-requester',
                  createdAt: requeuedAt,
                })),
        });
      }
      default:
        return reply({}, 404);
    }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const address = gateway.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const api = `http://127.0.0.1:${address.port}`;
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
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'refund-fixture',
        modules: ['procurement', 'parts', 'rfq', 'inventory'],
      }),
    },
  });
  try {
    const output = child.stdio[3];
    if (!(output instanceof Readable)) throw new Error('Missing portal channel');
    const channel = createInterface({ input: output });
    const [origin] = await Promise.race([
      once(channel, 'line'),
      once(child, 'exit').then(() => {
        throw new Error('Refund portal stopped during startup');
      }),
    ]);
    channel.close();
    if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
      throw new Error('Invalid portal origin');
    await provide({
      origin,
      reads,
      paymentReads,
      pinPayment(next) {
        if (
          (next === 'reversing' || snapshots[next].status === 'REFUNDED') &&
          (phase !== 'absent' || committed.size !== 1)
        )
          throw new Error('Expected one committed requeue before reconciliation');
        snapshot = next;
      },
      pinCredit(next) {
        creditSnapshot = next;
      },
      writes,
      committed,
      removeSelected() {
        phase = 'absent';
      },
      reopen() {
        phase = 'reopened';
      },
      signIn: (actor) => signIn(context, origin, secret, actor),
    });
  } finally {
    if (child.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}

export const test = base.extend<{ portal: Portal }>({
  portal: async ({ context }, provide) => serve(context, provide),
});
