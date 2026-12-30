/**
 * @jest-environment node
 */
import { createHmac } from 'node:crypto';
import { insurancePolicyReceiptProof } from '@rasta/contracts';
import type { RecordNotice } from '@/lib/asset-record-fields';
import { BASELINE_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import {
  policyHistoryAnchor,
  recordPolicyFormValues,
  sealAssetRecordBaseline,
  type AssetRecordKind,
} from '@/server/asset-records';
import { CSRF_FIELD } from '@/server/csrf';
import { readFlash } from '@/server/flash';
import { pageContext } from '@/server/page-context';
import { SUBMISSION_FIELD, mintSubmissionId } from '@/server/submission';
import type { WebSession } from '@/server/session';
import { withForgedMac } from '@/test/forged-token';

import { submitClaimReview } from './claim-review-actions';
import { IDLE_RECORD_FORM } from './record-form-state';
import { actingAccessToken } from '@/test/session-token';

/**
 * The two record forms' write path (EXP-002 slice 6). Mirrors
 * `lifecycle-actions.spec.ts`: the order is the assertion, each refusal proves
 * nothing was sent, and the asset a record goes to is the page's own — bound by
 * the form, named by the baseline the page signed for that form — and never a
 * field of it.
 */

const currentSession = jest.fn();
const recordInsurancePolicy = jest.fn();
const recordInspection = jest.fn();
const reviewInsuranceClaim = jest.fn();
const redirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

jest.mock('@/server/current-session', () => ({
  currentSession: () => currentSession(),
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/navigation', () => ({ redirect: (url: string) => redirect(url) }));
jest.mock('@/server/asset-records', () => {
  const actual = jest.requireActual('@/server/asset-records');
  return {
    ...actual,
    recordInsurancePolicy: (...args: unknown[]) => recordInsurancePolicy(...args),
    recordInspection: (...args: unknown[]) => recordInspection(...args),
    reviewInsuranceClaim: (...args: unknown[]) => reviewInsuranceClaim(...args),
  };
});

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const actions = require('./record-actions') as typeof import('./record-actions');

const SESSION = {
  subject: 'user-1',
  username: 'manager',
  organizationId: 'ORG-DEH-0001',
  accessToken: actingAccessToken('ORG-DEH-0001', ['FLEET_MANAGER']),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

const ASSET_ID = 'AST_01J00000000000000000000000';
const OTHER_ASSET_ID = 'AST_01J00000000000000000000099';

interface Case {
  readonly name: string;
  readonly record: AssetRecordKind;
  readonly submit: (assetId: string, form: FormData) => Promise<unknown>;
  readonly send: jest.Mock;
  /** What a valid post of this form carries. */
  readonly valid: Record<string, string>;
  /** The body the service takes for `valid`. */
  readonly body: Record<string, unknown>;
  readonly notice: RecordNotice;
}

const POLICY_BODY = {
  policyNumber: 'POL-1405-77',
  insurerName: 'بیمه ایران',
  coverage: 'THIRD_PARTY',
  premiumMinor: '120000000',
  validFrom: '2026-09-30T20:30:00.000Z',
  validTo: '2027-09-30T20:30:00.000Z',
} as const;

const CASES: readonly Case[] = [
  {
    name: 'record a policy',
    record: 'policy',
    submit: (assetId, form) => actions.submitRecordPolicy(assetId, IDLE_RECORD_FORM, form),
    send: recordInsurancePolicy,
    valid: {
      policyNumber: 'POL-1405-77',
      insurerName: 'بیمه ایران',
      coverage: 'THIRD_PARTY',
      premium: '۱۲۰٬۰۰۰٬۰۰۰',
      insuredValue: '',
      validFrom: '2026-10-01',
      validTo: '2027-10-01',
    },
    body: POLICY_BODY,
    notice: 'policyRecorded',
  },
  {
    name: 'record an inspection',
    record: 'inspection',
    submit: (assetId, form) => actions.submitRecordInspection(assetId, IDLE_RECORD_FORM, form),
    send: recordInspection,
    valid: {
      certificateNo: 'INSP-4471',
      centerName: 'مرکز معاینه فنی شمال',
      inspectedAt: '2026-09-20',
      validTo: '2027-09-20',
      result: 'PASSED',
      notes: '',
    },
    body: {
      centerName: 'مرکز معاینه فنی شمال',
      certificateNo: 'INSP-4471',
      inspectedAt: '2026-09-19T20:30:00.000Z',
      result: 'PASSED',
      validTo: '2027-09-19T20:30:00.000Z',
    },
    notice: 'inspectionRecorded',
  },
];

/** What the page signs beside a form: this session, `assetId` (the page's by default), this form. */
const baselineFor = (testCase: Case, assetId: string = ASSET_ID): string =>
  sealAssetRecordBaseline(SESSION, { assetId, record: testCase.record });

function formData(
  testCase: Case,
  fields: Record<string, string> = testCase.valid,
  options: { csrf?: string | null; submission?: string | null; baseline?: string | null } = {},
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const csrf = options.csrf === undefined ? SESSION.csrfToken : options.csrf;
  if (csrf !== null) form.set(CSRF_FIELD, csrf);
  const submission =
    options.submission === undefined ? mintSubmissionId(SESSION) : options.submission;
  if (submission !== null) form.set(SUBMISSION_FIELD, submission);
  const baseline = options.baseline === undefined ? baselineFor(testCase) : options.baseline;
  if (baseline !== null) form.set(BASELINE_FIELD, baseline);
  return form;
}

const redirectedTo = async (promise: Promise<unknown>): Promise<URL> => {
  const error = await promise.then(
    () => {
      throw new Error('expected a redirect');
    },
    (caught: Error) => caught,
  );
  const match = /^NEXT_REDIRECT:(.*)$/.exec(error.message);
  if (!match) throw error;
  return new URL(match[1]!, 'http://localhost:3200');
};

beforeEach(() => {
  currentSession.mockResolvedValue(SESSION);
  for (const send of [recordInsurancePolicy, recordInspection]) {
    send.mockReset();
    send.mockResolvedValue({
      kind: 'CREATED',
      data: { id: 'REC_1' },
      correlationId: 'corr-sample',
    });
  }
  redirect.mockClear();
});

const sent = () => [recordInsurancePolicy, recordInspection].flatMap((m) => m.mock.calls);

describe('claim review decisions', () => {
  beforeEach(() => {
    reviewInsuranceClaim.mockReset();
  });

  function decisionForm(submissionId: string): FormData {
    const form = new FormData();
    form.set(CSRF_FIELD, SESSION.csrfToken);
    form.set(SUBMISSION_FIELD, submissionId);
    form.set('decision', 'APPROVED');
    form.set('approvedAmountMinor', '12000');
    form.set('notes', 'یادداشت بررسی خسارت');
    return form;
  }

  it.each([
    { kind: 'UNCONFIRMED', correlationId: 'COR-FIRST' },
    { kind: 'IN_PROGRESS', correlationId: 'COR-WAIT' },
  ] as const)('keeps the original $kind decision uncertain across session loss', async (state) => {
    const submissionId = mintSubmissionId(SESSION);
    const form = decisionForm(submissionId);
    const values = {
      notes: form.get('notes'),
      approvedAmountMinor: form.get('approvedAmountMinor'),
    };
    const previous =
      state.kind === 'IN_PROGRESS'
        ? { ...state, submissionId, values, retryAfterSeconds: 1 }
        : { ...state, submissionId };
    currentSession.mockResolvedValueOnce(null);

    const expected = { kind: 'UNCONFIRMED', correlationId: state.correlationId };
    await expect(submitClaimReview(previous, form)).resolves.toEqual(expected);
    await expect(submitClaimReview(previous, form)).resolves.toEqual(expected);
    expect(reviewInsuranceClaim).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('keeps a malformed retry uncertain without reflecting untrusted text', async () => {
    const previous = { kind: 'UNCONFIRMED', correlationId: 'private notes\nCOR-OTHER' } as const;
    await expect(submitClaimReview(previous, new FormData())).resolves.toEqual({
      kind: 'UNCONFIRMED',
      correlationId: '-',
    });
    expect(reviewInsuranceClaim).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('does not post the same decision again when the session returns', async () => {
    const form = decisionForm(mintSubmissionId(SESSION));
    const unknown = { kind: 'UNCONFIRMED', correlationId: 'COR-DECISION' } as const;
    reviewInsuranceClaim.mockResolvedValueOnce(unknown);
    const first = await submitClaimReview(null, form);
    expect(first).toEqual(unknown);
    expect(reviewInsuranceClaim).toHaveBeenCalledWith(SESSION, form);

    currentSession.mockResolvedValueOnce(null);
    const retry = await submitClaimReview(first, form);
    expect(retry).toEqual(unknown);
    await expect(submitClaimReview(retry, form)).resolves.toEqual(unknown);
    expect(reviewInsuranceClaim).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('refuses a first decision without a session before posting', async () => {
    currentSession.mockResolvedValue(null);
    await expect(submitClaimReview(null, decisionForm(mintSubmissionId(SESSION)))).resolves.toEqual(
      {
        kind: 'REFUSED',
        reason: 'NO_SESSION',
        message: SESSION_REFUSAL_MESSAGES.NO_SESSION,
      },
    );
    expect(reviewInsuranceClaim).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe.each(CASES)('$name', (testCase) => {
  const submit = (form: FormData) => testCase.submit(ASSET_ID, form);

  describe('what is refused before anything is sent', () => {
    it('refuses a post with no session', async () => {
      currentSession.mockResolvedValue(null);
      expect(await submit(formData(testCase))).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
      expect(sent()).toHaveLength(0);
    });

    it.each([null, 'someone-elses'])('refuses CSRF token %j', async (csrf) => {
      expect(await submit(formData(testCase, undefined, { csrf }))).toEqual({
        kind: 'REFUSED',
        reason: 'CSRF',
      });
      expect(sent()).toHaveLength(0);
    });

    it('refuses a submission id the client chose, one never issued, and one minted for somebody else', async () => {
      for (const submission of [
        null,
        'chosen-by-the-client',
        `sub_${'A'.repeat(38)}`,
        mintSubmissionId({ ...SESSION, subject: 'someone-else' }),
        mintSubmissionId({ ...SESSION, csrfToken: 'the-token-before-re-login' }),
      ]) {
        expect(await submit(formData(testCase, undefined, { submission }))).toEqual({
          kind: 'REFUSED',
          reason: 'SUBMISSION',
        });
      }
      expect(sent()).toHaveLength(0);
    });

    it('checks the session, then CSRF, then the submission id, then the form, in that order', async () => {
      // Everything wrong at once: the first check names the refusal.
      const everything = formData(
        testCase,
        { policyNumber: '', certificateNo: '' },
        {
          csrf: 'wrong',
          submission: 'wrong',
        },
      );
      expect(await submit(everything)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
      currentSession.mockResolvedValue(null);
      expect(await submit(everything)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
      currentSession.mockResolvedValue(SESSION);
      const badSubmission = formData(
        testCase,
        { policyNumber: '', certificateNo: '' },
        {
          submission: 'wrong',
        },
      );
      expect(await submit(badSubmission)).toEqual({ kind: 'REFUSED', reason: 'SUBMISSION' });
      const badBaseline = formData(
        testCase,
        { policyNumber: '', certificateNo: '' },
        { baseline: 'wrong' },
      );
      // The baseline before the form: an invalid form with a bad baseline is refused, not parsed.
      expect(await submit(badBaseline)).toEqual({ kind: 'REFUSED', reason: 'BASELINE' });
      expect(sent()).toHaveLength(0);
    });

    it('refuses a baseline that is missing, forged, somebody else’s, from an earlier login or minted for the other form', async () => {
      const other = CASES.find((candidate) => candidate.record !== testCase.record)!;
      const genuine = baselineFor(testCase);
      for (const baseline of [
        null,
        'chosen-by-the-client',
        withForgedMac(genuine),
        sealAssetRecordBaseline(
          { ...SESSION, subject: 'someone-else' },
          { assetId: ASSET_ID, record: testCase.record },
        ),
        sealAssetRecordBaseline(
          { ...SESSION, csrfToken: 'the-token-before-re-login' },
          { assetId: ASSET_ID, record: testCase.record },
        ),
        baselineFor(other),
      ]) {
        expect(await submit(formData(testCase, undefined, { baseline }))).toEqual({
          kind: 'REFUSED',
          reason: 'BASELINE',
        });
      }
      expect(sent()).toHaveLength(0);
    });

    it('refuses another asset’s genuine baseline, and an action bound to another asset than the baseline names', async () => {
      // The other machine's page gave this person a real baseline; posted in this
      // page's form it does not act here.
      expect(
        await submit(
          formData(testCase, undefined, { baseline: baselineFor(testCase, OTHER_ASSET_ID) }),
        ),
      ).toEqual({ kind: 'REFUSED', reason: 'BASELINE' });
      // The bound id is sent by the browser: rewritten to another asset, it no
      // longer matches what the page signed.
      expect(await testCase.submit(OTHER_ASSET_ID, formData(testCase))).toEqual({
        kind: 'REFUSED',
        reason: 'BASELINE',
      });
      expect(sent()).toHaveLength(0);
    });
  });

  describe('what is sent, and to which asset', () => {
    it('sends to the page’s own asset, however the form is rewritten', async () => {
      const tampered = formData(testCase, {
        ...testCase.valid,
        assetId: OTHER_ASSET_ID,
        id: OTHER_ASSET_ID,
        asset: OTHER_ASSET_ID,
      });
      await redirectedTo(submit(tampered));

      expect(testCase.send).toHaveBeenCalledTimes(1);
      const args = testCase.send.mock.calls[0]!;
      expect(args[0]).toBe(SESSION);
      expect(args[1]).toBe(ASSET_ID);
      expect(JSON.stringify(args)).not.toContain(OTHER_ASSET_ID);
    });

    it('binds each page’s action to its own asset: two assets of one session each get their own record', async () => {
      await redirectedTo(testCase.submit(ASSET_ID, formData(testCase)));
      await redirectedTo(
        testCase.submit(
          OTHER_ASSET_ID,
          formData(testCase, undefined, { baseline: baselineFor(testCase, OTHER_ASSET_ID) }),
        ),
      );
      expect(testCase.send.mock.calls.map((call) => call[1])).toEqual([ASSET_ID, OTHER_ASSET_ID]);
    });

    it('sends the body the service takes, and nothing the person typed beyond the form’s own fields', async () => {
      await redirectedTo(
        submit(
          formData(testCase, {
            ...testCase.valid,
            role: 'SYSTEM_ADMIN',
            [testCase.record === 'inspection' ? 'documentId' : 'documentRefId']: 'DOC_1',
          }),
        ),
      );
      expect(testCase.send.mock.calls[0]![2]).toEqual(testCase.body);
      expect(JSON.stringify(testCase.send.mock.calls[0])).not.toMatch(/SYSTEM_ADMIN|DOC_1/);
    });

    it('sends the submission id the form carried, as the replay key', async () => {
      const submission = mintSubmissionId(SESSION);
      await redirectedTo(submit(formData(testCase, undefined, { submission })));
      expect(testCase.send.mock.calls[0]![3]).toBe(submission);
    });

    it('lands on a fresh read of the asset, with a flash only this session can read for this asset', async () => {
      const target = await redirectedTo(submit(formData(testCase)));
      expect(target.pathname).toBe(`/assets/${ASSET_ID}`);
      if (testCase.record === 'inspection') {
        expect(target.hash).toBe('');
        expect(target.searchParams.has('policyFocus')).toBe(false);
      }
      const flash = target.searchParams.get('flash');
      expect(readFlash(SESSION, flash, ASSET_ID, [testCase.notice])).toBe(testCase.notice);
      expect(readFlash(SESSION, flash, OTHER_ASSET_ID, [testCase.notice])).toBeUndefined();
      expect(
        readFlash({ ...SESSION, subject: 'someone-else' }, flash, ASSET_ID, [testCase.notice]),
      ).toBeUndefined();
    });
  });

  describe('a double submit', () => {
    it.each(['ID only', 'different premium or result'])(
      'keeps the signed submission unconfirmed on fresh and replayed 201 replies with %s',
      async (mismatch) => {
        const gateway =
          jest.requireActual<typeof import('@/server/asset-records')>('@/server/asset-records');
        const reply =
          mismatch === 'ID only'
            ? { id: 'REC_1' }
            : {
                id: 'REC_1',
                daysUntilExpiry: 32,
                ...testCase.body,
                ...(testCase.record === 'policy'
                  ? { status: 'ACTIVE', insuredValueMinor: null, premiumMinor: '120000001' }
                  : { notes: null, result: 'FAILED' }),
              };
        const requests: Headers[] = [];
        const fetchImpl: typeof fetch = async (_url, init) => {
          requests.push(new Headers(init?.headers));
          return Response.json(reply, { status: 201 });
        };
        testCase.send.mockImplementation((session, assetId, body, key) =>
          testCase.record === 'policy'
            ? gateway.recordInsurancePolicy(session, assetId, body, key, fetchImpl)
            : gateway.recordInspection(session, assetId, body, key, fetchImpl),
        );
        const submission = mintSubmissionId(SESSION);
        const form = formData(testCase, undefined, { submission });
        const first = await submit(form);
        const state = {
          kind: 'UNCONFIRMED',
          submissionId: submission,
          correlationId: requests[0]!.get('x-correlation-id')!,
        } as const;
        const expected =
          testCase.record === 'policy' ? { ...state, values: testCase.valid } : state;
        expect(first).toEqual(expected);
        if (testCase.record === 'policy') form.set('policyIntent', 'retry');
        const retry =
          testCase.record === 'policy'
            ? actions.submitRecordPolicy(
                ASSET_ID,
                { ...state, values: gateway.recordPolicyFormValues(form) },
                form,
              )
            : actions.submitRecordInspection(ASSET_ID, state, form);
        expect(await retry).toEqual(expected);
        expect(requests.map((headers) => headers.get('idempotency-key'))).toEqual([
          submission,
          submission,
        ]);
        for (const [index, headers] of requests.entries()) {
          expect(await testCase.send.mock.results[index]!.value).toEqual({
            kind: 'UNKNOWN_OUTCOME',
            correlationId: headers.get('x-correlation-id'),
          });
        }
        expect(redirect).not.toHaveBeenCalled();
      },
    );

    it('carries the same submission id both times, so the service answers the second with the first’s result', async () => {
      const submission = mintSubmissionId(SESSION);
      await redirectedTo(submit(formData(testCase, undefined, { submission })));
      await redirectedTo(submit(formData(testCase, undefined, { submission })));

      expect(testCase.send).toHaveBeenCalledTimes(2);
      const [first, second] = testCase.send.mock.calls;
      expect(first![3]).toBe(submission);
      expect(second![3]).toBe(submission);
      expect(second![2]).toEqual(first![2]);
      expect(second![1]).toBe(first![1]);
    });

    it('keeps the same submission id when it comes back with something to read', async () => {
      testCase.send.mockResolvedValue({
        kind: 'INVALID',
        fieldErrors: {},
        message: 'پیام',
        correlationId: 'corr-422',
      });
      const submission = mintSubmissionId(SESSION);
      expect(await submit(formData(testCase, undefined, { submission }))).toMatchObject({
        kind: 'INVALID',
        submissionId: submission,
        values: expect.objectContaining(testCase.valid),
        message: 'پیام',
      });
    });

    it.each([
      ['UNKNOWN_OUTCOME', { kind: 'UNKNOWN_OUTCOME', correlationId: 'c4' }],
      ['IN_PROGRESS', { kind: 'IN_PROGRESS', retryAfterSeconds: 1, correlationId: 'c4' }],
    ])(
      'says it does not know, never "nothing was saved", on %s — and the form can be sent again as it is',
      async (_name, result) => {
        testCase.send.mockResolvedValue(result);
        expect(await submit(formData(testCase))).toEqual({
          kind: 'UNCONFIRMED',
          correlationId: 'c4',
          submissionId: expect.any(String),
          ...(testCase.record === 'policy' ? { values: testCase.valid } : {}),
        });
        expect(redirect).not.toHaveBeenCalled();
      },
    );
  });

  describe('what the service answers', () => {
    it.each([
      [
        'FORBIDDEN',
        { kind: 'FORBIDDEN', correlationId: 'c1' },
        { kind: 'FORBIDDEN', correlationId: 'c1' },
      ],
      [
        'NOT_FOUND',
        { kind: 'NOT_FOUND', correlationId: 'c2' },
        { kind: 'NOT_FOUND', correlationId: 'c2' },
      ],
      [
        'UNAVAILABLE',
        { kind: 'UNAVAILABLE', status: 503, correlationId: 'c3' },
        { kind: 'FAILED', status: 503, correlationId: 'c3' },
      ],
    ])('says %s without claiming more than it knows', async (_name, result, state) => {
      testCase.send.mockResolvedValue(result);
      expect(await submit(formData(testCase))).toEqual(state);
      expect(redirect).not.toHaveBeenCalled();
    });

    it('answers a 404 for another organization’s asset exactly as for a missing one', async () => {
      testCase.send.mockResolvedValue({ kind: 'NOT_FOUND', correlationId: 'same-shape' });
      const ofAnotherTenant = await testCase.submit(ASSET_ID, formData(testCase));
      testCase.send.mockResolvedValue({ kind: 'NOT_FOUND', correlationId: 'same-shape' });
      const missing = 'AST_01J00000000000000000000123';
      const ofNothing = await testCase.submit(
        missing,
        formData(testCase, undefined, { baseline: baselineFor(testCase, missing) }),
      );
      expect(ofAnotherTenant).toEqual(ofNothing);
      expect(ofNothing).toMatchObject({ kind: 'NOT_FOUND' });
    });
  });
});

describe('policy draft preflight', () => {
  const policy = CASES[0]!;
  const values = { ...policy.valid, insuredValue: '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳' };
  const row = {
    ...POLICY_BODY,
    id: 'INS_01J00000000000000000000001',
    insuredValueMinor: '9007199254740993',
    status: 'ACTIVE',
    daysUntilExpiry: 362,
    verification: { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' },
  };

  it('only links a unique authorized full match, without sending draft terms or consuming the key', async () => {
    const anchor = policyHistoryAnchor(SESSION, ASSET_ID, row.id);
    const historyHref = `/assets/${ASSET_ID}?policyFocus=${anchor}&ctx=${pageContext(SESSION)}#${anchor}`;
    const form = formData(policy, values);
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    try {
      for (const [response, history] of [
        [Response.json([row]), 'MATCH'],
        [Response.json([{ ...row, premiumMinor: '120000001' }]), 'CONFLICT'],
        [Response.json([{ ...row, insuredValueMinor: '9007199254740992' }]), 'CONFLICT'],
        [Response.json([{ ...row, validFrom: '2026-09-29T20:30:00.000Z' }]), 'CONFLICT'],
        [Response.json([{ ...row, validTo: '2027-09-29T20:30:00.000Z' }]), 'CONFLICT'],
        [Response.json([{ ...row, coverage: 'BODY' }]), 'CONFLICT'],
        [Response.json([row, { ...row, id: 'INS_01J00000000000000000000002' }]), 'CONFLICT'],
        [Response.json([]), 'ABSENT'],
        [Response.json([{ ...row, verification: undefined }]), 'ABSENT'],
        [Response.json([{ ...row, assetId: OTHER_ASSET_ID }]), 'UNAVAILABLE'],
        [Response.json([{ ...row, organizationId: 'ORG-OTHER' }]), 'UNAVAILABLE'],
        [new Response(null, { status: 503 }), 'UNAVAILABLE'],
      ] as const) {
        read.mockResolvedValueOnce(response);
        expect(await actions.preflightPolicy(ASSET_ID, form)).toStrictEqual({
          history,
          ...(history === 'MATCH' ? { historyHref } : {}),
        });
        expect(read).toHaveBeenCalledTimes(1);
        const [url, init] = read.mock.calls[0]!;
        expect(String(url)).toBe(
          `http://gateway.test:3000/v1/assets/${ASSET_ID}/insurance-policies`,
        );
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
        expect(init?.body).toBeUndefined();
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${SESSION.accessToken}`);
        expect(headers.has('Idempotency-Key')).toBe(false);
        read.mockClear();
      }
      expect(sent()).toHaveLength(0);
      expect(redirect).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('refuses unbound, unauthorized, ambiguous and invalid drafts before gateway access', async () => {
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    try {
      const duplicate = formData(policy);
      duplicate.append('premium', '1');
      const missing = formData(policy);
      missing.delete('insuredValue');
      currentSession.mockResolvedValueOnce(null).mockResolvedValueOnce({
        ...SESSION,
        accessToken: actingAccessToken(SESSION.organizationId),
      });
      for (const form of [
        formData(policy),
        formData(policy),
        formData(policy, values, { csrf: 'invalid' }),
        formData(policy, values, { submission: null }),
        formData(policy, values, { baseline: baselineFor(policy, OTHER_ASSET_ID) }),
        formData(policy, { ...values, policyIntent: 'retry' }),
        duplicate,
        missing,
      ]) {
        expect(await actions.preflightPolicy(ASSET_ID, form)).toStrictEqual({
          history: 'UNAVAILABLE',
        });
      }
      expect(
        await actions.preflightPolicy(ASSET_ID, formData(policy, { ...values, premium: '-1' })),
      ).toMatchObject({ history: 'INVALID', fieldErrors: { premium: expect.any(String) } });
      expect(read).not.toHaveBeenCalled();
      expect(sent()).toHaveLength(0);
      expect(redirect).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });
});

describe('manual policy replay', () => {
  const policy = CASES[0]!;

  it('locates the verified receipt in reordered authorized history on fresh and replayed saves', async () => {
    const gateway =
      jest.requireActual<typeof import('@/server/asset-records')>('@/server/asset-records');
    const submission = mintSubmissionId(SESSION);
    const saved = {
      ...POLICY_BODY,
      id: 'INS_01J00000000000000000000001',
      insuredValueMinor: null,
      status: 'ACTIVE' as const,
      daysUntilExpiry: 362,
    };
    const receiptProof = insurancePolicyReceiptProof(
      SESSION.organizationId,
      ASSET_ID,
      submission,
      saved,
      SESSION.accessToken,
    );
    const write: typeof fetch = async () =>
      Response.json({ ...saved, receiptProof }, { status: 201 });
    recordInsurancePolicy.mockImplementation((session, assetId, body, key) =>
      gateway.recordInsurancePolicy(session, assetId, body, key, write),
    );
    const verification = { source: 'FIXTURE', result: 'MISMATCH', live: 'UNCONFIRMED' };
    const row = { ...saved, verification };
    const other = { ...saved, id: 'INS_OTHER', verification: { ...verification, result: 'MATCH' } };
    const last = { ...other, id: 'INS_LAST' };
    const read = jest.spyOn(globalThis, 'fetch');
    try {
      for (const history of [
        [other, row, last],
        [last, other, row],
      ]) {
        const target = await redirectedTo(
          policy.submit(ASSET_ID, formData(policy, policy.valid, { submission })),
        );
        expect(target.hash).toMatch(/^#policy-[\w-]{43}$/);
        expect(target.pathname).toBe(`/assets/${ASSET_ID}`);
        expect([...target.searchParams.keys()].sort()).toEqual(['ctx', 'flash', 'policyFocus']);
        expect(target.searchParams.get('ctx')).toBe(pageContext(SESSION));
        const anchor = gateway.policyHistoryAnchor(SESSION, ASSET_ID, saved.id);
        expect(target.searchParams.get('policyFocus')).toBe(anchor);
        expect(target.hash).toBe(`#${anchor}`);
        expect([...target.searchParams.values()]).not.toContain(saved.premiumMinor);
        expect(
          readFlash(SESSION, target.searchParams.get('flash'), ASSET_ID, [policy.notice]),
        ).toBe(policy.notice);
        for (const secret of [saved.policyNumber, saved.id, receiptProof, submission]) {
          expect(target.href).not.toContain(secret);
        }
        read.mockResolvedValueOnce(
          Response.json(
            history.map((item) => ({
              ...item,
              historyAnchor: target.hash.slice(1),
            })),
          ),
        );
        const policies = await gateway.fetchInsurancePolicies(SESSION, ASSET_ID);
        expect(policies?.kind).toBe('OK');
        if (policies?.kind !== 'OK') throw new Error('Expected authorized history');
        expect(policies.data.filter((item) => `#${item.historyAnchor}` === target.hash)).toEqual([
          expect.objectContaining({ id: saved.id, verification }),
        ]);
      }
      expect(recordInsurancePolicy.mock.calls.map((call) => call[3])).toEqual([
        submission,
        submission,
      ]);
    } finally {
      read.mockRestore();
    }
  });

  it('links only a unique exact history match after a lost reply and confirms only an explicit identical retry', async () => {
    const gateway =
      jest.requireActual<typeof import('@/server/asset-records')>('@/server/asset-records');
    const submission = mintSubmissionId(SESSION);
    const values = { ...policy.valid, premium: '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳' };
    const expectedBody = { ...POLICY_BODY, premiumMinor: '9007199254740993' };
    const policyId = 'INS_01J00000000000000000000001';
    const requests: { key: string; body: string }[] = [];
    const recorded = new Map<string, string>();
    const fetchImpl: typeof fetch = async (_url, init) => {
      const key = new Headers(init?.headers).get('idempotency-key')!;
      const body = String(init?.body);
      requests.push({ key, body });
      const stored = recorded.get(key);
      if (stored === undefined) {
        const view = {
          ...expectedBody,
          id: policyId,
          insuredValueMinor: null,
          status: 'ACTIVE' as const,
          daysUntilExpiry: 362,
        };
        const receiptProof = insurancePolicyReceiptProof(
          SESSION.organizationId,
          ASSET_ID,
          key,
          view,
          SESSION.accessToken,
        );
        recorded.set(key, JSON.stringify({ ...view, receiptProof }));
        throw new TypeError('lost reply');
      }
      return new Response(stored, { status: 201, headers: { 'Content-Type': 'application/json' } });
    };
    recordInsurancePolicy.mockImplementation((session, assetId, body, key) =>
      gateway.recordInsurancePolicy(session, assetId, body, key, fetchImpl),
    );

    const first = await actions.submitRecordPolicy(
      ASSET_ID,
      IDLE_RECORD_FORM,
      formData(policy, values, { submission }),
    );
    expect(first).toMatchObject({
      kind: 'UNCONFIRMED',
      submissionId: submission,
      values,
    });
    expect(redirect).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!.body)).toEqual(expectedBody);
    if (first.kind !== 'UNCONFIRMED' || !first.values || !first.submissionId) {
      throw new Error('Missing retry data');
    }
    const replay = formData(policy, first.values, { submission: first.submissionId });
    replay.set('policyIntent', 'refresh');
    const row = {
      ...expectedBody,
      id: policyId,
      insuredValueMinor: null,
      status: 'ACTIVE',
      daysUntilExpiry: 362,
      verification: { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' },
    };
    const second = { ...row, id: 'INS_01J00000000000000000000002' };
    const anchor = gateway.policyHistoryAnchor(SESSION, ASSET_ID, policyId);
    const historyHref = `/assets/${ASSET_ID}?policyFocus=${anchor}&ctx=${pageContext(SESSION)}#${anchor}`;
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    let checked: Awaited<ReturnType<typeof actions.submitRecordPolicy>> = first;
    try {
      for (const [response, history] of [
        [Response.json([row]), 'MATCH'],
        [Response.json([{ ...row, premiumMinor: '9007199254740992' }]), 'CONFLICT'],
        [Response.json([{ ...row, insuredValueMinor: '0' }]), 'CONFLICT'],
        [Response.json([{ ...row, validTo: POLICY_BODY.validFrom }]), 'CONFLICT'],
        [Response.json([{ ...row, coverage: 'BODY' }]), 'CONFLICT'],
        [Response.json([row, second]), 'CONFLICT'],
        [Response.json([{ ...second, insuredValueMinor: '0' }, row]), 'CONFLICT'],
        [Response.json([row, { ...second, verification: undefined }]), 'CONFLICT'],
        [Response.json([{ ...second, policyNumber: 'OTHER' }, row]), 'MATCH'],
        [
          Response.json([
            { ...row, insurerName: 'دیگر' },
            { ...second, policyNumber: 'OTHER' },
          ]),
          'ABSENT',
        ],
        [Response.json([{ ...row, verification: undefined }]), 'ABSENT'],
        [Response.json([{ ...row, assetId: OTHER_ASSET_ID }]), 'UNAVAILABLE'],
        [Response.json([{ ...row, organizationId: 'ORG-OTHER' }]), 'UNAVAILABLE'],
        [Response.json([]), 'ABSENT'],
        [Response.json([row]), 'MATCH'],
        [Response.json([row, row]), 'UNAVAILABLE'],
        [Response.json([{ ...row, insuredValueMinor: undefined }]), 'UNAVAILABLE'],
        [new Response(null, { status: 403 }), 'UNAVAILABLE'],
        [new Response(null, { status: 404 }), 'UNAVAILABLE'],
        [new Response(null, { status: 503 }), 'UNAVAILABLE'],
      ] as const) {
        read.mockResolvedValueOnce(response);
        checked = await actions.submitRecordPolicy(ASSET_ID, checked, replay);
        expect(checked).toStrictEqual({
          ...first,
          history,
          ...(history === 'MATCH' ? { historyHref } : {}),
        });
        expect(read).toHaveBeenCalledTimes(1);
        const [url, init] = read.mock.calls[0]!;
        expect(String(url)).toBe(
          `http://gateway.test:3000/v1/assets/${ASSET_ID}/insurance-policies`,
        );
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
        expect(init?.body).toBeUndefined();
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${SESSION.accessToken}`);
        expect(headers.has('Idempotency-Key')).toBe(false);
        read.mockClear();
        if (checked.history === 'MATCH') {
          const link = new URL(checked.historyHref, 'http://localhost:3200');
          read.mockResolvedValueOnce(Response.json([row]));
          const policies = await gateway.fetchInsurancePolicies(
            SESSION,
            link.pathname.slice('/assets/'.length),
          );
          expect(policies).toMatchObject({
            kind: 'OK',
            data: [{ historyAnchor: link.hash.slice(1) }],
          });
          expect(read).toHaveBeenCalledTimes(1);
          expect(read.mock.calls[0]![1]).toMatchObject({ method: 'GET', cache: 'no-store' });
          read.mockClear();
        }
        expect(requests).toHaveLength(1);
        expect(redirect).not.toHaveBeenCalled();
      }
    } finally {
      read.mockRestore();
    }
    replay.set('policyIntent', 'retry');
    const target = await redirectedTo(actions.submitRecordPolicy(ASSET_ID, checked, replay));
    expect(requests[0]!.key).toBe(submission);
    expect(requests).toEqual([requests[0], requests[0]]);
    expect(recorded.size).toBe(1);
    expect(target.hash).toBe(`#${anchor}`);
    expect(readFlash(SESSION, target.searchParams.get('flash'), ASSET_ID, [policy.notice])).toBe(
      policy.notice,
    );
  });

  it('refuses ambiguous intents and stale or changed history requests before any gateway call', async () => {
    const submission = mintSubmissionId(SESSION);
    const values = { ...policy.valid, insuredValue: '9007199254740993' };
    const held = {
      kind: 'UNCONFIRMED',
      correlationId: 'lost',
      submissionId: submission,
      values: recordPolicyFormValues(formData(policy, values)),
    } as const;
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    try {
      const valid = formData(policy, values, { submission });
      const unavailable = { ...held, history: 'UNAVAILABLE' };
      expect(await actions.submitRecordPolicy(ASSET_ID, held, valid)).toEqual(unavailable);
      valid.set('policyIntent', 'refresh');
      expect(await actions.submitRecordPolicy(ASSET_ID, IDLE_RECORD_FORM, valid)).toEqual({
        kind: 'REFUSED',
        reason: 'SUBMISSION',
      });
      const ambiguous = formData(policy, values, { submission });
      ambiguous.set('policyIntent', 'retry');
      for (const form of [
        ambiguous,
        formData(policy, values, { submission, csrf: null }),
        formData(policy, values, { submission, baseline: baselineFor(policy, OTHER_ASSET_ID) }),
        formData(policy, values),
        formData(policy, { ...values, insuredValue: '9007199254740992' }, { submission }),
      ]) {
        form.append('policyIntent', 'refresh');
        expect(await actions.submitRecordPolicy(ASSET_ID, held, form)).toEqual(unavailable);
      }
      currentSession.mockResolvedValue({
        ...SESSION,
        accessToken: actingAccessToken(SESSION.organizationId),
      });
      expect(await actions.submitRecordPolicy(ASSET_ID, held, valid)).toEqual(unavailable);
      expect(read).not.toHaveBeenCalled();
      expect(sent()).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it('checks only fresh, row-bound document evidence after a lost reply without replaying the write', async () => {
    recordInsurancePolicy.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    const submission = mintSubmissionId(SESSION);
    const values = { ...policy.valid, documentId: 'DOC_POLICY' };
    const first = await actions.submitRecordPolicy(
      ASSET_ID,
      IDLE_RECORD_FORM,
      formData(policy, values, { submission }),
    );
    expect(first).toMatchObject({ kind: 'UNCONFIRMED', submissionId: submission, values });
    const refresh = formData(policy, { ...values, policyIntent: 'refresh' }, { submission });
    const row = {
      ...POLICY_BODY,
      id: 'INS_01J00000000000000000000001',
      insuredValueMinor: null,
      status: 'ACTIVE',
      daysUntilExpiry: 362,
      verification: { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' },
    };
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    const seen = new Set<string>();
    let checked = first;
    try {
      for (const [result, history, documentLink] of [
        ['LINKED', 'MATCH', 'LINKED'],
        ['DENIED', 'UNAVAILABLE', 'UNKNOWN'],
        ['ABSENT', 'MATCH', 'ABSENT'],
        ['DIFFERENT', 'MATCH', 'DIFFERENT'],
        ['MISSING', 'MATCH', 'UNKNOWN'],
        ['STALE', 'MATCH', 'UNKNOWN'],
        ['OTHER_ROW', 'MATCH', 'UNKNOWN'],
        ['EXTRA', 'MATCH', 'UNKNOWN'],
        ['TERMS_CHANGED', 'CONFLICT', 'UNKNOWN'],
        ['PRIOR_OWNER', 'ABSENT', 'UNKNOWN'],
        ['TRANSFERRED', 'UNAVAILABLE', 'UNKNOWN'],
      ] as const) {
        read.mockImplementationOnce(async (input) => {
          const checkId = new URL(String(input)).searchParams.get('checkId');
          const link = { checkId, policyId: row.id, result: 'LINKED' };
          const linked = { ...row, documentLink: link };
          switch (result) {
            case 'DENIED':
              return new Response(null, { status: 403 });
            case 'TRANSFERRED':
              return new Response(null, { status: 404 });
            case 'MISSING':
              return Response.json([row]);
            case 'STALE':
              return Response.json([{ ...row, documentLink: { ...link, checkId: [...seen][0] } }]);
            case 'OTHER_ROW':
              return Response.json([{ ...row, documentLink: { ...link, policyId: 'OTHER' } }]);
            case 'EXTRA':
              return Response.json([
                { ...row, documentLink: { ...link, documentId: 'DOC_PRIVATE' } },
              ]);
            case 'TERMS_CHANGED':
              return Response.json([{ ...linked, insuredValueMinor: '0' }]);
            case 'PRIOR_OWNER':
              return Response.json([{ ...linked, verification: undefined }]);
            default:
              return Response.json([{ ...row, documentLink: { ...link, result } }]);
          }
        });
        checked = await actions.submitRecordPolicy(ASSET_ID, checked, refresh);
        expect(checked).toMatchObject({ ...first, history, documentLink });
        expect(JSON.stringify(checked)).not.toContain('DOC_PRIVATE');
        expect(read).toHaveBeenCalledTimes(1);
        const [url, init] = read.mock.calls[0]!;
        const checkId = new URL(String(url)).searchParams.get('checkId')!;
        expect(checkId).toBeTruthy();
        expect(seen.has(checkId)).toBe(false);
        seen.add(checkId);
        const proof = createHmac('sha256', SESSION.accessToken)
          .update(
            JSON.stringify([
              'rasta:insurance-document:v1',
              SESSION.organizationId,
              ASSET_ID,
              checkId,
              values.documentId,
            ]),
          )
          .digest('base64url');
        expect(String(url)).toBe(
          `http://gateway.test:3000/v1/assets/${ASSET_ID}/insurance-policies?checkId=${checkId}&documentCheck=${proof}`,
        );
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
        expect(init?.body).toBeUndefined();
        expect(new Headers(init?.headers).has('Idempotency-Key')).toBe(false);
        expect(recordInsurancePolicy).toHaveBeenCalledTimes(1);
        expect(redirect).not.toHaveBeenCalled();
        read.mockClear();
      }
    } finally {
      read.mockRestore();
    }
  });

  it('holds the original policy document and key through a lost reply and an explicit retry', async () => {
    recordInsurancePolicy.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    const submission = mintSubmissionId(SESSION);
    const values = { ...policy.valid, documentId: 'DOC_POLICY' };
    const first = await actions.submitRecordPolicy(
      ASSET_ID,
      IDLE_RECORD_FORM,
      formData(policy, values, { submission }),
    );
    expect(first).toMatchObject({ kind: 'UNCONFIRMED', submissionId: submission, values });
    for (const documentId of ['', 'DOC_OTHER']) {
      const changed = formData(
        policy,
        { ...values, documentId, policyIntent: 'retry' },
        { submission },
      );
      expect(await actions.submitRecordPolicy(ASSET_ID, first, changed)).toEqual(first);
    }
    expect(recordInsurancePolicy).toHaveBeenCalledTimes(1);
    const retry = formData(policy, { ...values, policyIntent: 'retry' }, { submission });
    expect(await actions.submitRecordPolicy(ASSET_ID, first, retry)).toEqual(first);
    const request = [
      SESSION,
      ASSET_ID,
      { ...policy.body, documentId: values.documentId },
      submission,
    ];
    expect(recordInsurancePolicy.mock.calls).toEqual([request, request]);
  });

  it('keeps the unresolved policy without sending a changed amount or a fresh key', async () => {
    recordInsurancePolicy.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    const submission = mintSubmissionId(SESSION);
    const first = await actions.submitRecordPolicy(
      ASSET_ID,
      IDLE_RECORD_FORM,
      formData(policy, policy.valid, { submission }),
    );
    for (const form of [
      formData(policy, { ...policy.valid, premium: '1' }, { submission }),
      formData(policy),
    ]) {
      form.set('policyIntent', 'retry');
      expect(await actions.submitRecordPolicy(ASSET_ID, first, form)).toEqual(first);
    }
    expect(recordInsurancePolicy).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    ['new login', { ...SESSION, csrfToken: 'next-login' }],
    [
      'other organization',
      { ...SESSION, organizationId: 'ORG-2', accessToken: actingAccessToken('ORG-2') },
    ],
  ] as const)('does not replay or disclose the held policy to a %s', async (_label, other) => {
    recordInsurancePolicy.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    const submission = mintSubmissionId(SESSION);
    const first = await actions.submitRecordPolicy(
      ASSET_ID,
      IDLE_RECORD_FORM,
      formData(policy, policy.valid, { submission }),
    );
    currentSession.mockResolvedValue(other);
    for (const key of [submission, mintSubmissionId(other)]) {
      const form = formData(policy, policy.valid, {
        submission: key,
        csrf: other.csrfToken,
        baseline: sealAssetRecordBaseline(other, { assetId: ASSET_ID, record: 'policy' }),
      });
      for (const intent of ['refresh', 'retry']) {
        form.set('policyIntent', intent);
        expect(await actions.submitRecordPolicy(ASSET_ID, first, form)).toEqual({
          kind: 'UNCONFIRMED',
          correlationId: 'lost',
        });
      }
    }
    expect(recordInsurancePolicy).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('record a policy: what the form itself catches', () => {
  const policy = CASES[0]!;
  const submit = (form: FormData) => policy.submit(ASSET_ID, form);

  it.each([
    ['no policy number', { policyNumber: ' ' }, 'policyNumber'],
    ['a short policy number', { policyNumber: 'ab' }, 'policyNumber'],
    ['no insurer', { insurerName: '' }, 'insurerName'],
    ['no coverage', { coverage: '' }, 'coverage'],
    ['a coverage the service has not got', { coverage: 'FIRE' }, 'coverage'],
    ['no start date', { validFrom: '' }, 'validFrom'],
    ['an impossible date', { validTo: '2027-02-31' }, 'validTo'],
    ['an end before the start', { validTo: '2026-09-01' }, 'validTo'],
    ['an end equal to the start', { validTo: '2026-10-01' }, 'validTo'],
    ['an amount that is not a number', { premium: 'abc' }, 'premium'],
    ['a negative amount', { insuredValue: '-5' }, 'insuredValue'],
  ])('does not call the service for %s', async (_name, change, field) => {
    expect(await submit(formData(policy, { ...policy.valid, ...change }))).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { [field]: expect.any(String) },
    });
    expect(policy.send).not.toHaveBeenCalled();
  });

  it('keeps what was typed, and the submission id', async () => {
    const submission = mintSubmissionId(SESSION);
    const typed = { ...policy.valid, policyNumber: 'x' };
    expect(await submit(formData(policy, typed, { submission }))).toMatchObject({
      kind: 'INVALID',
      submissionId: submission,
      values: typed,
    });
  });
});

describe('record an inspection: what the form itself catches', () => {
  const inspection = CASES[1]!;
  const submit = (form: FormData) => inspection.submit(ASSET_ID, form);

  it.each([
    ['no certificate number', { certificateNo: '' }, 'certificateNo'],
    ['a short certificate number', { certificateNo: 'ab' }, 'certificateNo'],
    ['a one-letter centre', { centerName: 'م' }, 'centerName'],
    ['no result', { result: '' }, 'result'],
    ['a result the service has not got', { result: 'MAYBE' }, 'result'],
    ['no inspection date', { inspectedAt: '' }, 'inspectedAt'],
    ['an end before the inspection', { validTo: '2026-01-01' }, 'validTo'],
    ['notes over 1000 characters', { notes: 'ن'.repeat(1001) }, 'notes'],
    [
      'a certificate number carrying U+202E',
      { certificateNo: `INS-${String.fromCodePoint(0x202e)}1234` },
      'certificateNo',
    ],
    [
      'notes carrying U+061C',
      { notes: `لاستیک${String.fromCodePoint(0x061c)}ها فرسوده‌اند` },
      'notes',
    ],
    ['notes carrying U+2068', { notes: `یادداشت ${String.fromCodePoint(0x2068)}کوتاه` }, 'notes'],
  ])('does not call the service for %s', async (_name, change, field) => {
    expect(await submit(formData(inspection, { ...inspection.valid, ...change }))).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { [field]: expect.any(String) },
    });
    expect(inspection.send).not.toHaveBeenCalled();
  });

  it('still sends notes written in Persian with ZWNJ', async () => {
    const notes = 'لاستیک\u200cها باید تا ماه بعد عوض شوند';
    await redirectedTo(submit(formData(inspection, { ...inspection.valid, notes })));
    expect(inspection.send.mock.calls[0]![2]).toMatchObject({ notes });
  });

  it('leaves a blank centre and blank notes out of the body', async () => {
    await redirectedTo(
      submit(formData(inspection, { ...inspection.valid, centerName: '  ', notes: '' })),
    );
    const body = inspection.send.mock.calls[0]![2] as Record<string, unknown>;
    expect(body).not.toHaveProperty('centerName');
    expect(body).not.toHaveProperty('notes');
  });
});
