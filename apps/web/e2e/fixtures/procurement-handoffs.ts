import { isDeepStrictEqual } from 'node:util';
import { guardedFetch } from '@rasta/testing';
import { actingAccessToken } from '../../src/test/session-token';
import { taggedReceipt } from '../../src/test/procurement/quotation-receipt';
import type { Request } from '../expect';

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
    signal: AbortSignal.timeout(6500),
  });
}

const members = {
  requester: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
  invited: ['ORG-B', 'SUPPLIER', 'USR-APITEST-12345678'],
  approver: ['ORG-C', 'UNION_ADMIN', 'USR-APITEST-12345679'],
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
const quotation = 'PUT ' + rfq + '/quotations/mine';
const openingRequest = 'POST ' + rfq + '/open-quotations';
const finalize = 'POST ' + rfq + '/evaluate';
const preview = 'POST ' + rfq + '/purchase-order/approval-preview';
const quotationId = 'QOT_02H00000000000000000000000';
const approvalId = 'POA_03H00000000000000000000000';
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

const versions = { PUBLISHED: 1, CLOSED: 2, EVALUATING: 3, EVALUATED: 4, AWARDED: 5 };
type Status = keyof typeof versions;

// Only projections of an existing case. The test selects each snapshot explicitly.
// No request advances the RFQ or receives a successful command response.
export class ProcurementHandoffs {
  private readonly sessions = new Map<string, Actor>();
  readonly aggregationId = aggregationId;
  readonly approvalId = approvalId;
  readonly purchaseOrderId = purchaseOrderId;
  readonly terms = terms;
  readonly alternative = alternative;
  readonly repriced = repriced;
  readonly receipt = receipt;
  readonly answer = answer;
  readonly reason = reason;
  readonly reads: string[] = [];
  readonly snapshot: {
    status: Status;
    submitted: boolean;
    history: 'none' | 'pending' | 'issued' | 'substituted' | 'repriced' | 'duplicate';
  } = { status: 'PUBLISHED', submitted: false, history: 'none' };

  readonly quotation = quotation;
  readonly openingRequest = openingRequest;
  readonly finalize = finalize;
  readonly writes: string[] = [];
  readonly keys: string[] = [];

  private readonly commands = new Map<string, { actor: Actor; status: Status; body: unknown }>([
    [
      quotation,
      {
        actor: 'invited',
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
      openingRequest,
      { actor: 'requester', status: 'CLOSED', body: { expectedVersion: versions.CLOSED } },
    ],
    [
      finalize,
      {
        actor: 'requester',
        status: 'EVALUATING',
        body: { expectedVersion: versions.EVALUATING },
      },
    ],
    [
      preview,
      {
        actor: 'requester',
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
  ): { status: number; data?: unknown } {
    const org = headers['x-organization-id'];
    const authorization =
      typeof headers.authorization === 'string' ? headers.authorization : undefined;
    if (method === 'GET') {
      const data = this.read(path, org, authorization);
      if (data === null) return { status: 204 };
      return data ? { status: 200, data } : { status: 404, data: { code: 'NOT_FOUND' } };
    }

    const command = method + ' ' + path;
    const expected = this.commands.get(command);
    const key = headers['idempotency-key'];
    let matches = false;
    try {
      matches = isDeepStrictEqual(JSON.parse(body.toString()), expected?.body);
    } catch {
      // A malformed command must fail the test without logging a sealed payload.
    }
    const valid =
      expected &&
      matches &&
      (this.snapshot.status === expected.status ||
        (command === finalize && this.snapshot.status === 'AWARDED')) &&
      this.actor(org, authorization) === expected.actor;
    // ADR-070 §6 excludes the read-only approval preview from idempotency.
    if (valid && command === preview && key === undefined) {
      this.reads.push(expected.actor + ' ' + path);
      return { status: 200, data: { ...terms, steps } };
    }
    if (valid && command !== preview && typeof key === 'string' && key.length > 0) {
      this.writes.push(command);
      this.keys.push(key);
    } else {
      this.writes.push('unexpected or invalid command');
    }
    return { status: 409, data: { code: 'OPTIMISTIC_LOCK_FAILED', message: 'Stale version' } };
  }

  member(actor: Actor): { subject: string; organizationId: string; accessToken: string } {
    const [org, role, subject] = members[actor];
    const accessToken = actingAccessToken(org, [role], { sub: subject, rasta_uid: subject });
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
    if (
      path === '/v1/purchase-order-approvals' &&
      actor === 'approver' &&
      status === 'EVALUATED' &&
      history === 'pending'
    ) {
      return {
        items: [
          {
            approvalId,
            currentStepOrder: 1,
            terms: {
              ...terms,
              organizationId,
              rank: 1,
              tied: false,
              matrixDigest: 'a'.repeat(64),
              justification: reason,
            },
          },
        ],
        nextCursor: null,
      };
    }
    if (actor === 'approver') return;
    if (path === rfq) {
      return {
        id: rfqId,
        organizationId,
        aggregationId,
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
    if (actor === 'invited') {
      if (path !== rfq + '/quotations/mine') return;
      if (!this.snapshot.submitted) return null;
      return taggedReceipt(
        {
          quotationId,
          rfqId,
          status: 'SUBMITTED',
          revision: terms.revision,
          receivedAt,
          contentCommitment: 'a'.repeat(64),
          receipt,
          withdrawnAt: null,
        },
        { method: 'GET', headers: { authorization, 'x-organization-id': supplierOrganizationId } },
        organizationId,
      );
    }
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
      const bids = this.snapshot.submitted ? [alternative, quotation] : [alternative];
      return {
        rfqId,
        opened,
        count: bids.length,
        items: opened ? bids : bids.map((bid) => ({ receivedAt: bid.receivedAt })),
      };
    }
    if (path === rfq + '/evaluation' && opened) {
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
      if (status === 'EVALUATED') return { items: history === 'pending' ? [pending] : [] };
      if (status !== 'AWARDED') return;
      if (history === 'duplicate') return { items: [issued, issued] };
      if (history === 'substituted') {
        return { items: [{ ...issued, terms: { ...terms, revision: terms.revision + 1 } }] };
      }
      if (history === 'repriced') return { items: [{ ...issued, terms: repriced }] };
      if (history === 'issued') return { items: [issued] };
    }
  }
}
