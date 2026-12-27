import { isDeepStrictEqual } from 'node:util';

import { actingAccessToken } from '../../src/test/session-token';
import type { ProcurementHandoffs } from './procurement-handoffs';

type Actor = 'requester' | 'foreignBuyer';
type Gateway = ProcurementHandoffs['reply'];
type Write = {
  method: string | undefined;
  path: string | undefined;
  actor: Actor | undefined;
  key: string | undefined;
  deadline: string | undefined;
  body: unknown;
};
const missing = { status: 404, data: { code: 'NOT_FOUND' } };
const hour = 60 * 60 * 1000;

function buyer(organizationId: string, subject: string): ReturnType<ProcurementHandoffs['member']> {
  const accessToken = actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
    sub: subject,
    rasta_uid: subject,
  });
  return { organizationId, subject, accessToken };
}

// Two submitted contributions in an elapsed window, before the service's closing sweep.
// The portal sees the same read models as it would via the authenticated gateway.
export class ProcurementIssuance {
  private readonly buyers = {
    requester: buyer('ORG-A', 'USR-APITEST-12345680'),
    foreignBuyer: buyer('ORG-G', 'USR-APITEST-12345689'),
  };
  private readonly now = Date.now();
  private readonly openedAt = new Date(this.now - 4 * hour).toISOString();
  private readonly closesAt = new Date(this.now - 2 * hour).toISOString();
  private readonly organizationId = this.buyers.requester.organizationId;
  readonly productId = 'PRD_01J00000000000000000000001';
  readonly aggregationId = 'AGG_01H00000000000000000000000';
  readonly rfqId = 'RFQ_01H00000000000000000000000';
  readonly aggregationPath = '/v1/aggregations/' + this.aggregationId;
  readonly rfqPath = '/v1/rfqs/' + this.rfqId;
  readonly demands = [2, 3].map((quantity, index) => ({
    id: 'DMD_01H0000000000000000000000' + (index + 1),
    organizationId: this.organizationId,
    productId: this.productId,
    quantity,
    status: 'SUBMITTED',
    aggregationId: this.aggregationId,
    note: null,
    submittedAt: new Date(this.now - 4 * hour + index * hour).toISOString(),
    withdrawnAt: null,
    withdrawReason: null,
    version: 1,
  }));
  readonly day = new Date(this.now + 48 * hour).toISOString().slice(0, 10);
  readonly command = {
    expectedVersion: 3,
    procurementNature: 'INQUIRY',
    quotationClosingAt: this.day + 'T12:00:00.000Z',
    criteria: [
      {
        code: 'QUALITY',
        label: 'کیفیت کالا',
        weightBp: 10000,
        scoringMethod: 'MANUAL_SCORE',
        maxScore: 10,
      },
    ],
    invitedSupplierOrganizationIds: ['ORG-B'],
  };
  private closed = false;
  private issued?: { key: string; deadline: string; issuedAt: string };
  readonly foreignReads: string[] = [];
  readonly writes: Write[] = [];

  member(actor: Actor): ReturnType<ProcurementHandoffs['member']> {
    return this.buyers[actor];
  }

  closeWindow(): void {
    this.closed = true;
  }

  private read(path: string): unknown {
    const demand = this.demands.find(({ id }) => path === '/v1/demand-requests/' + id);
    if (demand) return demand;
    if (path === '/v1/demand-requests?limit=20&aggregationId=' + this.aggregationId)
      return { items: [...this.demands].reverse(), nextCursor: null };
    if (path === this.aggregationPath)
      return {
        id: this.aggregationId,
        organizationId: this.organizationId,
        productId: this.productId,
        status: this.issued ? 'RFQ_ISSUED' : this.closed ? 'READY' : 'OPEN',
        openedAt: this.openedAt,
        closesAt: this.closesAt,
        totalQuantity: 5,
        demandCount: this.demands.length,
        extensionCount: 0,
        setting: { windowHours: 2, minQuantity: 5, shortfallPolicy: 'CLOSE', settingVersion: 1 },
        closedAt: this.closed ? this.closesAt : null,
        cancelledAt: null,
        cancelReason: null,
        rfqId: this.issued ? this.rfqId : null,
        version: this.issued ? 4 : this.closed ? 3 : 2,
      };
    if (!this.issued) return;
    if (path === this.rfqPath + '/quotations')
      return { rfqId: this.rfqId, opened: false, count: 0, items: [] };
    if (path === this.rfqPath)
      return {
        id: this.rfqId,
        organizationId: this.organizationId,
        aggregationId: this.aggregationId,
        productId: this.productId,
        procurementNature: this.command.procurementNature,
        status: 'PUBLISHED',
        version: 1,
        issuedAt: this.issued.issuedAt,
        quotationClosingAt: this.command.quotationClosingAt,
        closedAt: null,
        cancelledAt: null,
        totalQuantity: 5,
        criteria: this.command.criteria,
        invitedSupplierOrganizationIds: this.command.invitedSupplierOrganizationIds,
      };
  }

  reply(...[method, path, headers, body]: Parameters<Gateway>): ReturnType<Gateway> {
    const actor = (['requester', 'foreignBuyer'] as const).find((name) => {
      const { accessToken, organizationId } = this.member(name);
      return (
        headers.authorization === 'Bearer ' + accessToken &&
        headers['x-organization-id'] === organizationId
      );
    });
    if (method === 'GET') {
      if (actor === 'foreignBuyer' && path) this.foreignReads.push(path);
      const data = actor === 'requester' && path ? this.read(path) : undefined;
      return data ? { status: 200, data } : missing;
    }

    const key = headers['idempotency-key'];
    const deadline = headers['idempotency-replay-deadline'];
    const write: Write = {
      method,
      path,
      actor,
      key: typeof key === 'string' ? key : undefined,
      deadline: typeof deadline === 'string' ? deadline : undefined,
      body: null,
    };
    this.writes.push(write);
    if (actor !== 'requester' || method !== 'POST' || path !== this.aggregationPath + '/rfq')
      return missing;
    try {
      write.body = JSON.parse(body.toString('utf8'));
    } catch {
      return { status: 400 };
    }
    if (
      !this.closed ||
      !write.key ||
      !write.deadline ||
      !(Number(write.deadline) > Date.now()) ||
      !isDeepStrictEqual(write.body, this.command)
    )
      return { status: 400 };
    if (!this.issued) {
      // Lose the first response after acceptance. Only an identical replay may recover it.
      this.issued = {
        key: write.key,
        deadline: write.deadline,
        issuedAt: new Date().toISOString(),
      };
      return 'disconnect';
    }
    if (write.key !== this.issued.key || write.deadline !== this.issued.deadline)
      return { status: 409 };
    return { status: 201, data: this.read(this.rfqPath) };
  }
}
