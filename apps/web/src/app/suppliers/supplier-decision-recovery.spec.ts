/**
 * @jest-environment node
 */
import { Children, isValidElement, type ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { sealSupplierBaseline } from '@/server/supplier-commands';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import type { SupplierDetail } from '@/server/suppliers';
import {
  readUnresolved,
  releaseToken,
  releaseUnresolved,
  useUnresolvedStore,
  type UnresolvedRequest,
} from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';

import SupplierPage from './[id]/page';
import { SupplierPendingNotices } from './UnresolvedSupplierNotice';
import {
  readQualificationDecision,
  readSupplierSuspension,
  submitApproveQualification,
  submitReinstateSupplier,
  submitRejectQualification,
  submitSuspendSupplier,
} from './supplier-actions';
import { decisionNotice, type DecisionNotice } from './supplier-decision-recovery';
import { IDLE_SUPPLIER_FORM } from './supplier-form-state';

const currentSession = jest.fn();
const jar = new Map<string, string>();
const setCookie = jest.fn((name: string, value: string) => jar.set(name, value));
jest.mock('@/server/current-session', () => ({ currentSession: () => currentSession() }));
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => ({ value: jar.get(name) }),
    set: setCookie,
  }),
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-test-only-decision-recovery-key',
  WEB_COOKIE_SECURE: 'true',
});

function reviewer(
  roles = ['UNION_ADMIN'],
  claims: Record<string, unknown> = {},
  organizationId = 'ORG-A',
): WebSession {
  return {
    subject: 'reviewer',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, {
      sub: 'reviewer',
      rasta_uid: 'USR_ORIGINAL',
      ...claims,
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-login',
    issuedAt: 1_900_000_000,
  };
}
const session = reviewer();
const supplierId = 'SUP_1';
const qualificationId = 'QUA_1';
const scope = supplierWriteScope(supplierId);
const path = `http://gateway.test:3000/v1/suppliers/${supplierId}`;
const decisionPath = `${path}/qualifications/${qualificationId}`;
const note = 'یادداشت خصوصی داور';
const reason = 'دلیل خصوصی رد درخواست';
const original = {
  id: qualificationId,
  capability: 'GOODS_SUPPLY',
  state: 'REJECTED',
  submittedAt: '2026-10-21T08:00:00.000Z',
  decidedAt: '2026-10-22T09:00:00.000Z',
  statement: 'شرح محرمانه',
  rejectionReason: reason,
  decisionNote: note,
  current: false,
  evidence: [],
  evidenceCount: 0,
} as const;
const newer = { id: 'QUA_2', state: 'APPROVED', submittedAt: '2026-10-23T08:00:00.000Z' };
const supplier: SupplierDetail = {
  id: supplierId,
  organizationId: 'ORG-SUP',
  displayName: 'پرونده آزمایشی',
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: ['GOODS_SUPPLY'],
  registeredAt: original.submittedAt,
  qualifications: [
    {
      ...original,
      ...newer,
      current: true,
      decidedAt: '2026-10-24T09:00:00.000Z',
      rejectionReason: null,
      evidence: [],
    },
    { ...original, evidence: [] },
    {
      ...original,
      id: 'QUA_OTHER',
      capability: 'WORKSHOP_SERVICE',
      submittedAt: '2026-10-25T08:00:00.000Z',
      evidence: [],
    },
  ],
  suspensions: [],
};
const receipt = {
  id: qualificationId,
  supplierId,
  capability: original.capability,
  state: original.state,
  decidedAt: original.decidedAt,
  supplierStatus: supplier.status,
  current: false,
};
const unavailable = { kind: 'UNAVAILABLE' };
const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
beforeEach(() => {
  jar.clear();
  setCookie.mockClear();
  useUnresolvedStore(memoryUnresolvedStore());
  currentSession.mockResolvedValue(session);
  gateway.mockReset().mockRejectedValue(new TypeError('connection lost'));
  jest.spyOn(globalThis, 'fetch').mockImplementation(gateway);
});
afterEach(() => {
  jest.restoreAllMocks();
  useUnresolvedStore();
});

function proof(csrf = session.csrfToken): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, csrf);
  return form;
}
describe.each(['SUSPEND', 'REINSTATE'] as const)('%s receipt', (command) => {
  const suspending = command === 'SUSPEND';
  const episode = {
    id: 'SSP_1',
    reason,
    suspendedAt: '2026-10-23T08:00:00.000Z',
    reinstatedAt: '2026-10-24T08:00:00.000Z',
    reinstatementNote: note,
    open: false,
  };
  const later = {
    ...episode,
    id: 'SSP_2',
    suspendedAt: '2026-10-25T08:00:00.000Z',
    reinstatedAt: suspending ? '2026-10-26T08:00:00.000Z' : null,
    reinstatementNote: suspending ? note : null,
    open: !suspending,
  };
  const record: SupplierDetail = {
    ...supplier,
    status: suspending ? 'ACTIVE' : 'SUSPENDED',
    qualifiedFor: suspending ? supplier.qualifiedFor : [],
    suspensions: [later, episode],
  };
  const result = {
    supplierId,
    command,
    suspensionId: episode.id,
    occurredAt: suspending ? episode.suspendedAt : episode.reinstatedAt,
    supplierStatus: record.status,
  };

  function send(): ReturnType<typeof submitSuspendSupplier> {
    const form = proof();
    form.set(SUBMISSION_FIELD, mintSubmissionId(session));
    form.set(
      BASELINE_FIELD,
      sealSupplierBaseline(session, {
        supplierId,
        command,
        qualificationId: null,
        suspensionId: suspending ? null : episode.id,
      }),
    );
    form.set('reason', suspending ? reason : note);
    const submitCommand = suspending ? submitSuspendSupplier : submitReinstateSupplier;
    return submitCommand(supplierId, IDLE_SUPPLIER_FORM, form);
  }

  async function uncertainWrite(): Promise<{
    token: string;
    request: UnresolvedRequest;
    correlationId: string;
  }> {
    const state = await send();
    const [url, init] = gateway.mock.calls.at(-1)!;
    const correlationId = new Headers(init?.headers).get('x-correlation-id');
    expect(url).toBe(`${path}/${command.toLowerCase()}`);
    expect(state).toEqual({
      kind: 'UNCONFIRMED',
      correlationId,
      recoveryToken: expect.any(String),
    });
    const pending = await readUnresolved(session, scope);
    if (pending.kind !== 'PENDING') throw new Error(pending.kind);
    if (state.kind !== 'UNCONFIRMED' || !state.recoveryToken || !correlationId)
      throw new Error('Missing suspension reference');
    return { token: state.recoveryToken, request: pending.request, correlationId };
  }

  it('recovers the original episode after a lost reply without repeating or releasing the write', async () => {
    const { token, request, correlationId } = await uncertainWrite();
    const data = proof();
    data.set('supplierOrganizationId', 'ORG-FORGED');
    data.set('suspensionId', later.id);
    data.set('correlationId', 'forged');
    data.set('release', releaseToken(session, scope, request));
    const read = () => readSupplierSuspension(supplierId, command, token, data);
    gateway.mockResolvedValueOnce(answer(record)).mockRejectedValueOnce(new Error(reason));
    expect(await read()).toEqual(unavailable);
    for (const attempt of [1, 2]) {
      gateway.mockResolvedValueOnce(answer(record)).mockResolvedValueOnce(answer(result));
      const recovered = await read();
      expect(recovered).toEqual({ kind: 'FOUND', receipt: result });
      expect(JSON.stringify(recovered)).not.toMatch(/محرمانه|خصوصی|USR_ORIGINAL|SSP_2/);
      expect(await send()).toMatchObject({ kind: 'UNCONFIRMED' });
      expect(gateway).toHaveBeenCalledTimes(3 + 2 * attempt);
      expect(await readUnresolved(session, scope)).toEqual({
        kind: 'PENDING',
        request,
        now: expect.any(Number),
      });
    }
    for (const index of [1, 3, 5]) {
      expect(gateway.mock.calls[index]).toEqual([path, expect.objectContaining({ method: 'GET' })]);
      const [url, init] = gateway.mock.calls[index + 1]!;
      expect(url).toBe(`${path}/suspensions/lookup`);
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
      expect(JSON.parse(String(init?.body))).toEqual({
        supplierOrganizationId: supplier.organizationId,
        command,
        correlationId,
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('retains the original reference for a command still in progress', async () => {
    const conflict = answer(
      {
        code: 'CONFLICT',
        message: reason,
        correlationId: 'upstream-only',
        timestamp: result.occurredAt,
      },
      409,
    );
    conflict.headers.set('retry-after', '5');
    gateway.mockResolvedValueOnce(conflict);
    const { token } = await uncertainWrite();
    gateway.mockResolvedValueOnce(answer(record)).mockResolvedValueOnce(answer(result));
    expect(await readSupplierSuspension(supplierId, command, token, proof())).toEqual({
      kind: 'FOUND',
      receipt: result,
    });
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid proofs, applicants, changed actors and misbound targets without a receipt read', async () => {
    const { token, request } = await uncertainWrite();
    const read = (data = proof()) => readSupplierSuspension(supplierId, command, token, data);
    expect(await read(new FormData())).toEqual(unavailable);
    expect(await read(proof('wrong'))).toEqual(unavailable);
    expect(await readSupplierSuspension('../SUP_1', command, token, proof())).toEqual(unavailable);
    expect(await readSupplierSuspension('SUP_2', command, token, proof())).toEqual(unavailable);
    expect(await readSupplierSuspension(supplierId, command, '', proof())).toEqual(unavailable);
    const oversized = 'x'.repeat(4097);
    expect(await readSupplierSuspension(supplierId, command, oversized, proof())).toEqual(
      unavailable,
    );
    // @ts-expect-error A caller can bypass the client-side command union.
    expect(await readSupplierSuspension(supplierId, 'APPROVE', token, proof())).toEqual(
      unavailable,
    );
    for (const changed of [
      null,
      reviewer(['SUPPLIER']),
      reviewer(['AUDITOR', 'UNION_ADMIN']),
      reviewer(undefined, {}, 'ORG-B'),
      { ...session, csrfToken: 'other-login' },
    ]) {
      currentSession.mockResolvedValueOnce(changed);
      expect(await read(proof(changed?.csrfToken))).toEqual(unavailable);
    }
    expect(gateway).toHaveBeenCalledTimes(1);
    for (const changed of [
      reviewer(undefined, { rasta_uid: 'USR_OTHER' }),
      reviewer(undefined, { org_ids: [session.organizationId, supplier.organizationId] }),
    ]) {
      currentSession.mockResolvedValueOnce(changed);
      gateway.mockResolvedValueOnce(answer(record));
      expect(await read()).toEqual(unavailable);
    }
    gateway.mockResolvedValueOnce(answer({ ...record, id: 'SUP_2' }));
    expect(await read()).toEqual(unavailable);
    gateway.mockResolvedValueOnce(answer(record));
    expect(await readSupplierSuspension(supplierId, command, token + 'x', proof())).toEqual(
      unavailable,
    );
    gateway.mockResolvedValueOnce(answer(record));
    const opposite = suspending ? 'REINSTATE' : 'SUSPEND';
    expect(await readSupplierSuspension(supplierId, opposite, token, proof())).toEqual(unavailable);
    for (const call of gateway.mock.calls.slice(1)) {
      expect(call).toEqual([path, expect.objectContaining({ method: 'GET' })]);
    }
    expect(await readUnresolved(session, scope)).toEqual({
      kind: 'PENDING',
      request,
      now: expect.any(Number),
    });
  });

  it('drops a late receipt and refuses the same token against a replacement hold', async () => {
    const { token, request } = await uncertainWrite();
    const read = () => readSupplierSuspension(supplierId, command, token, proof());
    gateway.mockResolvedValueOnce(answer(record)).mockImplementationOnce(async () => {
      await releaseUnresolved(session, scope, releaseToken(session, scope, request));
      return answer(result);
    });
    expect(await read()).toEqual(unavailable);
    expect(await read()).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(3);
    const replacement = await uncertainWrite();
    gateway.mockResolvedValueOnce(answer(record));
    expect(await read()).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(5);
    expect(await readUnresolved(session, scope)).toEqual({
      kind: 'PENDING',
      request: replacement.request,
      now: expect.any(Number),
    });
  });
});

type Verb = 'approve' | 'reject';
function submit(
  verb: Verb,
): ReturnType<typeof submitApproveQualification> | ReturnType<typeof submitRejectQualification> {
  const form = proof();
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  form.set(
    BASELINE_FIELD,
    sealSupplierBaseline(session, {
      supplierId,
      qualificationId,
      suspensionId: null,
      command: verb === 'approve' ? 'APPROVE_QUALIFICATION' : 'REJECT_QUALIFICATION',
    }),
  );
  form.set('note', note);
  if (verb === 'approve') return submitApproveQualification(supplierId, IDLE_SUPPLIER_FORM, form);
  form.set('reason', reason);
  return submitRejectQualification(supplierId, IDLE_SUPPLIER_FORM, form);
}

async function lose(
  verb: Verb = 'reject',
  record = supplier,
): Promise<{ notice: DecisionNotice; request: UnresolvedRequest }> {
  // The live preflight must see the independent application before the reply
  // to the decision is lost. Later receipt reads observe the decided record.
  const application = {
    ...original,
    state: 'SUBMITTED',
    submittedBy: 'USR_APPLICANT',
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    rejectionReason: null,
  };
  const pendingDetail = { ...supplier, qualifiedFor: [], qualifications: [application] };
  const preflight = jest.fn(async () => answer(pendingDetail));
  jest.spyOn(globalThis, 'fetch').mockImplementationOnce(preflight);
  const state = await submit(verb);
  expect(preflight).toHaveBeenCalledTimes(1);
  expect(preflight).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'GET' }));
  const [url, init] = gateway.mock.calls.at(-1)!;
  const correlationId = new Headers(init?.headers).get('x-correlation-id');
  expect(url).toBe(`${decisionPath}/${verb}`);
  expect(state).toEqual({ kind: 'UNCONFIRMED', correlationId });
  const pending = await readUnresolved(session, scope);
  if (pending.kind !== 'PENDING') throw new Error(pending.kind);
  const notice = await decisionNotice(session, record, pending.request);
  if (!notice) throw new Error('Missing reviewer lookup');
  expect(notice).toEqual({ tag: expect.any(String), correlationId });
  return { notice, request: pending.request };
}

it.each(['approve', 'reject'] as const)(
  'recovers only the original %s, retaining both decision locks',
  async (verb) => {
    const approved = verb === 'approve';
    const record: SupplierDetail = approved
      ? {
          ...supplier,
          status: 'SUSPENDED',
          qualifiedFor: [],
          qualifications: [{ ...original, state: 'APPROVED', rejectionReason: null, evidence: [] }],
        }
      : supplier;
    const result = approved
      ? { ...receipt, state: 'APPROVED', supplierStatus: 'SUSPENDED' }
      : receipt;
    const { notice, request } = await lose(verb, record);
    expect(setCookie).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        path: '/suppliers/SUP_1',
        maxAge: 1800,
      }),
    );
    const data = proof();
    data.set('supplierOrganizationId', 'ORG-FORGED');
    data.set('qualificationId', newer.id);
    data.set('capability', 'WORKSHOP_SERVICE');
    data.set('release', releaseToken(session, scope, request));
    gateway.mockResolvedValueOnce(answer(record)).mockResolvedValueOnce(answer(result));
    const recovered = await readQualificationDecision(supplierId, notice.tag, data);
    expect(recovered).toEqual({ kind: 'FOUND', receipt: result, ...(approved ? {} : { newer }) });
    expect(JSON.stringify([recovered, notice, ...jar.values()])).not.toMatch(
      /محرمانه|خصوصی|USR_ORIGINAL/,
    );
    const [, detail, lookup] = gateway.mock.calls;
    expect(detail).toEqual([path, expect.objectContaining({ method: 'GET' })]);
    expect(lookup).toEqual([
      `${decisionPath}/decision/lookup`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          supplierOrganizationId: supplier.organizationId,
          correlationId: notice.correlationId,
        }),
      }),
    ]);
    expect(new Headers(lookup?.[1]?.headers).has('idempotency-key')).toBe(false);
    expect(await readUnresolved(session, scope)).toEqual({
      kind: 'PENDING',
      request,
      now: expect.any(Number),
    });
    for (const command of ['approve', 'reject'] as const) {
      expect(await submit(command)).toMatchObject({ kind: 'UNCONFIRMED' });
    }
    expect(gateway).toHaveBeenCalledTimes(3);
  },
);

it('restores the reviewer action on reload only while its private reference is available', async () => {
  const { notice } = await lose();
  function pendingNotices(tree: ReactNode): unknown[] {
    return Children.toArray(tree).flatMap((node) => {
      if (!isValidElement<{ children?: ReactNode; decision?: DecisionNotice | null }>(node))
        return [];
      return node.type === SupplierPendingNotices
        ? [node.props.decision]
        : pendingNotices(node.props.children);
    });
  }
  async function reload(): Promise<unknown[]> {
    gateway.mockResolvedValueOnce(answer(supplier));
    const page = await SupplierPage({
      params: Promise.resolve({ id: supplierId }),
      searchParams: Promise.resolve(boundQuery(session)),
    });
    return pendingNotices(page);
  }
  expect(await reload()).toEqual([notice]);
  jar.clear();
  expect(await reload()).toEqual([null]);
  expect(gateway.mock.calls.slice(1).map(([url]) => url)).toEqual([path, path]);
});

it('distinguishes an original approval from a later approval for the same capability', async () => {
  const record: SupplierDetail = {
    ...supplier,
    status: 'SUSPENDED',
    qualifiedFor: [],
    qualifications: [
      { ...original, state: 'APPROVED', rejectionReason: null, evidence: [] },
      { ...supplier.qualifications[0]!, current: false },
    ],
  };
  const { notice } = await lose('approve', record);
  const result = { ...receipt, state: 'APPROVED', supplierStatus: 'SUSPENDED' };
  gateway.mockResolvedValueOnce(answer(record)).mockResolvedValueOnce(answer(result));
  expect(await readQualificationDecision(supplierId, notice.tag, proof())).toEqual({
    kind: 'FOUND',
    receipt: result,
    newer,
  });
});

it('keeps a verified receipt but omits ambiguous or unsafe later applications', async () => {
  const { notice } = await lose();
  const correction = supplier.qualifications[0]!;
  for (const history of [
    [{ ...correction, id: note }],
    [{ ...correction, state: reason }],
    [correction, { ...correction, id: 'QUA_TIE' }],
    [correction, { ...correction, submittedAt: original.submittedAt }],
  ]) {
    gateway
      .mockResolvedValueOnce(answer({ ...supplier, qualifications: [original, ...history] }))
      .mockResolvedValueOnce(answer(receipt));
    expect(await readQualificationDecision(supplierId, notice.tag, proof())).toEqual({
      kind: 'FOUND',
      receipt,
    });
  }
});

it('rejects missing sessions, invalid proofs, stale scopes and changed reviewers before reading a supplier', async () => {
  const { notice, request } = await lose();
  const read = (sessionProof = proof()) =>
    readQualificationDecision(supplierId, notice.tag, sessionProof);
  expect(await read(new FormData())).toEqual(unavailable);
  expect(await read(proof('wrong'))).toEqual(unavailable);
  expect(await readQualificationDecision('SUP_2', notice.tag, proof())).toEqual(unavailable);
  expect(await readQualificationDecision('../SUP_1', notice.tag, proof())).toEqual(unavailable);
  expect(await readQualificationDecision(supplierId, '', proof())).toEqual(unavailable);
  for (const changed of [
    null,
    reviewer(['AUDITOR', 'UNION_ADMIN']),
    reviewer(['SUPPLIER']),
    reviewer(undefined, { rasta_uid: 'USR_OTHER' }),
    reviewer(undefined, {}, 'ORG-B'),
    { ...session, csrfToken: 'other-login' },
  ]) {
    currentSession.mockResolvedValueOnce(changed);
    expect(await read(proof(changed?.csrfToken))).toEqual(unavailable);
    if (changed) expect(await decisionNotice(changed, supplier, request)).toBeNull();
  }
  const [key] = jar.keys();
  jar.set(key!, JSON.stringify({ qualificationId: newer.id, token: 'invalid' }));
  expect(await read()).toEqual(unavailable);
  jar.set(key!, '{');
  expect(await read()).toEqual(unavailable);
  jar.clear();
  expect(await read()).toEqual(unavailable);
  expect(await decisionNotice(session, supplier, request)).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(await readUnresolved(session, scope)).toEqual({
    kind: 'PENDING',
    request,
    now: expect.any(Number),
  });
});

it('denies members, mismatched records, ambiguous originals and unknown capabilities before lookup', async () => {
  const { notice, request } = await lose();
  const member = reviewer(undefined, {
    org_ids: [session.organizationId, supplier.organizationId],
  });
  expect(await decisionNotice(member, supplier, request)).toBeNull();
  currentSession.mockResolvedValueOnce(member);
  for (const record of [
    supplier,
    { ...supplier, id: 'SUP_2' },
    { ...supplier, qualifications: [supplier.qualifications[0]] },
    { ...supplier, qualifications: [...supplier.qualifications, original] },
    { ...supplier, qualifications: [{ ...original, capability: note }] },
  ]) {
    gateway.mockResolvedValueOnce(answer(record));
    expect(await readQualificationDecision(supplierId, notice.tag, proof())).toEqual(unavailable);
  }
  expect(gateway.mock.calls.slice(1).map(([url]) => url)).toEqual([path, path, path, path, path]);
});

it('retries the same private lookup after denial or an outage, without disclosing the correction on a miss', async () => {
  const { notice } = await lose();
  const read = () => readQualificationDecision(supplierId, notice.tag, proof());
  gateway
    .mockResolvedValueOnce(answer(supplier))
    .mockResolvedValueOnce(answer({ message: note }, 403));
  expect(await read()).toEqual(unavailable);
  gateway.mockResolvedValueOnce(answer(supplier)).mockRejectedValueOnce(new Error(reason));
  expect(await read()).toEqual(unavailable);
  gateway.mockResolvedValueOnce(answer(supplier)).mockResolvedValueOnce(answer(receipt));
  expect(await read()).toEqual({ kind: 'FOUND', receipt, newer });
  expect(gateway.mock.calls.slice(1).map(([url]) => url)).toEqual(
    Array(3)
      .fill([path, `${decisionPath}/decision/lookup`])
      .flat(),
  );
});

it('refuses a late result and a stale tab after a different hold replaces the original', async () => {
  const { notice, request } = await lose();
  gateway.mockResolvedValueOnce(answer(supplier)).mockImplementationOnce(async () => {
    await releaseUnresolved(session, scope, releaseToken(session, scope, request));
    return answer(receipt);
  });
  expect(await readQualificationDecision(supplierId, notice.tag, proof())).toEqual(unavailable);
  const replacement = await lose();
  expect(replacement.notice.tag).not.toBe(notice.tag);
  expect(await readQualificationDecision(supplierId, notice.tag, proof())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(4);
  expect(await readUnresolved(session, scope)).toEqual({
    kind: 'PENDING',
    request: replacement.request,
    now: expect.any(Number),
  });
});
