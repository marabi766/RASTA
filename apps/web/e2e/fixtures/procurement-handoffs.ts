import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { guardedFetch } from '@rasta/testing';
import { actingAccessToken } from '../../src/test/session-token';
import { taggedReceipt } from '../../src/test/procurement/quotation-receipt';
import type { Request } from '../expect';

const LOCAL_REQUEST_TIMEOUT_MS = 6500;

// A replay of the actual Server Action keeps the signed baseline, CSRF field
// and submission id. Never forward the browser's session to another origin.
export async function replayFinalization(sent: Request, origin: string): Promise<Response> {
  const url = new URL(sent.url());
  if (url.origin !== origin || url.hostname !== '127.0.0.1' || sent.method() !== 'POST')
    throw new Error('Expected the local portal action');
  const body = sent.postDataBuffer();
  const headers = await sent.allHeaders();
  const action = headers['next-action'];
  const type = headers['content-type'];
  const cookie = headers.cookie;
  if (!body || !action || !type || !cookie) throw new Error('Missing evaluation submission');
  return guardedFetch(url.href, {
    method: 'POST',
    headers: {
      origin,
      cookie,
      'content-type': type,
      'next-action': action,
      accept: 'text/x-component',
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(LOCAL_REQUEST_TIMEOUT_MS),
  });
}

const members = {
  requester: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
  invited: ['ORG-B', 'SUPPLIER', 'USR-APITEST-12345678'],
  withdrawing: ['ORG-E', 'SUPPLIER', 'USR-APITEST-12345681'],
  approver: ['ORG-C', 'UNION_ADMIN', 'USR-APITEST-12345679'],
  // Keep the subject and role constant when changing the active organization.
  foreignApprover: ['ORG-F', 'UNION_ADMIN', 'USR-APITEST-12345679'],
  foreignBuyer: ['ORG-G', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
  // Can read the buyer RFQ, but the union role excludes approval history.
  restrictedBuyer: ['ORG-A', ['PROCUREMENT_USER', 'UNION_ADMIN'], 'USR-APITEST-12345682'],
} as const;
type Actor = keyof typeof members;

const organizationId = members.requester[0];
const supplierOrganizationId = members.invited[0];
const aggregationId = 'AGG-1';
const productId = 'PRD_01J00000000000000000000001';
// The portal uses its own clock to issue short-lived forms in a published RFQ.
const now = Date.now();
function instant(hours: number): string {
  return new Date(now + hours * 60 * 60 * 1000).toISOString();
}
const openedAt = instant(-6);
const closesAt = instant(-4);
const receivedAt = instant(-1);
const quotationClosingAt = instant(1);
const rfqId = 'RFQ_01H00000000000000000000000';
const rfq = '/v1/rfqs/' + rfqId;
const quotation = 'invited PUT ' + rfq + '/quotations/mine';
const withdrawal = 'withdrawing POST ' + rfq + '/quotations/mine/withdraw';
const revision = 'withdrawing PUT ' + rfq + '/quotations/mine';
const openingRequest = 'requester POST ' + rfq + '/open-quotations';
const finalize = 'requester POST ' + rfq + '/evaluate';
const purchaseOrder = rfq + '/purchase-order';
const preview = 'requester POST ' + purchaseOrder + '/approval-preview';
const quotationId = 'QOT_02H00000000000000000000000';
const approvalId = 'POA_03H00000000000000000000000';
const inbox = '/v1/purchase-order-approvals';
const stepPath = inbox + '/' + approvalId;
const purchaseOrderId = 'PO_04H00000000000000000000000';
const answer = 'پاسخ محرمانه به معیار کیفیت';
const reason = 'کیفیت کالا با نیاز تجمیعی مطابقت دارد';
const receipt = 'b'.repeat(64);
const terms = {
  rfqId,
  rfqVersion: 4,
  quotationId,
  revision: 1,
  supplierOrganizationId,
  quantity: 3,
  unitPriceMinor: '3002399751580331',
  amountMinor: '9007199254740993',
};
// The cheaper bid arrived first, but scored lower on the configured quality criterion.
const alternative = {
  receivedAt: instant(-2),
  quotationId: 'QOT_01H00000000000000000000000',
  supplierOrganizationId: 'ORG-D',
  status: 'SUBMITTED',
  content: {
    unitPriceMinor: '2500000',
    answers: [{ criterionCode: 'QUALITY', answer: 'پاسخ محرمانه دیگر' }],
  },
};
const withdrawingBid = {
  receivedAt: instant(-1.5),
  quotationId: 'QOT_05H00000000000000000000000',
  supplierOrganizationId: members.withdrawing[0],
  status: 'SUBMITTED',
  content: {
    unitPriceMinor: '1345678',
    answers: [{ criterionCode: 'QUALITY', answer: 'پاسخ محرمانه پیشنهاد پس‌گرفته‌شده' }],
  },
};
const withdrawingReceipt = {
  quotationId: withdrawingBid.quotationId,
  rfqId,
  revision: 2,
  receivedAt: withdrawingBid.receivedAt,
  contentCommitment: 'c'.repeat(64),
  receipt: 'd'.repeat(64),
};
const changedUnitPrice = BigInt(terms.unitPriceMinor) + 1n;
const repriced = {
  ...terms,
  unitPriceMinor: changedUnitPrice.toString(),
  amountMinor: (changedUnitPrice * BigInt(terms.quantity)).toString(),
};
const steps = [
  {
    stepOrder: 1,
    authorityOrganizationId: members.approver[0],
    role: members.approver[1],
    label: 'تأیید مستقل خرید',
  },
];
const pending = { status: 'PENDING', currentStepOrder: 1, steps, terms };
const rejected = { ...pending, status: 'REJECTED', currentStepOrder: null };
const issued = {
  status: 'APPROVED',
  currentStepOrder: null,
  steps,
  terms,
  receipt: {
    purchaseOrderId,
    approvalRequestId: approvalId,
    issuedAt: instant(2),
  },
};
const detail = {
  approvalId,
  currentStepOrder: pending.currentStepOrder,
  terms: {
    ...terms,
    organizationId,
    rank: 1,
    tied: false,
    matrixDigest: 'a'.repeat(64),
    justification: reason,
  },
};
type Reply = { status: number; data?: unknown } | 'disconnect';
const missing = { status: 404, data: { code: 'NOT_FOUND' } };
const conflict = { status: 409, data: { code: 'IDEMPOTENCY_KEY_REUSED' } };

const versions = { PUBLISHED: 1, CLOSED: 2, EVALUATING: 3, EVALUATED: 4, AWARDED: 5 };
type Status = keyof typeof versions;

// Portal writes stay closed. Only the isolated final-step contract below can
// close a pending round. A refusal has a decision receipt but no purchase order.
export class ProcurementHandoffs {
  private readonly sessions = new Map<string, Actor>();
  private selection?: { key?: string };
  private observedKey?: string;
  private completed?: { body: unknown; decision: 'APPROVED' | 'REJECTED' };
  interruptNextReceipt = false;
  interruptNextHistory = false;
  private readonly orders: (typeof issued)[] = [];
  get issuanceCount(): number {
    return this.orders.length;
  }
  aggregationId: string = aggregationId;
  readonly approvalId = approvalId;
  readonly purchaseOrderId = purchaseOrderId;
  readonly steps = steps;
  readonly issuedAt = issued.receipt.issuedAt;
  readonly terms = terms;
  readonly alternative = alternative;
  readonly withdrawingBid = withdrawingBid;
  readonly withdrawingReceipt = withdrawingReceipt;
  readonly repriced = repriced;
  readonly receipt = receipt;
  readonly answer = answer;
  readonly reason = reason;
  readonly refusalReason = 'مدارک کنترل کیفیت پیشنهاد کافی نیست.';
  readonly reads: string[] = [];
  readonly snapshot: {
    status: Status;
    submitted: boolean;
    withdrawn: boolean;
    history: 'none' | 'pending' | 'rejected' | 'issued' | 'substituted' | 'repriced' | 'duplicate';
  } = { status: 'PUBLISHED', submitted: false, withdrawn: false, history: 'none' };

  readonly quotation = quotation;
  readonly withdrawal = withdrawal;
  readonly revision = revision;
  readonly openingRequest = openingRequest;
  readonly finalize = finalize;
  readonly writes: string[] = [];
  readonly keys: string[] = [];

  // Only this isolated scenario accepts a selection. The browser fixture
  // continues to flag any unexpected buyer command, even a well-formed one.
  static evaluatedGroup(): ProcurementHandoffs {
    const protocol = new ProcurementHandoffs();
    Object.assign(protocol.snapshot, { status: 'EVALUATED', submitted: true, withdrawn: true });
    protocol.selection = {};
    return protocol;
  }

  private readonly commands = new Map<
    string,
    { status: Status; withdrawn?: boolean; body: unknown }
  >([
    [
      quotation,
      {
        status: 'PUBLISHED',
        body: {
          content: {
            unitPriceMinor: terms.unitPriceMinor,
            answers: [{ criterionCode: 'QUALITY', answer: this.answer }],
          },
        },
      },
    ],
    [
      withdrawal,
      {
        status: 'PUBLISHED',
        withdrawn: false,
        body: { expectedRevision: withdrawingReceipt.revision },
      },
    ],
    [
      revision,
      {
        status: 'PUBLISHED',
        withdrawn: true,
        body: { expectedRevision: withdrawingReceipt.revision, content: withdrawingBid.content },
      },
    ],
    [openingRequest, { status: 'CLOSED', body: { expectedVersion: versions.CLOSED } }],
    [
      finalize,
      {
        status: 'EVALUATING',
        body: { expectedVersion: versions.EVALUATING },
      },
    ],
    [
      preview,
      {
        status: 'EVALUATED',
        body: { expectedVersion: terms.rfqVersion, quotationId, justification: reason },
      },
    ],
  ]);
  reply(
    method: string | undefined,
    path: string | undefined,
    headers: Readonly<Record<string, string | string[] | undefined>>,
    body: Buffer,
  ): Reply {
    const org = headers['x-organization-id'];
    const authorization =
      typeof headers.authorization === 'string' ? headers.authorization : undefined;
    if (method === 'GET') {
      const data = this.read(path, org, authorization);
      if (data === 'disconnect') return data;
      if (data === null) return { status: 204 };
      return data ? { status: 200, data } : missing;
    }

    const actor = this.actor(org, authorization);
    const command = actor + ' ' + method + ' ' + path;
    const expected = this.commands.get(command);
    const key = headers['idempotency-key'];
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString());
    } catch {
      // A malformed command must fail the test without logging a sealed payload.
    }
    if (
      this.selection &&
      method === 'POST' &&
      (path === purchaseOrder || path === purchaseOrder + '/receipt')
    )
      return this.handleSelection(actor, path, key, payload);
    if (method === 'POST' && path?.startsWith(stepPath + '/'))
      return this.handleApproval(actor, path, key, payload);
    const valid =
      expected &&
      isDeepStrictEqual(payload, expected.body) &&
      (this.snapshot.status === expected.status ||
        (command === finalize && this.snapshot.status === 'AWARDED')) &&
      (expected.withdrawn === undefined || expected.withdrawn === this.snapshot.withdrawn);
    // ADR-070 §6 excludes the read-only approval preview from idempotency.
    if (valid && command === preview && key === undefined) {
      this.reads.push(actor + ' ' + path);
      return { status: 200, data: { ...terms, steps } };
    }
    if (valid && command !== preview && typeof key === 'string' && key.length > 0) {
      this.writes.push(command);
      this.keys.push(key);
      if (command === revision) {
        const code = 'QUOTATION_NOT_SUBMITTED';
        const message = 'Quotation refused: ' + code;
        return {
          status: 422,
          data: {
            code: 'BUSINESS_RULE_VIOLATION',
            message,
            details: [{ path: 'quotation', code, message }],
          },
        };
      }
    } else {
      this.writes.push('unexpected or invalid command');
    }
    return { status: 409, data: { code: 'OPTIMISTIC_LOCK_FAILED', message: 'Stale version' } };
  }

  private handleSelection(
    actor: Actor | undefined,
    path: string,
    key: string | string[] | undefined,
    body: unknown,
  ): Reply {
    if (!this.selection || actor !== 'requester' || typeof key !== 'string' || !key) return missing;
    const lookup = path !== purchaseOrder;
    const expected = {
      expectedVersion: terms.rfqVersion,
      expectedRevision: terms.revision,
      quotationId,
      justification: reason,
    };
    if (!isDeepStrictEqual(body, expected)) return lookup ? missing : conflict;
    if (lookup) return this.selection.key === key ? { status: 200, data: { approvalId } } : missing;
    if (this.selection.key)
      return this.selection.key === key ? { status: 202, data: { approvalId } } : conflict;
    const { status, history, submitted, withdrawn } = this.snapshot;
    if (status !== 'EVALUATED' || history !== 'none' || !submitted || !withdrawn) return conflict;
    this.selection.key = key;
    this.snapshot.history = 'pending';
    this.writes.push(actor + ' POST ' + path);
    this.keys.push(key);
    return { status: 202, data: { approvalId } };
  }

  // Exercise the HTTP contracts without registering a production transport.
  // Only test credentials are sent, and redirects cannot leave the fixture.
  fetchAs(
    port: number,
    actor: Actor,
    path: string,
    command?: { key: string; body: unknown },
  ): Promise<Response> {
    const member = this.member(actor);
    if (!path.startsWith('/v1/')) throw new Error('Expected a local API path');
    return guardedFetch('http://127.0.0.1:' + port + path, {
      method: command ? 'POST' : 'GET',
      signal: AbortSignal.timeout(LOCAL_REQUEST_TIMEOUT_MS),
      headers: {
        authorization: 'Bearer ' + member.accessToken,
        'x-organization-id': member.organizationId,
        ...(command && { 'content-type': 'application/json', 'idempotency-key': command.key }),
      },
      ...(command && { body: JSON.stringify(command.body) }),
    });
  }

  private handleApproval(
    actor: Actor | undefined,
    path: string,
    key: unknown,
    body: unknown,
  ): Reply {
    // This case has one authority and one final step. Recheck the actor even on replay.
    if (actor !== 'approver' || typeof key !== 'string' || !key) return missing;
    const { status, history, submitted, withdrawn } = this.snapshot;
    const active = status === 'EVALUATED' && history === 'pending' && submitted && withdrawn;
    if (path === stepPath + '/observation') {
      if (!active || !isDeepStrictEqual(body, detail)) return missing;
      if (this.observedKey && this.observedKey !== key) return conflict;
      this.observedKey = key;
      return { status: 204 };
    }
    if (key !== this.observedKey) return missing;
    const recovery = path === stepPath + '/decision/receipt';
    if (!recovery && path !== stepPath + '/decision') return missing;
    if (this.completed) {
      if (!isDeepStrictEqual(body, this.completed.body)) return recovery ? missing : conflict;
      if (recovery && this.interruptNextReceipt) {
        this.interruptNextReceipt = false;
        return 'disconnect';
      }
      return {
        status: 200,
        data: { approvalId, stepOrder: detail.currentStepOrder, decision: this.completed.decision },
      };
    }
    if (recovery || !active) return missing;

    // Lose the first response only after the outcome is visible to both sides.
    if (isDeepStrictEqual(body, { decision: 'REJECT', reason: this.refusalReason })) {
      this.completed = { body, decision: 'REJECTED' };
      this.snapshot.history = 'rejected';
    } else if (isDeepStrictEqual(body, { decision: 'GRANT' })) {
      this.completed = { body, decision: 'APPROVED' };
      this.orders.push({ ...issued, terms: { ...pending.terms } });
      this.snapshot.status = 'AWARDED';
      this.snapshot.history = 'issued';
    } else return missing;
    return 'disconnect';
  }

  // Check the selector against a real ranked link before trying an unlisted quotation.
  rankedTag(secret: string, id: string): string {
    return createHmac('sha256', secret)
      .update(JSON.stringify(['rfq-ranked-quotation/v1', organizationId, rfqId, id]))
      .digest('base64url');
  }

  member(actor: Actor): { subject: string; organizationId: string; accessToken: string } {
    const [org, role, subject] = members[actor];
    const roles = typeof role === 'string' ? [role] : role;
    const accessToken = actingAccessToken(org, roles, { sub: subject, rasta_uid: subject });
    this.sessions.set('Bearer ' + accessToken, actor);
    return { subject, organizationId: org, accessToken };
  }

  private actor(org: unknown, authorization: string | undefined): Actor | undefined {
    if (!authorization) return;
    const actor = this.sessions.get(authorization);
    return actor && org === members[actor][0] ? actor : undefined;
  }

  private read(path: string | undefined, org: unknown, authorization: string | undefined): unknown {
    const actor = this.actor(org, authorization);
    if (!actor || !path || !authorization) return;
    const { status, history } = this.snapshot;
    this.reads.push(actor + ' ' + path);
    if (actor === 'approver') {
      const active = status === 'EVALUATED' && history === 'pending';
      if (path === inbox) return { items: active ? [detail] : [], nextCursor: null };
      if (path === stepPath && active) return detail;
      return;
    }
    const supplier = actor === 'invited' || actor === 'withdrawing';
    if (actor !== 'requester' && actor !== 'restrictedBuyer' && !supplier) return;
    if (path === rfq) {
      return {
        id: rfqId,
        organizationId,
        aggregationId: this.aggregationId,
        productId,
        procurementNature: 'INQUIRY',
        status,
        version: versions[status],
        issuedAt: instant(-3),
        quotationClosingAt,
        closedAt: status === 'PUBLISHED' ? null : quotationClosingAt,
        cancelledAt: null,
        totalQuantity: terms.quantity,
        criteria: [
          {
            code: 'QUALITY',
            label: 'کیفیت کالا',
            weightBp: 10000,
            scoringMethod: 'MANUAL_SCORE',
            maxScore: 10,
          },
        ],
      };
    }
    if (supplier) {
      if (path !== rfq + '/quotations/mine') return;
      if (actor === 'invited' && !this.snapshot.submitted) return null;
      const withdrawn = actor === 'withdrawing' && this.snapshot.withdrawn;
      const own =
        actor === 'withdrawing'
          ? withdrawingReceipt
          : {
              quotationId,
              rfqId,
              revision: terms.revision,
              receivedAt,
              contentCommitment: 'a'.repeat(64),
              receipt,
            };
      return taggedReceipt(
        {
          ...own,
          status: withdrawn ? 'WITHDRAWN' : 'SUBMITTED',
          withdrawnAt: withdrawn ? instant(-0.5) : null,
        },
        { method: 'GET', headers: { authorization, 'x-organization-id': members[actor][0] } },
        organizationId,
      );
    }
    if (actor !== 'requester') return;
    if (path === '/v1/aggregations/' + aggregationId) {
      return {
        id: aggregationId,
        organizationId,
        productId,
        status: 'RFQ_ISSUED',
        openedAt,
        closesAt,
        totalQuantity: terms.quantity,
        demandCount: 2,
        extensionCount: 0,
        setting: { windowHours: 2, minQuantity: 3, shortfallPolicy: 'CLOSE', settingVersion: 1 },
        closedAt: closesAt,
        cancelledAt: null,
        cancelReason: null,
        rfqId,
        version: 4,
      };
    }
    if (path === '/v1/demand-requests?limit=20&aggregationId=' + aggregationId) {
      return {
        items: [2, 1].map((quantity) => ({
          id: 'DMD-' + quantity,
          organizationId,
          productId,
          quantity,
          status: 'SUBMITTED',
          aggregationId,
          note: null,
          submittedAt: openedAt,
          withdrawnAt: null,
          withdrawReason: null,
          version: 1,
        })),
        nextCursor: null,
      };
    }
    const opened = status !== 'PUBLISHED' && status !== 'CLOSED';
    if (path === rfq + '/quotations') {
      const quotation = {
        receivedAt,
        quotationId,
        supplierOrganizationId,
        status: 'SUBMITTED',
        content: {
          unitPriceMinor: terms.unitPriceMinor,
          answers: [{ criterionCode: 'QUALITY', answer }],
        },
      };
      const bids = [alternative];
      if (!this.snapshot.withdrawn) bids.push(withdrawingBid);
      if (this.snapshot.submitted) bids.push(quotation);
      return {
        rfqId,
        opened,
        count: bids.length,
        items: opened ? bids : bids.map((bid) => ({ receivedAt: bid.receivedAt })),
      };
    }
    if (
      path === rfq + '/evaluation' &&
      opened &&
      this.snapshot.submitted &&
      this.snapshot.withdrawn
    ) {
      return {
        rfqId,
        ready: true,
        readinessBlockedBy: null,
        ownScoring: [],
        rows: [
          { quotationId, totalScaled: '1000000', rank: 1, tied: false },
          { quotationId: alternative.quotationId, totalScaled: '800000', rank: 2, tied: false },
        ],
      };
    }
    if (path === rfq + '/purchase-order-approvals') {
      if (this.interruptNextHistory) {
        this.interruptNextHistory = false;
        return 'disconnect';
      }
      if (status === 'EVALUATED') {
        if (history === 'rejected') return { items: [rejected] };
        return { items: history === 'pending' ? [pending] : [] };
      }
      const order = this.orders[0];
      if (status !== 'AWARDED' || !order) return;
      if (history === 'duplicate') return { items: [order, order] };
      if (history === 'substituted') {
        return { items: [{ ...order, terms: { ...terms, revision: terms.revision + 1 } }] };
      }
      if (history === 'repriced') return { items: [{ ...order, terms: repriced }] };
      if (history === 'issued') return { items: this.orders };
    }
  }
}
