/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoney } from '@/lib/format';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { withIsolatedRfqTransport } from '@/server/rfq-approval-bindings';
import type { WebSession } from '@/server/session';
import { isBoundSubmissionId } from '@/server/submission';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { ProcurementHandoffs } from '../../../../e2e/fixtures/procurement-handoffs';
import RfqPage from './[id]/page';
import {
  submitRfqApprovalPreview,
  submitRfqApprovalReceiptLookup,
  submitRfqApprovalRequest,
} from './[id]/selection-actions';
import { submitDecision, submitDecisionReceipt, submitReview } from './approvals/actions';
import ApprovalsPage from './approvals/page';

// Keep the real action, token, transport selection and credential policies.
// Only replace the session store and the gateway's network boundary.
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init, fetchImpl = gateway) =>
    actual.credentialFetch(input, init, fetchImpl);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn().mockResolvedValue('NO_SESSION'),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: () => {
    throw new Error('unexpected redirect');
  },
}));

const origin = 'http://gateway.test:3000';
Object.assign(process.env, {
  API_GATEWAY_URL: origin,
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
  RASTA_PROVINCE_PROFILE: rfqProfile,
  WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
  WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
type Mode = 'BUYER' | 'DECIDE' | 'OBSERVE';

function link(html: string, field: string): Record<string, string> {
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    const url = new URL(href!.replaceAll('&amp;', '&'), 'http://localhost');
    const value = url.searchParams.get(field);
    if (value && value !== '1') return Object.fromEntries(url.searchParams);
  }
  throw new Error('Missing link for ' + field);
}

function scenario() {
  const protocol = ProcurementHandoffs.evaluatedGroup();
  // Vary only successful responses, after the fixture checks the actor, path and request.
  const responses = new Map<string, unknown>();
  const calls: { channel: string; path: string; key: string | null }[] = [];
  function send(channel: Mode | 'READ'): typeof fetch {
    return async (target, init) => {
      const url = new URL(String(target));
      if (url.origin !== origin || init?.redirect !== 'manual')
        throw new Error('Unexpected destination');
      const path = url.pathname + url.search;
      const headers = new Headers(init.headers);
      const key = headers.get('idempotency-key');
      if (init.method === 'POST' && !path.endsWith('/approval-preview'))
        calls.push({ channel, path, key });
      const reply = protocol.reply(
        init.method,
        path,
        Object.fromEntries(headers),
        Buffer.from(typeof init.body === 'string' ? init.body : ''),
      );
      if (reply === 'disconnect') throw new TypeError('Connection lost');
      if (reply.status === 204) return new Response(null, { status: 204 });
      const data = reply.status === 200 ? (responses.get(path) ?? reply.data) : reply.data;
      return Response.json(data, { status: reply.status });
    };
  }
  gateway.mockImplementation(send('READ'));
  function member(
    actor: 'requester' | 'approver' | 'foreignBuyer' | 'foreignApprover' | 'restrictedBuyer',
  ): WebSession {
    return {
      ...protocol.member(actor),
      username: actor,
      accessTokenExpiresAt: 2000000000,
      refreshToken: 'test-refresh',
      csrfToken: 'test-csrf-' + actor,
      issuedAt: 1900000000,
    };
  }
  const buyer = member('requester');
  const reviewer = member('approver');
  function as<T>(session: WebSession, mode: Mode | null, task: () => Promise<T>): Promise<T> {
    jest.mocked(currentSession).mockResolvedValue(session);
    return mode ? withIsolatedRfqTransport(session, { mode, fetchImpl: send(mode) }, task) : task();
  }
  async function detail(query: Record<string, string>, session = buyer): Promise<string> {
    return as(session, null, async () =>
      renderToStaticMarkup(
        await RfqPage({
          params: Promise.resolve({ id: protocol.terms.rfqId }),
          searchParams: Promise.resolve({ ctx: pageContext(session), side: 'BUYER', ...query }),
        }),
      ),
    );
  }
  async function selection(): Promise<FormData> {
    const evaluation = await detail({ evaluation: '1' });
    expect(evaluation).toContain(protocol.aggregationId);
    const ranked = link(evaluation, 'ranked');
    const form = new FormData();
    form.set('csrf', buyer.csrfToken);
    form.set('context', pageContext(buyer));
    form.set('rfqId', protocol.terms.rfqId);
    form.set('version', String(protocol.terms.rfqVersion));
    form.set('quotationTag', ranked.ranked!);
    form.set('justification', protocol.reason);
    return form;
  }
  async function request(): Promise<FormData> {
    const form = await selection();
    const preview = await as(buyer, 'BUYER', () => submitRfqApprovalPreview(form));
    expect(preview).toMatchObject({
      kind: 'PREVIEW',
      data: { ...protocol.terms, steps: protocol.steps },
    });
    if (preview.kind !== 'PREVIEW' || !preview.confirmation)
      throw new Error('Missing confirmation');
    form.set('confirmation', preview.confirmation);
    form.set('confirmed', 'yes');
    return form;
  }
  async function reviewForm(): Promise<FormData> {
    const page = async (query: Record<string, string>) =>
      renderToStaticMarkup(
        await ApprovalsPage({
          searchParams: Promise.resolve({ ctx: pageContext(reviewer), ...query }),
        }),
      );
    const refresh = link(await as(reviewer, null, () => page({})), 'refresh');
    const readOnly = await as(reviewer, null, () => page(refresh));
    expect(readOnly).toContain(protocol.approvalId);
    expect(readOnly).not.toContain('name="review"');
    const html = await as(reviewer, 'DECIDE', () => page(refresh));
    expect(html).toContain('کارتابل تأیید سفارش خرید');
    for (const field of [
      protocol.approvalId,
      protocol.terms.quotationId,
      protocol.reason,
      formatMoney(protocol.terms.amountMinor),
    ])
      expect(html).toContain(field);
    expect(html).not.toContain(protocol.answer);
    const reviews = html
      .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
      ?.filter((markup) => markup.includes('name="review"'));
    expect(reviews).toHaveLength(1);
    const form = new FormData();
    for (const [, name, value] of reviews![0]!.matchAll(
      /<input[^>]*name="([^"]+)"[^>]*value="([^"]+)"/g,
    ))
      form.append(name!, value!);
    expect([...form.keys()].sort()).toEqual(['confirmed', 'csrf', 'review']);
    return form;
  }
  async function decision(review: FormData): Promise<FormData> {
    const recorded = await as(reviewer, 'DECIDE', () => submitReview(review));
    expect(recorded.kind).toBe('RECORDED');
    if (!('proof' in recorded)) throw new Error('Missing review proof');
    const form = new FormData();
    form.set('csrf', reviewer.csrfToken);
    form.set('proof', recorded.proof);
    form.set('decision', 'GRANT');
    return form;
  }
  return {
    protocol,
    responses,
    buyer,
    reviewer,
    member,
    calls,
    as,
    detail,
    selection,
    request,
    reviewForm,
    decision,
    send,
  };
}

it('links the grouped selection to one independently approved order, even after a lost response', async () => {
  const { protocol, buyer, reviewer, calls, as, detail, request, reviewForm, decision } =
    scenario();
  expect(buyer.subject).not.toBe(reviewer.subject);
  const form = await request();
  expect(calls).toEqual([]);
  const { approvalId } = protocol;
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'PENDING',
    approvalId,
  });
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'SELECTION_EXISTS',
  });
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalReceiptLookup(form))).toEqual({
    kind: 'SUBMITTED',
    approvalId,
  });
  expect(protocol.issuanceCount).toBe(0);
  const grant = await decision(await reviewForm());
  expect(await as(reviewer, 'DECIDE', () => submitDecision(grant))).toEqual({
    kind: 'UNKNOWN_OUTCOME',
  });
  expect(await as(reviewer, 'DECIDE', () => submitDecisionReceipt(grant))).toEqual({
    kind: 'CONFIRMED',
    decision: 'APPROVED',
  });
  expect(await as(reviewer, 'DECIDE', () => submitDecision(grant))).toEqual({
    kind: 'UNAVAILABLE',
  });
  expect(protocol.issuanceCount).toBe(1);
  const purchase = '/v1/rfqs/' + protocol.terms.rfqId + '/purchase-order';
  const step = '/v1/purchase-order-approvals/' + approvalId;
  const buyerKey = protocol.keys[0]!;
  const reviewKey = calls[2]!.key!;
  expect(isBoundSubmissionId(buyerKey, buyer)).toBe(true);
  expect(isBoundSubmissionId(reviewKey, reviewer)).toBe(true);
  expect(buyerKey).not.toBe(reviewKey);
  expect(calls).toEqual([
    { channel: 'BUYER', path: purchase, key: buyerKey },
    { channel: 'BUYER', path: purchase + '/receipt', key: buyerKey },
    { channel: 'DECIDE', path: step + '/observation', key: reviewKey },
    { channel: 'DECIDE', path: step + '/decision', key: reviewKey },
    { channel: 'DECIDE', path: step + '/decision/receipt', key: reviewKey },
  ]);
  const history = await detail({ approvals: '1' });
  const receipt = link(history, 'approvals');
  const html = await detail(receipt);
  for (const field of [
    'رسید صدور سفارش خرید',
    approvalId,
    protocol.purchaseOrderId,
    protocol.terms.quotationId,
    formatMoney(protocol.terms.amountMinor),
  ])
    expect(html).toContain(field);
  expect(html).not.toContain(protocol.reason);
  expect(html).not.toContain(protocol.answer);
  protocol.snapshot.history = 'repriced';
  const unavailable = await detail(receipt);
  expect(unavailable).toContain('شرایط ثبت‌شده برای این رسید در دسترس نیست.');
  expect(unavailable).not.toContain(protocol.purchaseOrderId);
});

function revoke(session: WebSession): WebSession {
  return {
    ...session,
    accessToken: actingAccessToken(session.organizationId!, ['PROCUREMENT_USER'], {
      sub: session.subject,
      rasta_uid: session.subject,
    }),
  };
}

function rejectedScenario() {
  const context = scenario();
  const { protocol, detail } = context;
  protocol.snapshot.history = 'rejected';
  const root = '/v1/rfqs/' + protocol.terms.rfqId;
  const approvals = root + '/purchase-order-approvals';
  const round = {
    status: 'REJECTED',
    currentStepOrder: null,
    steps: protocol.steps,
    terms: protocol.terms,
  };
  function expectNoSelection(html: string): void {
    expect(html).not.toContain(protocol.answer);
    expect(html).not.toContain(protocol.alternative.content.answers[0]!.answer);
    expect(html).not.toContain('id="rfq-ranked-quotation"');
    expect(html).not.toContain('<textarea');
  }
  async function historyLink(): Promise<Record<string, string>> {
    const history = await detail({ approvals: '1' });
    expectNoSelection(history);
    return link(history, 'ranked');
  }
  return { ...context, root, approvals, round, historyLink, expectNoSelection };
}

it('reopens only the matching ranked quotation after a fresh, audited buyer review', async () => {
  const { protocol, buyer, detail, root, approvals, historyLink, calls } = rejectedScenario();
  const query = await historyLink();
  expect(query).toEqual({
    ctx: pageContext(buyer),
    side: 'BUYER',
    evaluation: '1',
    ranked: expect.any(String),
  });
  for (const field of [
    'quotationId',
    'supplierOrganizationId',
    'unitPriceMinor',
    'amountMinor',
  ] as const)
    expect(query.ranked).not.toContain(protocol.terms[field]);
  const reads = ['requester ' + root, 'requester ' + approvals];
  expect(protocol.reads).toEqual(reads);
  const review = await detail(query);
  expect(protocol.reads).toEqual([
    ...reads,
    ...reads,
    'requester ' + root + '/evaluation',
    'requester ' + root + '/quotations',
  ]);
  expect(review).toContain('id="rfq-ranked-quotation"');
  expect(review).toContain(protocol.answer);
  expect(review).toContain(formatMoney(protocol.terms.amountMinor));
  expect(review).not.toContain(protocol.alternative.content.answers[0]!.answer);
  expect(review).toContain('<textarea');
  expect(calls).toEqual([]);
  expect(protocol.writes).toEqual([]);
});

it('keeps the rejected second-ranked quote scoped on the round trip through history', async () => {
  const { protocol, approvals, round, responses, expectNoSelection, detail } = rejectedScenario();
  const { quotationId, supplierOrganizationId, content } = protocol.alternative;
  const terms = {
    ...round.terms,
    quotationId,
    supplierOrganizationId,
    unitPriceMinor: content.unitPriceMinor,
    amountMinor: (BigInt(content.unitPriceMinor) * BigInt(round.terms.quantity)).toString(),
  };
  responses.set(approvals, { items: [{ ...round, terms }] });
  const history = await detail({ approvals: '1', from: 'aggregations' });
  expectNoSelection(history);
  const query = link(history, 'ranked');
  expect(query.from).toBe('aggregations');
  const review = await detail(query);
  expect(review).toContain(content.answers[0]!.answer);
  expect(review).not.toContain(protocol.answer);
  expect(review).toContain(formatMoney(terms.amountMinor));
  expect(review).toContain('برای انتخاب پیشنهادی با رتبه پایین‌تر از اول، ثبت دلیل الزامی است.');
  const back = await detail(link(review, 'resumeEvaluation'));
  expectNoSelection(back);
  const replay = link(back, 'ranked');
  expect(replay).toEqual(query);
  responses.set(approvals, { items: [{ ...round, terms: null }] });
  expectNoSelection(await detail(replay));
  expect(protocol.writes).toEqual([]);
});

it.each([
  'revision',
  'hidden',
  'pending',
  'superseded',
  'version',
  'group',
  'redacted newer',
  'unavailable',
] as const)(
  'invalidates the rejected link before any bid read when history changes (%s)',
  async (change) => {
    const {
      protocol,
      root,
      approvals,
      responses,
      round,
      detail,
      historyLink,
      expectNoSelection,
      calls,
    } = rejectedScenario();
    const query = await historyLink();
    const revised = { ...round, terms: { ...round.terms, revision: round.terms.revision + 1 } };
    if (change === 'pending') protocol.snapshot.history = 'pending';
    if (change === 'revision') responses.set(approvals, { items: [revised] });
    if (change === 'hidden') responses.set(approvals, { items: [{ ...round, terms: null }] });
    if (change === 'superseded') responses.set(approvals, { items: [revised, round] });
    if (change === 'version')
      responses.set(approvals, {
        items: [{ ...round, terms: { ...round.terms, rfqVersion: round.terms.rfqVersion - 1 } }],
      });
    if (change === 'group') protocol.aggregationId = 'AGG-2';
    if (change === 'redacted newer')
      responses.set(approvals, { items: [{ ...round, terms: null }, round] });
    if (change === 'unavailable') protocol.interruptNextHistory = true;
    const review = await detail(query);
    expectNoSelection(review);
    expect(review).not.toContain(protocol.terms.quotationId);
    expect(review).not.toContain(formatMoney(protocol.terms.amountMinor));
    expect(protocol.reads.slice(2)).toEqual(['requester ' + root, 'requester ' + approvals]);
    if (['hidden', 'pending', 'version', 'redacted newer'].includes(change))
      expect(await detail({ approvals: '1' })).not.toContain('ranked=');
    expect(calls).toEqual([]);
    expect(protocol.writes).toEqual([]);
  },
);

it('does not disclose a bid whose live price differs from the rejected snapshot', async () => {
  const { protocol, approvals, responses, round, detail, historyLink, expectNoSelection } =
    rejectedScenario();
  responses.set(approvals, { items: [{ ...round, terms: protocol.repriced }] });
  const review = await detail(await historyLink());
  expect(protocol.reads.at(-1)).toMatch(/\/quotations$/);
  expectNoSelection(review);
  expect(review).not.toContain(formatMoney(protocol.terms.amountMinor));
  expect(protocol.writes).toEqual([]);
});

it('rechecks buyer authority and tenant scope when following a rejected link', async () => {
  const {
    protocol,
    root,
    buyer,
    member,
    historyLink,
    detail,
    expectNoSelection,
    request,
    as,
    calls,
  } = rejectedScenario();
  const query = await historyLink();
  const form = await request();
  const before = protocol.reads.length;
  for (const session of [member('restrictedBuyer'), member('foreignBuyer')]) {
    const review = await detail({ ...query, ctx: pageContext(session) }, session);
    expectNoSelection(review);
    expect(review).not.toContain(protocol.terms.quotationId);
    expect(review).not.toContain(formatMoney(protocol.terms.amountMinor));
  }
  expect(await as(revoke(buyer), 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'UNAVAILABLE',
  });
  expect(protocol.reads.slice(before).filter((path) => !path.endsWith(root))).toEqual([]);
  const login = { ...buyer, csrfToken: 'test-second-login' };
  expectNoSelection(await detail({ ...query, ctx: pageContext(login) }, login));
  expect(protocol.reads.at(-1)).toBe('requester ' + root + '/purchase-order-approvals');
  expect(calls).toEqual([]);
  expect(protocol.writes).toEqual([]);
});

it('never accepts a rejected link as a selection or a changed revision as confirmed', async () => {
  const { protocol, buyer, root, responses, historyLink, selection, request, as, calls } =
    rejectedScenario();
  const query = await historyLink();
  const draft = await selection();
  draft.set('quotationTag', query.ranked!);
  const before = protocol.reads.length;
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalPreview(draft))).toEqual({
    kind: 'UNAVAILABLE',
  });
  expect(protocol.reads).toHaveLength(before);
  const form = await request();
  const original = form.get('quotationTag')!;
  form.set('quotationTag', query.ranked!);
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'UNAVAILABLE',
  });
  form.set('quotationTag', original);
  responses.set(root + '/purchase-order/approval-preview', {
    ...protocol.terms,
    revision: protocol.terms.revision + 1,
    steps: protocol.steps,
  });
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'UNAVAILABLE',
  });
  expect(protocol.reads.at(-1)).toBe('requester ' + root + '/purchase-order/approval-preview');
  expect(calls).toEqual([]);
  expect(protocol.writes).toEqual([]);
});

it('rejects a selection moved to another demand group after confirmation', async () => {
  const { protocol, buyer, as, calls, request } = scenario();
  const form = await request();
  const before = protocol.reads.length;
  protocol.aggregationId = 'AGG-2';
  expect(await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).toEqual({
    kind: 'UNAVAILABLE',
  });
  expect(protocol.reads.slice(before)).toEqual(['requester /v1/rfqs/' + protocol.terms.rfqId]);
  expect(calls).toEqual([]);
});

it('blocks missing, wrong, revoked and cross-session buyer authority before any write', async () => {
  const { protocol, buyer, member, as, calls, selection, request, send } = scenario();
  const draft = await selection();
  const preview = await as(buyer, null, () => submitRfqApprovalPreview(draft));
  expect(preview.kind).toBe('PREVIEW');
  expect(preview).not.toHaveProperty('confirmation');
  const form = await request();
  const submit = () => submitRfqApprovalRequest(form);
  const lookup = () => submitRfqApprovalReceiptLookup(form);
  expect(await as(buyer, null, submit)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await as(buyer, null, lookup)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await as(buyer, 'DECIDE', submit)).toEqual({ kind: 'UNAVAILABLE' });
  expect(
    await withIsolatedRfqTransport(buyer, { mode: 'BUYER', fetchImpl: send('BUYER') }, () =>
      as({ ...buyer }, null, submit),
    ),
  ).toEqual({ kind: 'UNAVAILABLE' });
  expect(await as(revoke(buyer), 'BUYER', submit)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await as(revoke(buyer), 'BUYER', lookup)).toEqual({ kind: 'UNAVAILABLE' });
  expect(
    await as({ ...member('foreignBuyer'), csrfToken: buyer.csrfToken }, 'BUYER', submit),
  ).toEqual({ kind: 'UNAVAILABLE' });
  form.set('csrf', 'wrong');
  expect(await as(buyer, 'BUYER', submit)).toEqual({ kind: 'UNAVAILABLE' });
  expect(calls).toEqual([]);
  expect(protocol.writes).toEqual([]);
});

it('requires a current decision binding and a distinct authorized reviewer at each step', async () => {
  const { protocol, buyer, reviewer, member, as, calls, request, reviewForm, decision } =
    scenario();
  const form = await request();
  expect((await as(buyer, 'BUYER', () => submitRfqApprovalRequest(form))).kind).toBe('PENDING');
  const review = await reviewForm();
  const record = () => submitReview(review);
  expect((await as(reviewer, null, record)).kind).toBe('UNAVAILABLE');
  expect((await as(revoke(reviewer), 'DECIDE', record)).kind).toBe('UNAVAILABLE');
  expect(calls).toHaveLength(1);
  expect(await as(reviewer, 'OBSERVE', record)).toEqual({ kind: 'RECORDED' });
  const grant = await decision(review);
  const submit = () => submitDecision(grant);
  const lookup = () => submitDecisionReceipt(grant);
  expect((await as(reviewer, null, submit)).kind).toBe('UNAVAILABLE');
  expect((await as(reviewer, null, lookup)).kind).toBe('UNAVAILABLE');
  expect((await as(reviewer, 'BUYER', submit)).kind).toBe('UNAVAILABLE');
  expect((await as(reviewer, 'OBSERVE', submit)).kind).toBe('UNAVAILABLE');
  expect((await as(revoke(reviewer), 'DECIDE', submit)).kind).toBe('UNAVAILABLE');
  expect((await as(revoke(reviewer), 'DECIDE', lookup)).kind).toBe('UNAVAILABLE');
  grant.set('csrf', 'wrong');
  expect((await as(reviewer, 'DECIDE', submit)).kind).toBe('UNAVAILABLE');
  grant.set('csrf', reviewer.csrfToken);
  for (const other of [buyer, member('foreignApprover')]) {
    expect((await as({ ...other, csrfToken: reviewer.csrfToken }, 'DECIDE', submit)).kind).toBe(
      'UNAVAILABLE',
    );
  }
  expect(calls.map((call) => call.channel)).toEqual(['BUYER', 'OBSERVE', 'DECIDE']);
  expect(protocol.writes).toHaveLength(1);
  expect(protocol.issuanceCount).toBe(0);
});

it('keeps the ADR-070 production binding closed', () => {
  const { buyer, send } = scenario();
  const original = process.env.NODE_ENV;
  try {
    Object.assign(process.env, { NODE_ENV: 'production' });
    jest.isolateModules(() => {
      const prod = jest.requireActual<typeof import('@/server/rfq-approval-bindings')>(
        '@/server/rfq-approval-bindings',
      );
      expect(prod.approverTransportFor(buyer)).toBeNull();
      expect(() =>
        prod.withIsolatedRfqTransport(
          buyer,
          { mode: 'BUYER', fetchImpl: send('BUYER') },
          async () => {},
        ),
      ).toThrow('Isolated RFQ transport unavailable');
    });
  } finally {
    Object.assign(process.env, { NODE_ENV: original });
  }
});
