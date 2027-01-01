/**
 * @jest-environment node
 */
import { createHash, createHmac } from 'node:crypto';
import { insurancePolicyReceiptMessage, insurancePolicyReceiptProof } from '@rasta/contracts';
import { EncryptJWT, jwtDecrypt } from 'jose';
import * as policyWire from '../../../../packages/contracts/testing/insurance-policy.json';
import {
  END_NOT_AFTER_START_MESSAGE,
  POLICY_ALREADY_RECORDED_MESSAGE,
  POLICY_EXPIRED_MESSAGE,
  RECORD_KEY_REUSED_MESSAGE,
  canRecordAssetCompliance,
  expiredPolicyBaseline,
  fetchInspections,
  fetchInsuranceClaims,
  fetchInsurancePolicies,
  fetchInsuranceQuotes,
  freshInsuranceComparisonHref,
  insuranceComparisonTarget,
  parseClaimForm,
  parseRecordInspectionForm,
  parseRecordPolicyForm,
  policyHistoryAnchor,
  recordClaimFormValues,
  recordInspection,
  recordInspectionFormValues,
  recordInsurancePolicy,
  recoverInsuranceNewSale,
  recoverInsuranceRenewal,
  recoverReviewedInsuranceRenewal,
  recordPolicyFormValues,
  sealClaimBaseline,
  validityWindowOf,
  type InsurancePolicySummary,
} from './asset-records';
import { signPayload } from './signed-payload';
import { mintSubmissionId } from './submission';
import { GENERIC_REFUSAL_MESSAGE } from './write';
import type { WebSession } from './session';
import { localDateFromIso } from './drivers';
import { EMPTY_RECORD_INSPECTION_FORM, EMPTY_RECORD_POLICY_FORM } from '@/lib/asset-record-fields';
import { readSource } from '@/test/service-source';
import { actingAccessToken } from '@/test/session-token';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { submitClaimRecord } from '@/app/assets/[id]/record-actions';
import { IDLE_RECORD_FORM } from '@/app/assets/[id]/record-form-state';
import {
  MAX_VERIFICATION_SELECTIONS,
  NEW_SALE_STATUS_FIELD,
  RENEWAL_STATUS_FIELD,
} from '@/app/assets/[id]/insurance-form-fields';
import {
  refreshInsuranceComparison,
  submitInsuranceReview,
  submitNewSaleRecovery,
  submitNewSaleChoice,
  submitPolicyVerification,
  submitPolicyVerifications,
  submitReceiptPolicies,
  submitReceiptPolicyRecovery,
  submitRenewalRecovery,
  submitReviewedNewSaleRecovery,
  submitReviewedRenewalRecovery,
  type InsuranceReviewState,
  type ReceiptPolicyMatch,
} from '@/app/assets/[id]/insurance-actions';
import { pageContext, pageParamsWithContext } from './page-context';
import { currentSession } from './current-session';

jest.mock('./current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: async () => 'NO_SESSION',
}));

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_1');

/**
 * The two record commands: who is offered the forms, what a person may type and
 * in what words a mistake is reported, the dates (a typed day is never moved by
 * one), what is sent, to which path, under which key, and every sentence the
 * service says for these endpoints in Persian.
 *
 * The form's rules are a courtesy that saves a round trip; the service is the
 * enforcement (`asset-records.contract.spec.ts` pins the two together).
 */

const SESSION = {
  subject: 'USR_1',
  username: 'manager',
  organizationId: 'ORG_1',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

const TEST_SESSION_SECRET = 'a-secret-that-is-long-enough-to-be-a-key';
const previousProfile = process.env.RASTA_PROVINCE_PROFILE;
afterEach(() => {
  if (previousProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = previousProfile;
});

beforeEach(() => {
  Object.assign(process.env, {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['insurance'] }),
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: TEST_SESSION_SECRET,
  });
});

const ASSET = 'AST_01J00000000000000000000000';

const POLICY_FORM = {
  ...EMPTY_RECORD_POLICY_FORM,
  policyNumber: 'POL-1405-77',
  insurerName: 'بیمه ایران',
  coverage: 'COMPREHENSIVE',
  validFrom: '2026-10-01',
  validTo: '2027-10-01',
};

const INSPECTION_FORM = {
  ...EMPTY_RECORD_INSPECTION_FORM,
  certificateNo: 'INSP-4471',
  inspectedAt: '2026-09-20',
  validTo: '2027-09-20',
  result: 'PASSED',
};

describe('who is offered the forms', () => {
  it.each([
    [['ORGANIZATION_ADMIN'], true],
    [['FLEET_MANAGER'], true],
    [['UNION_ADMIN'], true],
    [['OPERATOR'], false],
    [['DRIVER', 'OPERATOR'], false],
    [[], false],
  ])('%j: %s', (roles, expected) => {
    expect(canRecordAssetCompliance(roles)).toBe(expected);
  });
});

describe('where a record’s validity stands, on the server’s clock', () => {
  const from = '2026-10-01T00:00:00.000Z';
  const to = '2027-10-01T00:00:00.000Z';

  it.each([
    ['before it begins', '2026-09-30T23:59:59.999Z', 'FUTURE'],
    ['at the very start', from, 'CURRENT'],
    ['in the middle', '2027-01-01T00:00:00.000Z', 'CURRENT'],
    ['one millisecond before the end', '2027-09-30T23:59:59.999Z', 'CURRENT'],
    ['at the end instant: the window is half-open, as the service reads it', to, 'EXPIRED'],
    ['after the end', '2028-01-01T00:00:00.000Z', 'EXPIRED'],
  ])('%s', (_when, now, expected) => {
    expect(validityWindowOf(from, to, new Date(now))).toBe(expected);
  });

  it('never calls a record whose dates cannot be read current', () => {
    expect(validityWindowOf('not a date', to, new Date(from))).toBe('EXPIRED');
    expect(validityWindowOf(from, '', new Date(from))).toBe('EXPIRED');
    expect(validityWindowOf(from, to, new Date(Number.NaN))).toBe('EXPIRED');
  });

  it('does not read the machine’s clock: the same inputs give the same answer a year apart', () => {
    jest.useFakeTimers({ now: new Date('2020-01-01T00:00:00Z') });
    try {
      const early = validityWindowOf(from, to, new Date('2027-01-01T00:00:00Z'));
      jest.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      expect(validityWindowOf(from, to, new Date('2027-01-01T00:00:00Z'))).toBe(early);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the policy form', () => {
  it('accepts one exact document ID and never downgrades malformed input to no attachment', () => {
    const form = new FormData();
    for (const [name, value] of Object.entries(POLICY_FORM)) form.set(name, value);
    const parse = () => parseRecordPolicyForm(recordPolicyFormValues(form));
    form.set('documentId', '');
    expect(parse()).toEqual(parseRecordPolicyForm(POLICY_FORM));
    form.set('documentId', 'DOC_POLICY');
    expect(parse()).toMatchObject({ ok: true, body: { documentId: 'DOC_POLICY' } });
    form.append('documentId', 'DOC_OTHER');
    const invalid = { ok: false, fieldErrors: { documentId: expect.any(String) } };
    expect(parse()).toMatchObject(invalid);
    for (const id of [' DOC_POLICY ', 'x'.repeat(65), 'DOC_\u202e']) {
      form.set('documentId', id);
      expect(parse()).toMatchObject(invalid);
    }
  });

  it('reads every field of the form, and a missing one as blank', () => {
    const form = new FormData();
    form.set('policyNumber', 'X');
    expect(recordPolicyFormValues(form)).toEqual({
      ...EMPTY_RECORD_POLICY_FORM,
      policyNumber: 'X',
    });
  });

  it('turns what was typed into the body the service takes', () => {
    expect(
      parseRecordPolicyForm({
        ...POLICY_FORM,
        policyNumber: '  POL-1405-77  ',
        premium: '۱۲۰٬۰۰۰٬۰۰۰',
        insuredValue: '5,000,000,000',
      }),
    ).toEqual({
      ok: true,
      body: {
        policyNumber: 'POL-1405-77',
        insurerName: 'بیمه ایران',
        coverage: 'COMPREHENSIVE',
        premiumMinor: '120000000',
        insuredValueMinor: '5000000000',
        validFrom: '2026-09-30T20:30:00.000Z',
        validTo: '2027-09-30T20:30:00.000Z',
      },
    });
  });

  it('leaves blank amounts out of the body', () => {
    const parsed = parseRecordPolicyForm(POLICY_FORM);
    expect(parsed.ok && Object.keys(parsed.body).sort()).toEqual([
      'coverage',
      'insurerName',
      'policyNumber',
      'validFrom',
      'validTo',
    ]);
  });

  it('sends a typed day as the Tehran midnight of that day, which reads back as the same day', () => {
    const parsed = parseRecordPolicyForm({
      ...POLICY_FORM,
      validFrom: '2026-12-31',
      validTo: '2027-03-20',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(localDateFromIso(parsed.body.validFrom)).toBe('2026-12-31');
    expect(localDateFromIso(parsed.body.validTo)).toBe('2027-03-20');
    // The instant is the evening before in UTC, which is why a naive slice would shift the day.
    expect(parsed.body.validFrom.slice(0, 10)).toBe('2026-12-30');
  });

  it('accepts a date typed in Persian digits', () => {
    const parsed = parseRecordPolicyForm({ ...POLICY_FORM, validTo: '۲۰۲۷-۱۰-۰۱' });
    expect(parsed.ok && parsed.body.validTo).toBe('2027-09-30T20:30:00.000Z');
  });

  it('puts "end not after start" on the end date, in Persian', () => {
    expect(parseRecordPolicyForm({ ...POLICY_FORM, validTo: '2026-10-01' })).toEqual({
      ok: false,
      fieldErrors: { validTo: END_NOT_AFTER_START_MESSAGE },
    });
  });

  it('reports every mistake at once, one sentence per field, none of them English', () => {
    const parsed = parseRecordPolicyForm(EMPTY_RECORD_POLICY_FORM);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(Object.keys(parsed.fieldErrors).sort()).toEqual([
      'coverage',
      'insurerName',
      'policyNumber',
      'validFrom',
      'validTo',
    ]);
    for (const message of Object.values(parsed.fieldErrors)) {
      expect(message).not.toMatch(/[A-Za-z]{4,}/);
    }
  });

  it('refuses invisible direction controls in the policy number, as for every identifier', () => {
    for (const mark of ['‮', '؜', '‏']) {
      expect(parseRecordPolicyForm({ ...POLICY_FORM, policyNumber: `AB${mark}C-1` })).toMatchObject(
        {
          ok: false,
          fieldErrors: { policyNumber: expect.any(String) },
        },
      );
    }
  });

  it('refuses text the service’s display-text class refuses', () => {
    expect(parseRecordPolicyForm({ ...POLICY_FORM, insurerName: 'بیمه <script>' })).toMatchObject({
      ok: false,
      fieldErrors: { insurerName: expect.any(String) },
    });
  });

  it('refuses an amount past the ledger’s bound and keeps the largest one it takes', () => {
    expect(parseRecordPolicyForm({ ...POLICY_FORM, premium: '9223372036854775808' })).toMatchObject(
      { ok: false, fieldErrors: { premium: expect.any(String) } },
    );
    const ok = parseRecordPolicyForm({ ...POLICY_FORM, premium: '9223372036854775807' });
    expect(ok.ok && ok.body.premiumMinor).toBe('9223372036854775807');
  });
});

describe('the inspection form', () => {
  it('reads every field of the form, and a missing one as blank', () => {
    const form = new FormData();
    form.set('certificateNo', 'X');
    expect(recordInspectionFormValues(form)).toEqual({
      ...EMPTY_RECORD_INSPECTION_FORM,
      certificateNo: 'X',
    });
  });

  it('turns what was typed into the body the service takes', () => {
    expect(
      parseRecordInspectionForm({
        ...INSPECTION_FORM,
        centerName: ' مرکز معاینه فنی شمال ',
        notes: '  لنت ترمز نزدیک به تعویض  ',
        result: 'CONDITIONAL',
      }),
    ).toEqual({
      ok: true,
      body: {
        certificateNo: 'INSP-4471',
        centerName: 'مرکز معاینه فنی شمال',
        inspectedAt: '2026-09-19T20:30:00.000Z',
        validTo: '2027-09-19T20:30:00.000Z',
        result: 'CONDITIONAL',
        notes: 'لنت ترمز نزدیک به تعویض',
      },
    });
  });

  it('leaves a blank centre and blank notes out of the body', () => {
    const parsed = parseRecordInspectionForm({ ...INSPECTION_FORM, centerName: ' ', notes: ' ' });
    expect(parsed.ok && Object.keys(parsed.body).sort()).toEqual([
      'certificateNo',
      'inspectedAt',
      'result',
      'validTo',
    ]);
  });

  it('puts "end not after the inspection" on the end date', () => {
    expect(parseRecordInspectionForm({ ...INSPECTION_FORM, validTo: '2026-09-20' })).toMatchObject({
      ok: false,
      fieldErrors: { validTo: expect.any(String) },
    });
  });

  it.each(['PASSED', 'CONDITIONAL', 'FAILED'])('takes the result %s', (result) => {
    expect(parseRecordInspectionForm({ ...INSPECTION_FORM, result }).ok).toBe(true);
  });

  it('refuses a result the service has not got', () => {
    expect(parseRecordInspectionForm({ ...INSPECTION_FORM, result: 'OK' })).toMatchObject({
      ok: false,
      fieldErrors: { result: expect.any(String) },
    });
  });
});

const POLICY_BODY = {
  policyNumber: 'POL-۱',
  insurerName: 'بيـمه  ايران',
  coverage: 'THIRD_PARTY' as const,
  validFrom: '2026-09-30T20:30:00.000Z',
  validTo: '2027-09-30T20:30:00.000Z',
};

describe('sending', () => {
  interface Recorded {
    url: string;
    method: string | undefined;
    headers: Record<string, string>;
    body: unknown;
  }

  function recording(status: number, body: unknown, headers: Record<string, string> = {}) {
    const calls: Recorded[] = [];
    const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-1', ...headers },
      });
    }) as typeof fetch;
    return { impl, calls };
  }

  it('accepts the asset controller’s fixed receipts only with the issuing bearer', async () => {
    const { scope, body, receipt, original, rotated } = policyWire;
    const { organizationId, assetId, idempotencyKey } = scope;
    const send = async (
      accessToken: string,
      receiptProof: string,
      expected: object,
    ): Promise<void> => {
      const { impl, calls } = recording(201, { ...body, ...receipt, receiptProof });
      const result = await recordInsurancePolicy(
        { ...SESSION, organizationId, accessToken },
        assetId,
        { ...body, coverage: 'THIRD_PARTY' },
        idempotencyKey,
        impl,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: `http://gateway.test:3000/v1/assets/${assetId}/insurance-policies`,
        headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': idempotencyKey },
        body,
      });
      expect(result).toEqual({ ...expected, correlationId: calls[0]!.headers['x-correlation-id'] });
    };
    const confirmed = { kind: 'CREATED', data: { id: receipt.id } };
    await send(original.bearer, original.receiptProof, confirmed);
    await send(rotated.bearer, original.receiptProof, { kind: 'UNKNOWN_OUTCOME' });
    await send(rotated.bearer, rotated.receiptProof, confirmed);
  });

  const INSPECTION_BODY = {
    certificateNo: 'INSP-۱',
    inspectedAt: '2026-09-19T20:30:00.000Z',
    validTo: '2027-09-19T20:30:00.000Z',
    result: 'PASSED' as const,
  };
  const CREATED = {
    ...POLICY_BODY,
    id: 'INS_01J',
    policyNumber: 'POL-1',
    insurerName: 'بیمه ایران',
    premiumMinor: null,
    insuredValueMinor: null,
    status: 'ACTIVE',
    daysUntilExpiry: 32,
  };
  // Pin the wire format independently of the shared encoder. Even a correctly
  // signed response must still match the exact terms submitted by this caller.
  function signedPolicy(
    change: object = {},
    { organization = 'ORG_1', asset = ASSET, key = 'sub_a', token = ACCESS_TOKEN_VALUE } = {},
  ) {
    const receipt = { ...CREATED, ...change };
    const message = JSON.stringify([
      'rasta:insurance-policy:v1',
      organization,
      asset,
      key,
      receipt.id,
      receipt.policyNumber,
      receipt.insurerName,
      receipt.coverage,
      receipt.premiumMinor,
      receipt.insuredValueMinor,
      receipt.validFrom,
      receipt.validTo,
      receipt.status,
      receipt.daysUntilExpiry,
    ]);
    const receiptProof = createHmac('sha256', token).update(message).digest('base64url');
    return { ...receipt, receiptProof };
  }

  it('posts only a current insurance document from the authorized asset dossier', async () => {
    const accessToken = actingAccessToken(SESSION.organizationId, ['FLEET_MANAGER']);
    const session = { ...SESSION, accessToken };
    const body = { ...POLICY_BODY, documentId: 'DOC_POLICY' };
    const { impl, calls } = recording(201, signedPolicy({}, { token: accessToken }));
    const send = () => recordInsurancePolicy(session, ASSET, body, 'sub_a', impl);
    const doc = {
      id: 'REF_1',
      documentId: body.documentId,
      kind: 'INSURANCE_POLICY',
      title: 'بیمه',
    };
    const dossier = {
      asset: {
        id: ASSET,
        organizationId: SESSION.organizationId,
        name: 'خودرو',
        type: 'TRUCK',
        status: 'ACTIVE',
      },
      compliance: { operable: true },
      costs: { totalMinor: '0', maintenanceMinor: '0', partsAndOrdersMinor: '0', entryCount: 0 },
      documents: [doc],
    };
    const read = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected read'));
    try {
      expect(await recordInsurancePolicy(SESSION, ASSET, body, 'sub_a', impl)).toMatchObject({
        kind: 'FORBIDDEN',
      });
      expect(read).not.toHaveBeenCalled();
      for (const bad of [
        { ...dossier, documents: [] },
        { ...dossier, documents: [{ ...doc, kind: 'OTHER' }] },
        { ...dossier, documents: [{ ...doc, documentId: 'DOC_OTHER', id: body.documentId }] },
        { ...dossier, documents: [doc, doc] },
        { ...dossier, asset: { ...dossier.asset, organizationId: 'ORG_OTHER' } },
        { ...dossier, asset: { ...dossier.asset, id: 'AST_OTHER' } },
      ]) {
        read.mockResolvedValueOnce(Response.json(bad));
        expect(await send()).toMatchObject({ kind: 'INVALID' });
      }
      expect(calls).toHaveLength(0);
      read.mockResolvedValueOnce(Response.json(dossier));
      expect(await send()).toMatchObject({ kind: 'CREATED' });
      expect(calls).toMatchObject([{ body, headers: { 'idempotency-key': 'sub_a' } }]);
    } finally {
      read.mockRestore();
    }
  });

  const INSPECTION_CREATED = {
    ...INSPECTION_BODY,
    id: 'INSP_01J',
    centerName: null,
    notes: null,
    daysUntilExpiry: -1,
  };
  const POLICY_VIEW = {
    ...CREATED,
    id: 'INS_01J',
    status: 'ACTIVE' as const,
    premiumMinor: null,
    insuredValueMinor: null,
    daysUntilExpiry: 362,
  };
  const POLICY_RECEIPT = {
    ...POLICY_VIEW,
    receiptProof: insurancePolicyReceiptProof(
      SESSION.organizationId,
      ASSET,
      'sub_abcd',
      POLICY_VIEW,
      SESSION.accessToken,
    ),
  };

  it.each([
    [
      'a policy',
      'insurance-policies',
      (impl: typeof fetch) => recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_abcd', impl),
      POLICY_BODY,
      POLICY_RECEIPT,
    ],
    [
      'an inspection',
      'inspections',
      (impl: typeof fetch) => recordInspection(SESSION, ASSET, INSPECTION_BODY, 'sub_abcd', impl),
      INSPECTION_BODY,
      INSPECTION_CREATED,
    ],
  ])(
    '%s: a POST to its own path, under the submission id as the key, with the token',
    async (_what, path, call, body, reply) => {
      const { impl, calls } = recording(201, reply);

      expect(await call(impl)).toEqual({
        kind: 'CREATED',
        data: { id: reply.id },
        correlationId: calls[0]!.headers['x-correlation-id'],
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: `http://gateway.test:3000/v1/assets/${ASSET}/${path}`,
        method: 'POST',
        body,
      });
      expect(calls[0]!.headers['idempotency-key']).toBe('sub_abcd');
      expect(calls[0]!.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN_VALUE}`);
    },
  );

  it.each([
    { id: ' ' },
    { policyNumber: 'POL-۱' },
    { insurerName: 'بیمه دیگر' },
    { coverage: 'COMPREHENSIVE' },
    { premiumMinor: '0' },
    { insuredValueMinor: undefined },
    { validFrom: INSPECTION_BODY.inspectedAt },
    { validTo: INSPECTION_BODY.validTo },
    { status: 'CANCELLED' },
    { daysUntilExpiry: 1.5 },
    { organizationId: 'ORG_OTHER' },
  ])('does not confirm a policy with %j', async (change) => {
    const { impl, calls } = recording(201, signedPolicy(change));
    expect(await recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_a', impl)).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: calls[0]!.headers['x-correlation-id'],
    });
  });

  it('only confirms a replay re-signed for the refreshed credential and pinned tenant', async () => {
    const refreshed = {
      ...SESSION,
      accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER'], {
        org_ids: ['ORG_1', 'ORG_2'],
        org_roles: ['ORG_1:FLEET_MANAGER', 'ORG_2:FLEET_MANAGER'],
        jti: 'refreshed',
      }),
    };
    const scope = { organizationId: 'ORG_1', assetId: ASSET, idempotencyKey: 'sub_a' };
    const issue = (accessToken: string, organizationId: string) => ({
      ...CREATED,
      receiptProof: insurancePolicyReceiptProof(
        createHmac,
        accessToken,
        { ...scope, organizationId },
        CREATED,
      ),
    });
    const send = (session: WebSession, reply: object) =>
      recordInsurancePolicy(session, ASSET, POLICY_BODY, 'sub_a', recording(201, reply).impl);
    const original = issue(SESSION.accessToken, 'ORG_1');
    expect(await send(SESSION, original)).toMatchObject({
      kind: 'CREATED',
      data: { id: CREATED.id },
    });
    expect((await send(refreshed, original)).kind).toBe('UNKNOWN_OUTCOME');
    expect((await send(refreshed, issue(refreshed.accessToken, 'ORG_2'))).kind).toBe(
      'UNKNOWN_OUTCOME',
    );
    expect(await send(refreshed, issue(refreshed.accessToken, 'ORG_1'))).toMatchObject({
      kind: 'CREATED',
      data: { id: CREATED.id },
    });
  });

  const message = insurancePolicyReceiptMessage('ORG_1', ASSET, 'sub_a', CREATED);
  it.each([
    ['missing proof', CREATED],
    [
      'unkeyed hex digest',
      { ...CREATED, receiptProof: createHash('sha256').update(message).digest('hex') },
    ],
    [
      'unkeyed base64url digest',
      { ...CREATED, receiptProof: createHash('sha256').update(message).digest('base64url') },
    ],
    ['short proof', { ...CREATED, receiptProof: 'x' }],
    ['non-ASCII proof', { ...CREATED, receiptProof: 'ش'.repeat(43) }],
    ['another organization', signedPolicy({}, { organization: 'ORG_2' })],
    ['another asset', signedPolicy({}, { asset: 'AST_OTHER' })],
    ['another submission', signedPolicy({}, { key: 'sub_b' })],
    ['a previous bearer', signedPolicy({}, { token: 'previous-test-token' })],
    ['substituted ID', { ...signedPolicy(), id: 'INS_OTHER' }],
    ['changed countdown', { ...signedPolicy(), daysUntilExpiry: 31 }],
  ] as const)('never confirms identical terms with %s, including on retry', async (_, reply) => {
    const { impl, calls } = recording(201, reply);
    for (const attempt of [0, 1]) {
      expect(await recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_a', impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: calls[attempt]!.headers['x-correlation-id'],
      });
    }
  });

  it('compares exact rial strings including zero and values beyond safe integer precision', async () => {
    const amounts = { premiumMinor: '0', insuredValueMinor: '9007199254740993' };
    const send = (change: object) =>
      recordInsurancePolicy(
        SESSION,
        ASSET,
        { ...POLICY_BODY, ...amounts },
        'sub_a',
        recording(201, signedPolicy({ ...amounts, ...change })).impl,
      );
    expect((await send({})).kind).toBe('CREATED');
    expect((await send({ premiumMinor: null })).kind).toBe('UNKNOWN_OUTCOME');
    expect((await send({ premiumMinor: 0 })).kind).toBe('UNKNOWN_OUTCOME');
    expect((await send({ insuredValueMinor: '9007199254740992' })).kind).toBe('UNKNOWN_OUTCOME');
  });

  it('rejects a matching premium substituted after signing', async () => {
    const premiumMinor = '9007199254740993';
    const reply = { ...signedPolicy({ premiumMinor: '9007199254740992' }), premiumMinor };
    const { impl } = recording(201, reply);
    const result = await recordInsurancePolicy(
      SESSION,
      ASSET,
      { ...POLICY_BODY, premiumMinor },
      'sub_a',
      impl,
    );
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
  });

  it.each([
    { id: '' },
    { certificateNo: 'INSP-1' },
    { centerName: undefined },
    { inspectedAt: POLICY_BODY.validFrom },
    { validTo: POLICY_BODY.validTo },
    { result: 'FAILED' },
    { notes: '' },
    { daysUntilExpiry: undefined },
    { assetId: 'AST_OTHER' },
  ])('does not confirm an inspection with %j', async (change) => {
    const { impl, calls } = recording(201, { ...INSPECTION_CREATED, ...change });
    expect(await recordInspection(SESSION, ASSET, INSPECTION_BODY, 'sub_a', impl)).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: calls[0]!.headers['x-correlation-id'],
    });
  });

  it('requires submitted inspection text to survive the write', async () => {
    const text = { centerName: 'مرکز ۱', notes: 'یادداشت' };
    const send = (change: object) =>
      recordInspection(
        SESSION,
        ASSET,
        { ...INSPECTION_BODY, ...text },
        'sub_a',
        recording(201, { ...INSPECTION_CREATED, ...text, ...change }).impl,
      );
    expect((await send({})).kind).toBe('CREATED');
    expect((await send({ centerName: 'مرکز 1' })).kind).toBe('UNKNOWN_OUTCOME');
    expect((await send({ notes: null })).kind).toBe('UNKNOWN_OUTCOME');
  });

  it('sends the same key and body for the same submission every time, which is what makes a replay a replay', async () => {
    const { impl, calls } = recording(201, signedPolicy({}, { key: 'sub_same' }));
    const send = () => recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_same', impl);
    expect((await send()).kind).toBe('CREATED');
    expect((await send()).kind).toBe('CREATED');
    expect(calls[1]!.headers['idempotency-key']).toBe(calls[0]!.headers['idempotency-key']);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
  });

  it.each([
    [
      'tenant',
      { ...SESSION, organizationId: 'ORG_OTHER', accessToken: actingAccessToken('ORG_OTHER') },
      ASSET,
      'sub_abcd',
    ],
    ['asset', SESSION, 'AST_OTHER', 'sub_abcd'],
    ['submission', SESSION, ASSET, 'sub_xyzz'],
  ] as const)(
    'rejects the original receipt for identical terms under a different %s',
    async (_what, session, asset, key) => {
      const { impl } = recording(201, POLICY_RECEIPT);
      expect(await recordInsurancePolicy(session, asset, POLICY_BODY, key, impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    },
  );

  it.each([
    ['read view without proof', POLICY_VIEW],
    ['raw scope alone', { ...POLICY_VIEW, assetId: ASSET, organizationId: SESSION.organizationId }],
    ['raw key', { ...POLICY_RECEIPT, submissionId: 'sub_abcd' }],
    ['wrong proof', { ...POLICY_RECEIPT, receiptProof: '0'.repeat(64) }],
    ['swapped policy id', { ...POLICY_RECEIPT, id: 'INS_OTHER' }],
    ['id only', { id: POLICY_RECEIPT.id }],
    ['inspection', INSPECTION_CREATED],
    ['blank id', { ...POLICY_RECEIPT, id: ' ' }],
    ['missing premium', { ...POLICY_RECEIPT, premiumMinor: undefined }],
    ['missing insured value', { ...POLICY_RECEIPT, insuredValueMinor: undefined }],
    ['unexpected zero premium', { ...POLICY_RECEIPT, premiumMinor: '0' }],
    ['unexpected insured value', { ...POLICY_RECEIPT, insuredValueMinor: '1' }],
    ['inactive policy', { ...POLICY_RECEIPT, status: 'CANCELLED' }],
    ['another number', { ...POLICY_RECEIPT, policyNumber: 'pol-1' }],
    ['another insurer', { ...POLICY_RECEIPT, insurerName: 'بیمه دیگر' }],
    ['another coverage', { ...POLICY_RECEIPT, coverage: 'LIABILITY' }],
    ['another start', { ...POLICY_RECEIPT, validFrom: '2026-09-30T20:30:00.001Z' }],
    ['another end', { ...POLICY_RECEIPT, validTo: '2027-09-30T20:30:00.001Z' }],
    ['another asset', { ...POLICY_RECEIPT, assetId: 'AST_OTHER' }],
    ['another tenant', { ...POLICY_RECEIPT, organizationId: 'ORG_OTHER' }],
  ])('leaves a 201 with %s unresolved without exposing the receipt', async (_what, receipt) => {
    const { impl } = recording(201, receipt);
    expect(await recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_abcd', impl)).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  });

  it.each([null, 0, '00', '1'])(
    'rejects %p in place of a zero rial premium',
    async (premiumMinor) => {
      const body = { ...POLICY_BODY, premiumMinor: '0' };
      const { impl } = recording(201, { ...POLICY_RECEIPT, premiumMinor });
      expect(await recordInsurancePolicy(SESSION, ASSET, body, 'sub_abcd', impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    },
  );

  it('requires the refreshed credential and the exact submitted premium on a retry', async () => {
    const refreshed = {
      ...SESSION,
      accessToken: actingAccessToken(SESSION.organizationId, ['OPERATOR'], { jti: 'rotated' }),
    };
    const body = { ...POLICY_BODY, premiumMinor: '9007199254740993' };
    const view = { ...POLICY_VIEW, premiumMinor: body.premiumMinor };
    const changed = { ...view, premiumMinor: '9007199254740992' };
    const sign = (policy: typeof view, token: string) => ({
      ...policy,
      receiptProof: insurancePolicyReceiptProof(
        SESSION.organizationId,
        ASSET,
        'sub_abcd',
        policy,
        token,
      ),
    });
    const receipt = sign(view, refreshed.accessToken);
    for (const response of [
      sign(view, SESSION.accessToken),
      sign(changed, refreshed.accessToken),
      { ...view, receiptProof: sign(changed, refreshed.accessToken).receiptProof },
      { ...receipt, daysUntilExpiry: view.daysUntilExpiry + 1 },
    ]) {
      const { impl } = recording(201, response);
      expect(await recordInsurancePolicy(refreshed, ASSET, body, 'sub_abcd', impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    }
    const { impl, calls } = recording(201, receipt);
    expect(await recordInsurancePolicy(refreshed, ASSET, body, 'sub_abcd', impl)).toEqual({
      kind: 'CREATED',
      data: { id: view.id },
      correlationId: expect.any(String),
    });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${refreshed.accessToken}`);
  });

  it('confirms only the matching canonical receipt on a same-key retry of the original body', async () => {
    const body = {
      ...POLICY_BODY,
      policyNumber: 'Ｐ-\u0643\u0640\u064a   ۱\u0662',
      insurerName: 'بیمه ۳',
      premiumMinor: '0',
      insuredValueMinor: '9007199254740993',
    };
    const view = {
      ...POLICY_VIEW,
      ...body,
      policyNumber: 'P-کی 12',
      insurerName: 'بیمه 3',
    };
    const receipt = {
      ...view,
      receiptProof: insurancePolicyReceiptProof(
        SESSION.organizationId,
        ASSET,
        'sub_same',
        view,
        SESSION.accessToken,
      ),
    };
    const first = recording(201, { ...receipt, insuredValueMinor: '9007199254740992' });
    const retry = recording(201, receipt);
    const send = (impl: typeof fetch) =>
      recordInsurancePolicy(SESSION, ASSET, body, 'sub_same', impl);

    expect(await send(first.impl)).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
    expect(await send(retry.impl)).toEqual({
      kind: 'CREATED',
      data: { id: receipt.id },
      correlationId: expect.any(String),
    });
    for (const { calls } of [first, retry]) {
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers['idempotency-key']).toBe('sub_same');
      expect(calls[0]!.body).toEqual(body);
    }
  });

  it('forbids decoded dot segments before sending a policy', async () => {
    const { impl, calls } = recording(201, CREATED);
    const result = await recordInsurancePolicy(SESSION, '../../drivers/x', POLICY_BODY, 's', impl);
    expect(result.kind).toBe('FORBIDDEN');
    expect(calls).toHaveLength(0);
  });

  it('encodes a slash in the asset id when sending a policy', async () => {
    const { impl, calls } = recording(201, signedPolicy({}, { asset: 'A/B', key: 's' }));
    expect((await recordInsurancePolicy(SESSION, 'A/B', POLICY_BODY, 's', impl)).kind).toBe(
      'CREATED',
    );
    expect(calls.map(({ url }) => url)).toEqual([
      'http://gateway.test:3000/v1/assets/A%2FB/insurance-policies',
    ]);
  });

  it('treats an answer that does not look like the record as unconfirmed, never as "nothing happened"', async () => {
    expect(
      await recordInspection(
        SESSION,
        ASSET,
        INSPECTION_BODY,
        's',
        recording(201, { nope: 1 }).impl,
      ),
    ).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it('says in progress when the first request under this key is still being processed', async () => {
    const result = await recordInsurancePolicy(
      SESSION,
      ASSET,
      POLICY_BODY,
      's',
      recording(409, { code: 'CONFLICT', message: 'in flight' }, { 'retry-after': '1' }).impl,
    );
    expect(result).toMatchObject({ kind: 'IN_PROGRESS', retryAfterSeconds: 1 });
  });

  describe('what the service says, in Persian', () => {
    it.each([
      [
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request body',
        RECORD_KEY_REUSED_MESSAGE,
      ],
      [409, 'ALREADY_EXISTS', 'InsurancePolicy already exists', POLICY_ALREADY_RECORDED_MESSAGE],
      [
        422,
        'BUSINESS_RULE_VIOLATION',
        'This policy has already expired. Record the current policy instead.',
        POLICY_EXPIRED_MESSAGE,
      ],
    ] as const)('%s %s', async (status, code, sentence, persian) => {
      for (const call of [
        (impl: typeof fetch) => recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 's', impl),
        (impl: typeof fetch) => recordInspection(SESSION, ASSET, INSPECTION_BODY, 's', impl),
      ]) {
        const result = await call(recording(status, { code, message: sentence }).impl);
        expect(result).toMatchObject({ kind: 'INVALID', message: persian });
        expect(result.kind === 'INVALID' && result.message).not.toMatch(/[A-Za-z]{4,}/);
      }
    });

    it('says an unknown code by the generic Persian sentence, never the English one', async () => {
      const result = await recordInsurancePolicy(
        SESSION,
        ASSET,
        POLICY_BODY,
        's',
        recording(422, { code: 'BUSINESS_RULE_VIOLATION', message: 'Some new rule' }).impl,
      );
      expect(result).toMatchObject({ kind: 'INVALID', message: GENERIC_REFUSAL_MESSAGE });
    });

    it('places a field-level problem on the form’s own field name', async () => {
      const result = await recordInsurancePolicy(
        SESSION,
        ASSET,
        POLICY_BODY,
        's',
        recording(400, {
          code: 'VALIDATION_FAILED',
          message: 'bad',
          details: [
            { path: 'premiumMinor', message: 'Invalid' },
            { path: 'insuredValueMinor', message: 'Invalid' },
          ],
        }).impl,
      );
      expect(result).toMatchObject({
        kind: 'INVALID',
        fieldErrors: {
          premium: 'مقدار واردشده معتبر نیست',
          insuredValue: 'مقدار واردشده معتبر نیست',
        },
      });
    });

    it.each([
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ])('says %s as %s', async (status, kind) => {
      expect(
        await recordInspection(
          SESSION,
          ASSET,
          INSPECTION_BODY,
          's',
          recording(status, { code: kind, message: 'y' }).impl,
        ),
      ).toMatchObject({ kind });
    });

    it('answers 404 for another organization’s asset exactly as for a missing one', async () => {
      const a = await recordInsurancePolicy(
        SESSION,
        ASSET,
        POLICY_BODY,
        's',
        recording(404, { code: 'RESOURCE_NOT_FOUND', message: 'Asset not found' }).impl,
      );
      const b = await recordInsurancePolicy(
        SESSION,
        'AST_MISSING',
        POLICY_BODY,
        's',
        recording(404, { code: 'RESOURCE_NOT_FOUND', message: 'Asset not found' }).impl,
      );
      // The correlation id is the portal's own, minted per request.
      expect({ ...a, correlationId: '' }).toEqual({ ...b, correlationId: '' });
    });
  });
});

describe('reading', () => {
  function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
    const original = globalThis.fetch;
    globalThis.fetch = handler;
    return run().finally(() => {
      globalThis.fetch = original;
    });
  }

  function answering(body: unknown, status = 200) {
    const urls: string[] = [];
    const impl = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { impl, urls };
  }

  describe('insurance comparison', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2027-01-10T23:59:59.999Z') });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    const comparison = {
      source: 'FIXTURE',
      window: {
        coverage: 'THIRD_PARTY',
        validFrom: '2027-01-11T00:00:00Z',
        validTo: '2028-01-11T00:00:00Z',
      },
      offers: {
        sampleA: {
          status: 'AVAILABLE',
          currency: 'IRR',
          premiumMinor: '500000',
          deductibleMinor: '0',
        },
        sampleB: { status: 'UNAVAILABLE' },
      },
    };

    const renewal = {
      id: 'INS_01J00000000000000000000000',
      policyNumber: 'POL-PRIVATE',
      renewalEligible: true,
      insurerName: 'نمونه',
      coverage: 'THIRD_PARTY',
      premiumMinor: null,
      insuredValueMinor: null,
      validFrom: '2026-03-01T00:00:00Z',
      validTo: '2027-01-11T20:30:00Z',
      status: 'ACTIVE',
      daysUntilExpiry: 1,
    } as const;

    describe('selected expired policy', () => {
      const expired = {
        ...renewal,
        status: 'EXPIRED',
        renewalEligible: false,
        renewalUnavailableReason: 'EXPIRED',
        premiumMinor: '0',
      } as const;
      const proposedStart = comparison.window.validFrom;

      it.each([
        ['adjacent', '2027-01-11T03:30:00+03:30'],
        ['overlapping', '2027-01-11T00:00:00.001Z'],
        ['date only', '2027-01-10'],
        ['reversed policy', '2026-02-28T00:00:00Z'],
      ])('keeps a zero premium without displaying an interval (%s)', (_, validTo) => {
        const policies = { kind: 'OK' as const, data: [{ ...expired, validTo }] };
        expect(
          expiredPolicyBaseline(
            policies,
            expired.id,
            new Date('2027-01-12T00:00:00Z'),
            proposedStart,
          ),
        ).toEqual({
          premium: { policyNumber: expired.policyNumber, premiumMinor: '0' },
          interval: undefined,
        });
      });

      it('preserves a one-millisecond interval without a premium', () => {
        const policy = { ...expired, validTo: '2027-01-11T03:29:59.999+03:30', premiumMinor: null };
        const policies = { kind: 'OK' as const, data: [policy] };
        expect(expiredPolicyBaseline(policies, policy.id, new Date(), proposedStart)).toEqual({
          premium: undefined,
          interval: { start: Date.now(), end: Date.parse(proposedStart) },
        });
      });
    });

    describe('signed insurance review', () => {
      const manager = {
        ...SESSION,
        accessToken: actingAccessToken(SESSION.organizationId, ['FLEET_MANAGER']),
      };
      const selected = {
        ...comparison.offers.sampleA,
        premiumMinor: '9223372036854775807',
        deductibleMinor: '35000',
      };
      const original = {
        premiumMinor: selected.premiumMinor,
        deductibleMinor: selected.deductibleMinor,
      };
      const fresh = { premiumMinor: '9223372036854775806', deductibleMinor: '35001' };
      const both = { ...comparison, offers: { ...comparison.offers, sampleB: selected } };
      const repriced = {
        ...both,
        offers: { ...both.offers, sampleB: { ...selected, ...fresh } },
      };
      const binding = 'A'.repeat(43);
      const saleBindings = { sampleA: binding, sampleB: 'B'.repeat(43) };
      const opaqueSelection = expect.stringMatching(/^[\w-]{43}$/);
      const sealedDraft = expect.stringMatching(/^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/);
      const paired = { ...both, saleBindings };
      const repricedSale = { ...repriced, saleBindings };
      const renewing = {
        ...both,
        window: {
          ...both.window,
          validFrom: '2027-01-12T00:00:00Z',
          validTo: '2028-01-12T00:00:00Z',
        },
      };
      const otherPolicy = 'INS_01J00000000000000000000001';
      const repricedRenewal = { ...renewing, offers: repriced.offers };

      it.each([{ insurerName: ' \t ' }, { policyNumber: ' \t ' }])(
        'keeps %j in history but opens a comparison only for its complete peer',
        async (missing) => {
          const peer = { ...renewal, id: otherPolicy, policyNumber: 'POL-PEER' };
          const list = answering([{ ...renewal, ...missing }, peer]);
          const history = await withFetch(list.impl, () => fetchInsurancePolicies(manager, ASSET));
          if (history?.kind !== 'OK') throw new Error('Missing policy history');
          expect(history.data).toMatchObject([
            { id: renewal.id, ...missing },
            { id: peer.id, renewalRecoveryKey: expect.any(String) },
          ]);
          const [incomplete, complete] = history.data;
          if (!incomplete || !complete) throw new Error('Missing policy');
          expect(incomplete).not.toHaveProperty('renewalRecoveryKey');

          const { impl, urls } = answering({ ...renewing, ownershipBinding: binding });
          await withFetch(impl, async () => {
            expect(await fetchInsuranceQuotes(manager, ASSET, incomplete)).toEqual({
              kind: 'NOT_FOUND',
            });
            expect(urls).toEqual([]);
            expect(await fetchInsuranceQuotes(manager, ASSET, complete)).toMatchObject({
              kind: 'OK',
              data: renewing,
              review: { renewalPolicyId: peer.id, recoveryKey: complete.renewalRecoveryKey },
            });
          });
          expect(urls).toEqual([
            `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?renewalPolicyId=${peer.id}&bindOwnership=true`,
          ]);
        },
      );

      it.each([
        { renewalUnavailableReason: 'OVERLAP', insurerName: ' ' },
        { renewalUnavailableReason: 'TOO_EARLY', policyNumber: '\t' },
      ])('withholds receipt recovery for an incomplete blocked renewal %j', async (blocked) => {
        const row = {
          ...renewal,
          renewalEligible: false,
          renewalOpensAt: '2027-01-11T00:00:00Z',
          ...blocked,
        };
        const list = answering([row]);
        const history = await withFetch(list.impl, () => fetchInsurancePolicies(manager, ASSET));
        if (history?.kind !== 'OK') throw new Error('Missing policy history');
        expect(history.data).toMatchObject([row]);
        expect(history.data[0]).not.toHaveProperty('renewalRecoveryKey');
      });

      const submit = (form: FormData, id = ASSET, renewalPolicyId: string | null = null) =>
        submitInsuranceReview(id, renewalPolicyId, { kind: 'IDLE' }, form);

      function expectRecovery(
        result: InsuranceReviewState,
        kind: 'CHANGED' | 'UNAVAILABLE',
        renewalPolicyId?: string,
      ): Record<string, string> {
        expect(result).toEqual({ kind, comparisonHref: expect.any(String) });
        if (!('comparisonHref' in result) || !result.comparisonHref)
          throw new Error('Missing link');
        const url = new URL(result.comparisonHref, 'https://web.test');
        expect(url.origin).toBe('https://web.test');
        expect(url.pathname).toBe(`/assets/${ASSET}`);
        expect(url.hash).toBe('#insurance-quotes');
        const query = Object.fromEntries(url.searchParams);
        expect(query).toEqual({
          ...(renewalPolicyId && { renewalPolicyId }),
          recompare: expect.any(String),
          ctx: pageContext(manager),
        });
        expect(url.searchParams.size).toBe(Object.keys(query).length);
        return query;
      }

      beforeEach(() => {
        jest.mocked(currentSession).mockResolvedValue(manager);
      });

      async function selection(
        forRenewal = false,
        sample: keyof typeof both.offers = 'sampleB',
        sale: typeof both = paired,
      ): Promise<FormData> {
        const page = await withFetch(answering(forRenewal ? renewing : sale).impl, () =>
          fetchInsuranceQuotes(manager, ASSET, forRenewal ? renewal : undefined),
        );
        const token = page?.review?.tokens[sample];
        if (!token) throw new Error('Missing selection');
        const form = new FormData();
        form.set(CSRF_FIELD, manager.csrfToken);
        form.set(BASELINE_FIELD, token);
        return form;
      }

      async function comparisonRequest(forRenewal = false) {
        const page = await withFetch(answering(forRenewal ? renewing : both).impl, () =>
          fetchInsuranceQuotes(manager, ASSET, forRenewal ? renewal : undefined),
        );
        const key = page?.review?.recoveryKey;
        if (!key) throw new Error('Missing comparison scope');
        const form = new FormData();
        form.set(CSRF_FIELD, manager.csrfToken);
        return { key, form };
      }

      it('reopens only a scoped repriced choice with one fresh read and no confirmation', async () => {
        const page = await withFetch(answering(paired).impl, () =>
          fetchInsuranceQuotes(manager, ASSET),
        );
        const draft = page?.review?.saleDrafts?.sampleB;
        const key = page?.review?.recoveryKey;
        const reviewToken = page?.review?.tokens.sampleB;
        const otherAsset = 'AST_01J00000000000000000000001';
        const otherPage = await withFetch(answering(paired).impl, () =>
          fetchInsuranceQuotes(manager, otherAsset),
        );
        const otherKey = otherPage?.review?.recoveryKey;
        if (!draft || !key || !reviewToken || !otherKey) throw new Error('Missing sale draft');
        expect(draft).toEqual(sealedDraft);
        for (const value of [selected.premiumMinor, saleBindings.sampleB, ASSET, reviewToken]) {
          expect(draft).not.toContain(value);
        }
        const form = new FormData();
        const refresh = (reference = draft) =>
          refreshInsuranceComparison(ASSET, null, key, form, reference);
        const unavailable = { kind: 'UNAVAILABLE' };
        const gateway = answering(repricedSale);
        const opened = await withFetch(gateway.impl, async () => {
          expect(await refresh()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
          form.set(CSRF_FIELD, manager.csrfToken);
          jest
            .mocked(currentSession)
            .mockResolvedValueOnce(SESSION)
            .mockResolvedValueOnce({ ...manager, subject: 'USR_2' })
            .mockResolvedValueOnce({
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            });
          expect(await refresh()).toEqual(unavailable);
          expect(await refresh()).toEqual(unavailable);
          expect(await refresh()).toEqual(unavailable);
          expect(await refresh(draft.slice(0, -4))).toEqual(unavailable);
          expect(await refresh(reviewToken)).toEqual(unavailable);
          expect(await refreshInsuranceComparison(otherAsset, null, otherKey, form, draft)).toEqual(
            unavailable,
          );
          expect(gateway.urls).toEqual([]);
          return refresh();
        });
        expect(gateway.urls).toEqual([
          `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`,
        ]);
        expect(opened).toEqual({
          kind: 'COMPARISON',
          quote: repriced,
          previousSale: { sample: 'sampleB', window: both.window, offer: selected },
          tokens: { sampleA: expect.any(String), sampleB: expect.any(String) },
          selections: { sampleA: opaqueSelection, sampleB: opaqueSelection },
          saleDrafts: { sampleA: sealedDraft, sampleB: sealedDraft },
        });
        for (const changed of [
          paired,
          { ...repricedSale, saleBindings: { ...saleBindings, sampleB: 'C'.repeat(43) } },
          { ...repricedSale, coverageOverlap: true },
          { ...repricedSale, offers: { ...repriced.offers, sampleA: { status: 'UNAVAILABLE' } } },
        ]) {
          expect(await withFetch(answering(changed).impl, () => refresh())).toEqual(unavailable);
        }
        jest.setSystemTime(new Date('2027-01-11T00:00:01Z'));
        const nextDay = answering({ ...repricedSale, window: renewing.window });
        expect(await withFetch(nextDay.impl, () => refresh())).toEqual(unavailable);
        expect(nextDay.urls).toHaveLength(1);
        jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
        expect(await withFetch(gateway.impl, () => refresh())).toEqual(unavailable);
        expect(gateway.urls).toHaveLength(1);
      });

      it('keeps only a retry scope through a total sale outage and rejects a stale recovered token', async () => {
        const unavailable = { status: 'UNAVAILABLE' };
        const offline = answering({
          ...paired,
          offers: { sampleA: unavailable, sampleB: unavailable },
        });
        const page = await withFetch(offline.impl, () => fetchInsuranceQuotes(manager, ASSET));
        if (page?.kind !== 'OK' || !page.review?.recoveryKey)
          throw new Error('Missing retry scope');
        expect(page.data.window).toEqual(comparison.window);
        expect(page.data).not.toHaveProperty('saleBindings');
        expect(page.review.tokens).toEqual({});
        expect(page.review).not.toHaveProperty('selections');
        const key = page.review.recoveryKey;
        const form = new FormData();
        const refresh = () => refreshInsuranceComparison(ASSET, null, key, form);
        const quote = { ...both, offers: { sampleA: unavailable, sampleB: selected } };
        const gateway = answering({ ...quote, saleBindings });
        const recovered = await withFetch(gateway.impl, async () => {
          expect(await refresh()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
          form.set(CSRF_FIELD, manager.csrfToken);
          jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
          expect(await refresh()).toEqual({ kind: 'UNAVAILABLE' });
          expect(gateway.urls).toEqual([]);
          return refresh();
        });
        expect(recovered).toEqual({
          kind: 'COMPARISON',
          quote,
          tokens: { sampleB: expect.any(String) },
          selections: { sampleB: opaqueSelection },
        });
        if (recovered.kind !== 'COMPARISON' || !recovered.tokens.sampleB)
          throw new Error('Missing recovered offer');
        form.set(BASELINE_FIELD, recovered.tokens.sampleB);
        const changed = await withFetch(answering(repricedSale).impl, () => submit(form));
        expect(changed).toMatchObject({
          kind: 'CHANGED',
          repricing: { sample: 'sampleB', original, fresh },
        });
        expect(changed).not.toHaveProperty('confirmation');
        jest.setSystemTime(new Date('2027-01-11T12:00:00Z'));
        expect(await withFetch(gateway.impl, () => submit(form))).toEqual({ kind: 'UNAVAILABLE' });
        expect(gateway.urls).toHaveLength(1);
      });

      it('reads fresh partial terms after expiry and signs only the remaining offer for a new review', async () => {
        const { key, form } = await comparisonRequest();
        const old = await selection();
        const expiredConfirmation = await confirmationForm();
        jest.setSystemTime(new Date('2027-01-11T12:00:00Z'));
        const quote = { ...comparison, window: renewing.window, coverageOverlap: true };
        const gateway = answering({ ...quote, saleBindings });
        await withFetch(gateway.impl, async () => {
          expect(await submit(old)).toEqual({ kind: 'UNAVAILABLE' });
          expect(await submit(expiredConfirmation)).toEqual({ kind: 'UNAVAILABLE' });
          expect(gateway.urls).toEqual([]);
          const result = await refreshInsuranceComparison(ASSET, null, key, form);
          expect(result).toEqual({
            kind: 'COMPARISON',
            quote,
            tokens: { sampleA: expect.any(String) },
            selections: { sampleA: opaqueSelection },
          });
          if (result.kind !== 'COMPARISON' || !result.tokens.sampleA)
            throw new Error('Missing offer');
          expect(gateway.urls).toHaveLength(1);
          form.set(BASELINE_FIELD, result.tokens.sampleA);
          expect(await submit(form)).toMatchObject({
            kind: 'REVIEWED',
            sample: 'sampleA',
            window: quote.window,
            offer: quote.offers.sampleA,
          });
        });
        expect(gateway.urls).toEqual(
          Array(2).fill(
            `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`,
          ),
        );
      });

      it('reloads only the scoped renewal with authenticated GETs and keeps ownership data private', async () => {
        const { key, form } = await comparisonRequest(true);
        const refresh = () => refreshInsuranceComparison(ASSET, renewal.id, key, form);
        const missing = answering([]);
        expect(await withFetch(missing.impl, refresh)).toEqual({ kind: 'UNAVAILABLE' });
        const base = `http://gateway.test:3000/v1/assets/${ASSET}`;
        const policies = base + '/insurance-policies';
        expect(missing.urls).toEqual([policies]);
        const ambiguous = answering([renewal, renewal]);
        expect(await withFetch(ambiguous.impl, refresh)).toEqual({ kind: 'UNAVAILABLE' });
        expect(ambiguous.urls).toEqual([policies]);
        const urls: string[] = [];
        const result = await withFetch(async (url, init) => {
          urls.push(String(url));
          expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
          expect(init?.body).toBeUndefined();
          const headers = new Headers(init?.headers);
          expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
          expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
          return answering(
            String(url) === policies
              ? [renewal]
              : { ...repricedRenewal, ownershipBinding: 'A'.repeat(43) },
          ).impl(url, init);
        }, refresh);
        expect(urls).toEqual([
          policies,
          `${base}/insurance-quotes?renewalPolicyId=${renewal.id}&bindOwnership=true`,
        ]);
        expect(result).toEqual({
          kind: 'COMPARISON',
          quote: repricedRenewal,
          tokens: { sampleA: expect.any(String), sampleB: expect.any(String) },
          renewalSelections: { sampleA: opaqueSelection, sampleB: opaqueSelection },
          current: {
            coverage: renewal.coverage,
            validFrom: renewal.validFrom,
            validTo: renewal.validTo,
            premiumMinor: null,
            insuredValueMinor: null,
          },
        });
      });

      it('rejects mixed commands, CSRF failures and changed comparison scopes before any read', async () => {
        const { key, form } = await comparisonRequest(true);
        const gateway = answering(renewing);
        const refresh = () => refreshInsuranceComparison(ASSET, renewal.id, key, form);
        await withFetch(gateway.impl, async () => {
          const refused = { kind: 'REFUSED', reason: 'CSRF' };
          const unavailable = { kind: 'UNAVAILABLE' };
          form.append(CSRF_FIELD, manager.csrfToken);
          expect(await refresh()).toEqual(refused);
          form.set(CSRF_FIELD, 'wrong');
          expect(await refresh()).toEqual(refused);
          form.set(CSRF_FIELD, manager.csrfToken);
          for (const field of [
            BASELINE_FIELD,
            SUBMISSION_FIELD,
            NEW_SALE_STATUS_FIELD,
            RENEWAL_STATUS_FIELD,
            'premiumMinor',
          ]) {
            form.set(field, 'untrusted');
            expect(await refresh()).toEqual(unavailable);
            form.delete(field);
          }
          expect(await refreshInsuranceComparison(ASSET, null, key, form)).toEqual(unavailable);
          expect(await refreshInsuranceComparison(ASSET, otherPolicy, key, form)).toEqual(
            unavailable,
          );
          expect(
            await refreshInsuranceComparison(
              'AST_01J00000000000000000000001',
              renewal.id,
              key,
              form,
            ),
          ).toEqual(unavailable);
          jest
            .mocked(currentSession)
            .mockResolvedValueOnce(SESSION)
            .mockResolvedValueOnce({ ...manager, subject: 'USR_2' })
            .mockResolvedValueOnce({
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            });
          expect(await refresh()).toEqual(unavailable);
          expect(await refresh()).toEqual(unavailable);
          expect(await refresh()).toEqual(unavailable);
        });
        expect(gateway.urls).toEqual([]);
      });

      async function confirmationForm(
        sample: keyof typeof both.offers = 'sampleB',
        sale = paired,
      ): Promise<FormData & { recoveryReference: string }> {
        const baseline = await selection(false, sample, sale);
        const reviewed = await withFetch(answering(sale).impl, () => submit(baseline));
        if (reviewed.kind !== 'REVIEWED' || !reviewed.confirmation || !reviewed.recoveryReference)
          throw new Error('Missing new-sale confirmation');
        const form = new FormData();
        form.set(CSRF_FIELD, manager.csrfToken);
        form.set(SUBMISSION_FIELD, reviewed.confirmation);
        return Object.assign(form, { recoveryReference: reviewed.recoveryReference });
      }

      it('rechecks a fresh purchase with overlap using only scoped quote reads', async () => {
        const href = freshInsuranceComparisonHref(pageContext(manager), ASSET, null);
        const query = Object.fromEntries(new URL(href, 'https://web.test').searchParams);
        const expired = {
          ...renewal,
          validTo: '2027-01-10T00:00:00Z',
          daysUntilExpiry: 0,
          renewalEligible: false,
          renewalUnavailableReason: 'EXPIRED' as const,
        };
        const policies = { kind: 'OK' as const, data: [expired] };
        const page = await pageParamsWithContext(manager, query);
        const target = insuranceComparisonTarget(page, policies);
        expect(target).toEqual({ renewal: undefined, requireSelection: true });
        const switched = {
          ...manager,
          organizationId: 'ORG_2',
          accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
        };
        const rejected = await pageParamsWithContext(switched, query);
        expect(insuranceComparisonTarget(rejected, policies)).toBeUndefined();

        const { impl, urls } = answering({ ...paired, coverageOverlap: true });
        await withFetch(
          async (url, init) => {
            expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
            expect(init?.body).toBeUndefined();
            const headers = new Headers(init?.headers);
            expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
            expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
            return impl(url, init);
          },
          async () => {
            if (!target || target.renewal === null) throw new Error('Rejected comparison');
            const quotes = await fetchInsuranceQuotes(manager, ASSET, target.renewal);
            expect(quotes).toMatchObject({
              kind: 'OK',
              data: { source: 'FIXTURE', coverageOverlap: true },
              review: { renewalPolicyId: null },
            });
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            form.set(BASELINE_FIELD, quotes?.review?.tokens.sampleB ?? 'missing');
            expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
            jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
            expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
            expect(urls).toHaveLength(1);
            expect(await submit(form)).toEqual({
              kind: 'REVIEWED',
              recoveryReference: expect.any(String),
              confirmation: expect.any(String),
              sample: 'sampleB',
              window: both.window,
              offer: selected,
            });
          },
        );
        const endpoint = `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`;
        expect(urls).toEqual([endpoint, endpoint]);
      });

      it('offers only available choices and minimal renewal terms to an admitted role', async () => {
        const { impl } = answering(comparison);
        await withFetch(impl, async () => {
          expect((await fetchInsuranceQuotes(manager, ASSET))?.review).toEqual({
            assetId: ASSET,
            renewalPolicyId: null,
            csrfToken: manager.csrfToken,
            recoveryKey: expect.any(String),
            tokens: { sampleA: expect.any(String) },
          });
          expect((await fetchInsuranceQuotes(SESSION, ASSET))?.review).toBeUndefined();
          const adjacent = {
            ...renewal,
            validTo: comparison.window.validFrom,
            premiumMinor: '9223372036854775807',
          };
          expect((await fetchInsuranceQuotes(manager, ASSET, adjacent))?.review).toEqual({
            assetId: ASSET,
            renewalPolicyId: renewal.id,
            csrfToken: manager.csrfToken,
            recoveryKey: expect.any(String),
            tokens: { sampleA: expect.any(String) },
            preview: {
              current: {
                coverage: adjacent.coverage,
                validFrom: adjacent.validFrom,
                validTo: adjacent.validTo,
                premiumMinor: adjacent.premiumMinor,
                insuredValueMinor: null,
              },
              window: comparison.window,
              offers: comparison.offers,
            },
          });
          expect((await fetchInsuranceQuotes(SESSION, ASSET, adjacent))?.review).toBeUndefined();
        });
      });

      it('rechecks the scoped policy and fresh terms on every renewal review without issuing', async () => {
        const form = await selection(true);
        const payload = Buffer.from(
          String(form.get(BASELINE_FIELD)).split('.')[0]!,
          'base64url',
        ).toString();
        expect(JSON.parse(payload)).toEqual({
          assetId: ASSET,
          renewalPolicyId: renewal.id,
          source: expect.stringMatching(/^[\w-]{43}$/),
          sample: 'sampleB',
          original,
          terms: expect.stringMatching(/^[\w-]{43}$/),
          exp: expect.any(Number),
        });
        form.set('renewalPolicyId', otherPolicy);
        form.set('premiumMinor', '1');
        const base = `http://gateway.test:3000/v1/assets/${ASSET}`;
        const policies = `${base}/insurance-policies`;
        const quotes = `${base}/insurance-quotes?renewalPolicyId=${renewal.id}&bindOwnership=true`;
        const calls: RequestInit[] = [];
        const urls: string[] = [];
        await withFetch(
          async (url, init) => {
            calls.push(init ?? {});
            urls.push(String(url));
            return answering(String(url) === policies ? [renewal] : renewing).impl(url, init);
          },
          async () => {
            const expected = {
              kind: 'REVIEWED',
              sample: 'sampleB',
              window: renewing.window,
              offer: selected,
            };
            expect(await submit(form, ASSET, renewal.id)).toEqual(expected);
            expect(await submit(form, ASSET, renewal.id)).toEqual(expected);
          },
        );
        expect(urls).toEqual([policies, quotes, policies, quotes]);
        for (const call of calls) {
          expect(call).toMatchObject({ method: 'GET', cache: 'no-store' });
          expect(call.body).toBeUndefined();
          const headers = new Headers(call.headers);
          expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
          expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
        }
      });

      it.each([
        ['missing', []],
        ['foreign', [{ ...renewal, id: otherPolicy }]],
        ['ambiguous', [renewal, renewal]],
        ['ineligible', [{ ...renewal, renewalEligible: false }]],
        ['cancelled', [{ ...renewal, status: 'CANCELLED' }]],
        ['expired', [{ ...renewal, validTo: '2027-01-10T00:00:00Z' }]],
      ] as const)('never requests a quote for a %s policy', async (_, policies) => {
        const form = await selection(true);
        const { impl, urls } = answering(policies);
        expectRecovery(
          await withFetch(impl, () => submit(form, ASSET, renewal.id)),
          'UNAVAILABLE',
          renewal.id,
        );
        expect(urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/insurance-policies`]);
      });

      it.each([
        { premiumMinor: fresh.premiumMinor },
        { deductibleMinor: fresh.deductibleMinor },
        fresh,
      ])(
        'requires fresh renewal review and compares only signed fixture amounts for %j',
        async (change) => {
          const form = await selection(true);
          form.set('premiumMinor', '1');
          form.set('deductibleMinor', '2');
          form.set('sample', 'sampleA');
          const quote = {
            ...renewing,
            offers: { ...renewing.offers, sampleB: { ...selected, ...change } },
          };
          const policies = answering([renewal]);
          const quotes = answering(quote);
          await withFetch(
            (url, init) =>
              (String(url).endsWith('/insurance-policies') ? policies : quotes).impl(url, init),
            async () => {
              const result = await submit(form, ASSET, renewal.id);
              if (result.kind !== 'CHANGED') throw new Error('Expected fresh renewal selection');
              const { repricing, ...recovery } = result;
              expect(repricing).toEqual({
                sample: 'sampleB',
                original,
                fresh: { ...original, ...change },
              });
              expectRecovery(recovery, 'CHANGED', renewal.id);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await submitInsuranceReview(ASSET, renewal.id, result, form)).toEqual({
                kind: 'UNAVAILABLE',
              });
            },
          );
          expect(policies.urls).toHaveLength(1);
          expect(quotes.urls).toHaveLength(1);
        },
      );

      it.each([
        [
          'repriced after a premium change',
          { ...renewal, premiumMinor: '1' },
          repricedRenewal,
          200,
          'CHANGED',
        ],
        [
          'repriced after an insured value change',
          { ...renewal, insuredValueMinor: '0' },
          repricedRenewal,
          200,
          'CHANGED',
        ],
        [
          'repriced with a different gap',
          { ...renewal, validTo: '2027-01-11T21:30:00Z' },
          repricedRenewal,
          200,
          'CHANGED',
        ],
        [
          'repriced with shifted dates',
          { ...renewal, validTo: both.window.validFrom },
          repriced,
          200,
          'CHANGED',
        ],
        [
          'different gap',
          { ...renewal, validTo: '2027-01-11T21:30:00Z' },
          renewing,
          200,
          'CHANGED',
        ],
        ['shifted dates', { ...renewal, validTo: both.window.validFrom }, both, 200, 'CHANGED'],
        [
          'different policy number',
          { ...renewal, policyNumber: 'OTHER-01' },
          renewing,
          200,
          'CHANGED',
        ],
        ['different insurer', { ...renewal, insurerName: 'دیگر' }, repricedRenewal, 200, 'CHANGED'],
        ['new policy premium', { ...renewal, premiumMinor: '1' }, renewing, 200, 'CHANGED'],
        ['new insured value', { ...renewal, insuredValueMinor: '0' }, renewing, 200, 'CHANGED'],
        ['overlapping dates', renewal, both, 200, 'UNAVAILABLE'],
        ['new conflicting coverage', renewal, renewing, 422, 'UNAVAILABLE'],
        ['lost ownership', renewal, renewing, 404, 'UNAVAILABLE'],
        ['inaccessible offer', renewal, renewing, 403, 'UNAVAILABLE'],
      ] as const)('withholds renewal terms on %s', async (_, policy, quote, status, kind) => {
        const form = await selection(true);
        const result = await withFetch(
          async (url, init) =>
            String(url).endsWith('/insurance-policies')
              ? answering([policy]).impl(url, init)
              : answering(quote, status).impl(url, init),
          () => submit(form, ASSET, renewal.id),
        );
        if (status === 403 || status === 404) expect(result).toEqual({ kind: 'UNAVAILABLE' });
        else expectRecovery(result, kind, renewal.id);
      });

      it.each([403, 404])('does not link to an inaccessible policy list (%i)', async (status) => {
        const form = await selection(true);
        const { impl, urls } = answering([renewal], status);
        expect(await withFetch(impl, () => submit(form, ASSET, renewal.id))).toEqual({
          kind: 'UNAVAILABLE',
        });
        expect(urls).toHaveLength(1);
      });

      it('resolves a renewal retry only in its original organization and with one matching policy', async () => {
        const form = await selection(true);
        const result = await withFetch(answering([]).impl, () => submit(form, ASSET, renewal.id));
        const query = expectRecovery(result, 'UNAVAILABLE', renewal.id);
        const page = await pageParamsWithContext(manager, query);
        const policies = { kind: 'OK' as const, data: [renewal] };
        expect(insuranceComparisonTarget(page, policies)).toEqual({
          renewal,
          requireSelection: true,
        });
        for (const data of [[], [renewal, renewal]]) {
          expect(insuranceComparisonTarget(page, { kind: 'OK', data })?.renewal).toBeNull();
        }
        const switched = {
          ...manager,
          organizationId: 'ORG_2',
          accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
        };
        const rejected = await pageParamsWithContext(switched, query);
        expect(insuranceComparisonTarget(rejected, policies)).toBeUndefined();
      });

      it('withholds the preview if ownership changes between listing and quoting', async () => {
        const gateway = answering(renewing, 404);
        const page = await withFetch(gateway.impl, () =>
          fetchInsuranceQuotes(manager, ASSET, renewal),
        );
        expect(page?.kind).toBe('NOT_FOUND');
        expect(page?.review).toBeUndefined();
        expect(gateway.urls).toEqual([
          `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?renewalPolicyId=${renewal.id}&bindOwnership=true`,
        ]);
      });

      it('rejects substitutions of policy, asset, organization or review mode before reading', async () => {
        const form = await selection(true);
        const fresh = await selection();
        const { impl, urls } = answering(renewing);
        const denied = { kind: 'UNAVAILABLE' };
        await withFetch(impl, async () => {
          expect(await submit(form)).toEqual(denied);
          expect(await submit(fresh, ASSET, renewal.id)).toEqual(denied);
          expect(await submit(form, ASSET, otherPolicy)).toEqual(denied);
          expect(await submit(form, 'AST_01J00000000000000000000001', renewal.id)).toEqual(denied);
          jest.mocked(currentSession).mockResolvedValueOnce({
            ...manager,
            organizationId: 'ORG_2',
            accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
          });
          expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
          form.delete(CSRF_FIELD);
          expect(await submit(form, ASSET, renewal.id)).toEqual({
            kind: 'REFUSED',
            reason: 'CSRF',
          });
        });
        expect(urls).toEqual([]);
      });

      it('rereads only through the pinned GET and returns the chosen terms and confirmation', async () => {
        const form = await selection();
        form.set('premiumMinor', '1');
        form.set('sample', 'sampleA');
        const gateway = answering({
          ...paired,
          offers: { sampleA: comparison.offers.sampleB, sampleB: selected },
        });
        const calls: RequestInit[] = [];
        await withFetch(
          async (url, init) => {
            calls.push(init ?? {});
            return gateway.impl(url, init);
          },
          async () => {
            const expected = {
              kind: 'REVIEWED',
              recoveryReference: expect.any(String),
              confirmation: expect.any(String),
              sample: 'sampleB',
              window: comparison.window,
              offer: selected,
            };
            expect(await submit(form)).toEqual(expected);
            expect(await submit(form)).toEqual(expected);
          },
        );
        const url = `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`;
        expect(gateway.urls).toEqual([url, url]);
        for (const call of calls) {
          expect(call).toMatchObject({ method: 'GET', cache: 'no-store' });
          expect(call.body).toBeUndefined();
          const headers = new Headers(call.headers);
          expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
          expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
        }
      });

      it('requires a new review if coverage starts overlapping while offers are unchanged', async () => {
        const form = await selection();
        const { impl } = answering({ ...paired, coverageOverlap: true });
        expectRecovery(await withFetch(impl, () => submit(form)), 'CHANGED');
      });

      describe('explicit fixture simulation', () => {
        const endpoint = `http://gateway.test:3000/v1/assets/${ASSET}`;
        const receipt = {
          status: 'SIMULATED',
          reference: 'SIM-00000000-0000-4000-8000-000000000001',
        };

        function boundReceipt(
          headers: Headers,
          sample: keyof typeof both.offers,
          changes: Record<string, string | true> = {},
        ): typeof receipt & { receiptProof: string } {
          const fields = {
            purpose: 'rasta:insurance-simulation:v1',
            organization: manager.organizationId,
            asset: ASSET,
            key: headers.get('Idempotency-Key'),
            reference: receipt.reference,
            sample,
            coverage: both.window.coverage,
            validFrom: both.window.validFrom,
            validTo: both.window.validTo,
            currency: both.offers[sample].currency,
            premiumMinor: both.offers[sample].premiumMinor,
            deductibleMinor: both.offers[sample].deductibleMinor,
            ...changes,
          };
          const receiptProof = createHmac('sha256', manager.accessToken)
            .update(JSON.stringify(Object.values(fields)))
            .digest('base64url');
          return { ...receipt, receiptProof };
        }

        const boundRenewal = { ...renewing, ownershipBinding: binding };

        it('recognizes only the same scoped owner, source policy and exact renewal terms', async () => {
          async function read(
            quote: unknown = boundRenewal,
            policy: InsurancePolicySummary = renewal,
            actor = manager,
            asset = ASSET,
          ): Promise<string> {
            const page = await withFetch(answering(quote).impl, () =>
              fetchInsuranceQuotes(actor, asset, policy),
            );
            const hint = page?.review?.renewalSelections?.sampleB;
            if (!hint) throw new Error('Missing bound renewal selection');
            expect(hint).toEqual(opaqueSelection);
            expect(hint).not.toBe(page?.review?.renewalSelections?.sampleA);
            expect(hint).not.toBe(page?.review?.recoveryKey);
            expect(hint).not.toBe(page?.review?.tokens.sampleB);
            expect(page?.review?.saleDrafts).toBeUndefined();
            expect(JSON.stringify(page)).not.toContain(binding);
            expect(JSON.stringify(page)).not.toContain(policy.policyNumber);
            return hint;
          }
          const saved = await read();
          expect(await read()).toBe(saved);
          for (const change of [
            { id: otherPolicy },
            { policyNumber: 'POL-OTHER' },
            { insurerName: 'بیمه‌گر دیگر' },
            { premiumMinor: '0' },
            { insuredValueMinor: '9223372036854775807' },
          ])
            expect(await read(boundRenewal, { ...renewal, ...change })).not.toBe(saved);
          for (const actor of [
            { ...manager, subject: 'USR_2' },
            { ...manager, csrfToken: 'rotated-csrf' },
            {
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            },
          ])
            expect(await read(boundRenewal, renewal, actor)).not.toBe(saved);
          expect(
            await read(boundRenewal, renewal, manager, 'AST_01J00000000000000000000001'),
          ).not.toBe(saved);
          const shifted = {
            ...boundRenewal,
            window: {
              ...renewing.window,
              validFrom: '2027-01-13T00:00:00Z',
              validTo: '2028-01-13T00:00:00Z',
            },
          };
          const mismatch = await withFetch(answering(shifted).impl, () =>
            fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          expect(mismatch?.kind).toBe('MALFORMED');
          expect(mismatch?.review?.renewalSelections).toBeUndefined();
          expect(await read(shifted, { ...renewal, validTo: '2027-01-12T20:30:00Z' })).not.toBe(
            saved,
          );
          for (const change of [
            { ownershipBinding: 'C'.repeat(43) },
            ...[
              { premiumMinor: fresh.premiumMinor },
              { deductibleMinor: fresh.deductibleMinor },
            ].map((amount) => ({
              offers: { ...renewing.offers, sampleB: { ...selected, ...amount } },
            })),
          ])
            expect(await read({ ...boundRenewal, ...change })).not.toBe(saved);
        });

        it('requires ownership evidence and never accepts a renewal hint as a command or credential', async () => {
          const unbound = await withFetch(answering(renewing).impl, () =>
            fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          expect(unbound?.review?.renewalSelections).toBeUndefined();
          const page = await withFetch(answering(boundRenewal).impl, () =>
            fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          const hint = page?.review?.renewalSelections?.sampleB;
          if (!hint) throw new Error('Missing bound renewal selection');
          const gateway = answering(boundRenewal);
          await withFetch(gateway.impl, async () => {
            for (const field of [BASELINE_FIELD, SUBMISSION_FIELD, RENEWAL_STATUS_FIELD]) {
              const form = new FormData();
              form.set(CSRF_FIELD, manager.csrfToken);
              form.set(field, hint);
              expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
            }
          });
          expect(gateway.urls).toEqual([]);
        });

        describe('read-only policy follow-up from a verified receipt', () => {
          const verification = { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' };
          const issuance = {
            source: 'OFFLINE',
            assetId: ASSET,
            policyId: otherPolicy,
            status: 'ISSUED',
            verified: true,
            simulated: false,
          };
          const candidate = {
            ...renewal,
            ...both.window,
            id: otherPolicy,
            policyNumber: 'NEW-07',
            renewalEligible: false,
            verification,
            issuance,
            premiumMinor: '234560',
          };
          const anotherAsset = 'AST_01J00000000000000000000001';
          function csrf(): FormData {
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            return form;
          }

          async function lookupFor(source: string | null): Promise<string> {
            const form = source ? await renewalConfirmation() : await confirmationForm();
            const state = await withFetch(
              async (url, init) => {
                if (String(url).endsWith('/insurance-policies'))
                  return answering([renewal]).impl(url, init);
                if (init?.method === 'GET')
                  return answering(source ? boundRenewal : paired).impl(url, init);
                return answering(
                  boundReceipt(
                    new Headers(init?.headers),
                    'sampleB',
                    source
                      ? {
                          validFrom: renewing.window.validFrom,
                          validTo: renewing.window.validTo,
                          renewalPolicyId: source,
                          ownershipBinding: binding,
                        }
                      : { adapterBinding: saleBindings.sampleB },
                  ),
                ).impl(url, init);
              },
              () => submit(form, ASSET, source),
            );
            if (state.kind !== 'SIMULATED') throw new Error('Missing receipt');
            const payload = JSON.parse(
              Buffer.from(state.policyLookup.split('.')[0]!, 'base64url').toString(),
            );
            expect(payload).toEqual({
              scope: expect.any(String),
              window: state.window,
              ...(source && { source: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }),
              exp: expect.any(Number),
            });
            return state.policyLookup;
          }

          it('recovers the asset API’s exact reviewed receipt after expiry without a new quote or dispatch', async () => {
            // The asset HTTP spec checks this exact wire exchange against the real adapter.
            const renewalWire = JSON.parse(
              readSource(
                'services',
                'asset-service',
                'src',
                'insurance',
                'insurance-renewal-receipt.fixture.json',
              ),
            ) as {
              submissionId: string;
              request: {
                renewalPolicyId: string;
                ownershipBinding: string;
                selection: {
                  window: typeof comparison.window;
                  offer: typeof comparison.offers.sampleA;
                };
              };
              original: unknown;
              rotated: unknown;
            };
            const { request, submissionId } = renewalWire;
            const { window, offer } = request.selection;
            const session = {
              ...manager,
              subject: 'user-sample',
              organizationId: policyWire.scope.organizationId,
              accessToken: policyWire.original.bearer,
            };
            const source = {
              ...renewal,
              id: request.renewalPolicyId,
              validFrom: '2027-03-01T00:00:00.000Z',
              validTo: window.validFrom,
            };
            const quotes = {
              ...comparison,
              window,
              ownershipBinding: request.ownershipBinding,
              offers: { ...comparison.offers, sampleA: offer },
            };
            const expired = {
              ...source,
              status: 'EXPIRED',
              renewalEligible: false,
              renewalUnavailableReason: 'EXPIRED',
            };
            const posts: unknown[] = [];
            const reads: string[] = [];
            let restarted = false;
            const gateway: typeof fetch = async (url, init) => {
              if (init?.method === 'GET') {
                reads.push(String(url));
                if (String(url) === endpoint + '/insurance-policies')
                  return answering([restarted ? expired : source]).impl(url, init);
                return (restarted ? answering({}, 503) : answering(quotes)).impl(url, init);
              }
              const headers = new Headers(init?.headers);
              posts.push({
                url: String(url),
                method: init?.method,
                authorization: headers.get('Authorization'),
                organization: headers.get('X-Organization-Id'),
                key: headers.get('Idempotency-Key'),
                body: JSON.parse(String(init?.body)),
              });
              return answering(restarted ? renewalWire.rotated : renewalWire.original).impl(
                url,
                init,
              );
            };

            jest.setSystemTime(Date.parse(source.validTo) - 1000);
            jest.mocked(currentSession).mockResolvedValue(session);
            const page = await withFetch(gateway, () =>
              fetchInsuranceQuotes(session, ASSET, source),
            );
            const baseline = page?.review?.tokens.sampleA;
            if (!baseline) throw new Error('Missing reviewed offer');
            const form = csrf();
            form.set(BASELINE_FIELD, baseline);
            const send = () => withFetch(gateway, () => submit(form, ASSET, source.id));
            // Pin only the generated submission key. The portal signs and seals the real form.
            const crypto = jest.requireActual<typeof import('node:crypto')>('node:crypto');
            const uuid = jest
              .spyOn(crypto, 'randomUUID')
              .mockReturnValue(submissionId as ReturnType<typeof crypto.randomUUID>);
            const reviewed = await send().finally(() => uuid.mockRestore());
            if (
              reviewed.kind !== 'REVIEWED' ||
              !reviewed.confirmation ||
              !reviewed.recoveryReference
            )
              throw new Error('Missing signed status reference');
            form.delete(BASELINE_FIELD);
            form.set(SUBMISSION_FIELD, reviewed.confirmation);
            const receipt = {
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: 'sampleA',
              window,
              offer,
            };
            const original = await send();
            expect(original).toEqual(receipt);

            restarted = true;
            reads.length = 0;
            jest.setSystemTime(Date.parse(source.validTo));
            jest.mocked(currentSession).mockResolvedValue({
              ...session,
              accessToken: policyWire.rotated.bearer,
            });
            const status = csrf();
            status.set(RENEWAL_STATUS_FIELD, reviewed.confirmation);
            const signed = await withFetch(gateway, () => submit(status, ASSET, source.id));
            expect(signed).toEqual(receipt);
            status.set(RENEWAL_STATUS_FIELD, reviewed.recoveryReference);
            const recovered = await withFetch(gateway, () => submit(status, ASSET, source.id));
            expect(recovered).toEqual(receipt);
            expect(reads).toEqual([
              endpoint + '/insurance-policies',
              endpoint + '/insurance-policies',
            ]);
            const post = {
              method: 'POST',
              url: endpoint + '/insurance-simulations',
              key: submissionId,
              organization: session.organizationId,
            };
            const lookup = {
              ...post,
              authorization: `Bearer ${policyWire.rotated.bearer}`,
              body: { ...request, operation: 'RENEWAL_STATUS' },
            };
            expect(posts).toEqual([
              { ...post, authorization: `Bearer ${session.accessToken}`, body: request },
              lookup,
              lookup,
            ]);
            for (const result of [original, signed, recovered]) {
              if (result.kind !== 'SIMULATED') throw new Error('Missing simulated receipt');
              const records = answering([
                expired,
                { ...candidate, ...window, issuance: undefined },
              ]);
              expect(
                await withFetch(records.impl, () =>
                  submitReceiptPolicies(ASSET, source.id, result.policyLookup, csrf()),
                ),
              ).toMatchObject({
                kind: 'POLICIES',
                policies: [
                  {
                    policyNumber: candidate.policyNumber,
                    period: { kind: 'EXACT' },
                    issuance: 'UNAVAILABLE',
                  },
                ],
              });
              expect(records.urls).toEqual([endpoint + '/insurance-policies']);
            }
          });

          it('links a recovered signed renewal during a quote outage while blocking a new confirmation', async () => {
            const pending = await renewalConfirmation();
            const next = await renewalConfirmation();
            const confirmation = String(pending.get(SUBMISSION_FIELD));
            const policies = answering([renewal]);
            const outage = answering({}, 503);
            const posts: { key: string | null; body: unknown }[] = [];
            const result = await withFetch(
              async (url, init) => {
                if (String(url) === endpoint + '/insurance-policies')
                  return policies.impl(url, init);
                if (init?.method === 'GET')
                  return (posts.length ? outage : answering(boundRenewal)).impl(url, init);
                const headers = new Headers(init?.headers);
                posts.push({
                  key: headers.get('Idempotency-Key'),
                  body: JSON.parse(String(init?.body)),
                });
                if (posts.length === 1) return answering({}, 504).impl(url, init);
                return answering(
                  boundReceipt(headers, 'sampleB', {
                    validFrom: renewing.window.validFrom,
                    validTo: renewing.window.validTo,
                    renewalPolicyId: renewal.id,
                    ownershipBinding: binding,
                  }),
                ).impl(url, init);
              },
              async () => {
                expect(await submit(pending, ASSET, renewal.id)).toEqual({
                  kind: 'RETRY',
                  confirmation,
                });
                expect(await submit(next, ASSET, renewal.id)).toEqual({
                  kind: 'RETRY',
                  confirmation: next.get(SUBMISSION_FIELD),
                  retryConfirmation: true,
                });
                pending.delete(SUBMISSION_FIELD);
                pending.set(RENEWAL_STATUS_FIELD, confirmation);
                return submit(pending, ASSET, renewal.id);
              },
            );
            expect(result).toEqual({
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: 'sampleB',
              window: renewing.window,
              offer: selected,
            });
            expect(policies.urls).toHaveLength(3);
            expect(outage.urls).toHaveLength(1);
            const key = posts[0]?.key;
            expect(key).toMatch(/^[a-f0-9-]{36}$/);
            expect(posts).toMatchObject([
              { key, body: { operation: 'RENEWAL_SIMULATION' } },
              {
                key,
                body: {
                  operation: 'RENEWAL_STATUS',
                  renewalPolicyId: renewal.id,
                  ownershipBinding: binding,
                },
              },
            ]);
            if (result.kind !== 'SIMULATED') throw new Error('Missing receipt');
            const records = answering([renewal, { ...candidate, ...renewing.window }]);
            await withFetch(records.impl, async () => {
              const { policyLookup } = result;
              expect(await submitReceiptPolicies(ASSET, otherPolicy, policyLookup, csrf())).toEqual(
                {
                  kind: 'UNAVAILABLE',
                },
              );
              expect(records.urls).toHaveLength(0);
              expect(
                await submitReceiptPolicies(ASSET, renewal.id, policyLookup, csrf()),
              ).toMatchObject({
                kind: 'POLICIES',
                policies: [{ policyNumber: candidate.policyNumber, period: { kind: 'EXACT' } }],
              });
            });
            expect(records.urls).toEqual([endpoint + '/insurance-policies']);
          });

          it.each([null, renewal.id])(
            'uses one fresh authenticated GET to find every independent record for %s',
            async (source) => {
              const token = await lookupFor(source);
              const row = { ...candidate, ...(source ? renewing.window : both.window) };
              const revokedId = 'INS_01J00000000000000000000002';
              const missingInsurerId = 'INS_01J00000000000000000000006';
              const missingNumberId = 'INS_01J00000000000000000000007';
              const records = [
                ...(source ? [renewal] : []),
                {
                  ...row,
                  validFrom: row.validFrom.replace('Z', '.000Z'),
                  verification: { ...verification, result: 'MATCH', scope: 'IDENTITY_AND_PERIOD' },
                },
                {
                  ...row,
                  id: revokedId,
                  status: 'CANCELLED',
                  policyNumber: 'OLD-06',
                  verification: { ...verification, result: 'MATCH', scope: 'IDENTITY_ONLY' },
                  issuance: { ...issuance, policyId: revokedId, status: 'REVOKED' },
                },
                { ...row, id: 'INS_01J00000000000000000000003', verification: undefined },
                { ...row, id: 'INS_01J00000000000000000000004', coverage: 'BODY' },
                {
                  ...row,
                  id: 'INS_01J00000000000000000000005',
                  validTo: row.validTo.replace('Z', '.000001Z'),
                },
                {
                  ...row,
                  id: missingInsurerId,
                  insurerName: ' ',
                  issuance: { ...issuance, policyId: missingInsurerId },
                },
                {
                  ...row,
                  id: missingNumberId,
                  policyNumber: '\t',
                  issuance: { ...issuance, policyId: missingNumberId },
                },
              ];
              const get = jest.fn(answering(records).impl);
              const result = await withFetch(get, () =>
                submitReceiptPolicies(ASSET, source, token, csrf()),
              );
              expect(get).toHaveBeenCalledTimes(1);
              const [url, init] = get.mock.calls[0]!;
              expect(String(url)).toBe(endpoint + '/insurance-policies');
              expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
              const headers = new Headers(init?.headers);
              expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
              expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
              expect(headers.has('Idempotency-Key')).toBe(false);
              if (result.kind !== 'POLICIES') throw new Error('Missing policies');
              expect(result.policies).toEqual([
                {
                  insurerName: row.insurerName,
                  policyNumber: 'NEW-07',
                  status: 'ACTIVE',
                  issuance: 'ISSUED',
                  comparison:
                    'شمارهٔ بیمه‌نامه، بیمه‌گر، نوع پوشش و تاریخ‌های شروع و پایان اعتبار با نمونه مطابقت دارند.',
                  verificationRefresh: {
                    assetId: ASSET,
                    policyId: row.id,
                    csrfToken: manager.csrfToken,
                    token: expect.any(String),
                    receiptSnapshot: expect.any(String),
                  },
                  period: { kind: 'EXACT' },
                  href: expect.any(String),
                },
                {
                  insurerName: row.insurerName,
                  policyNumber: 'OLD-06',
                  status: 'CANCELLED',
                  issuance: 'REVOKED',
                  comparison:
                    'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند. تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.',
                  verificationRefresh: {
                    assetId: ASSET,
                    policyId: revokedId,
                    csrfToken: manager.csrfToken,
                    token: expect.any(String),
                    receiptSnapshot: expect.any(String),
                  },
                  period: { kind: 'EXACT' },
                  href: expect.any(String),
                },
              ]);
              expect(result.policies[0]?.verificationRefresh?.token).not.toBe(
                result.policies[1]?.verificationRefresh?.token,
              );
              const ids = [row.id, revokedId];
              for (const [index, { href }] of result.policies.entries()) {
                const target = new URL(href, 'https://web.test');
                expect(target.pathname).toBe(`/assets/${ASSET}`);
                expect(target.hash).toBe(`#${policyHistoryAnchor(manager, ASSET, ids[index]!)}`);
                expect(Object.fromEntries(target.searchParams)).toEqual({
                  ctx: pageContext(manager),
                  policyFocus: target.hash.slice(1),
                  policyRetry: expect.stringMatching(
                    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
                  ),
                });
                expect(href).not.toContain(token);
              }
              expect(result.policies[0]?.href).not.toBe(result.policies[1]?.href);
              expect(result.historyHref).toContain('#policies');
            },
          );

          it.each([null, renewal.id])(
            'distinguishes records entered on the same Tehran dates from the exact %s window',
            async (source) => {
              const token = await lookupFor(source);
              const period = source ? renewing.window : both.window;
              const parsed = parseRecordPolicyForm({
                ...POLICY_FORM,
                coverage: 'THIRD_PARTY',
                validFrom: localDateFromIso(period.validFrom),
                validTo: localDateFromIso(period.validTo),
              });
              if (!parsed.ok) throw new Error('Invalid policy dates');
              const { validFrom, validTo } = parsed.body;
              expect(Date.parse(validFrom)).toBeLessThan(Date.parse(period.validFrom));
              expect(Date.parse(validTo)).toBeLessThan(Date.parse(period.validTo));
              const local = { ...candidate, ...parsed.body, issuance: undefined };
              const get = jest.fn(
                answering([
                  ...(source ? [renewal] : []),
                  local,
                  { ...local, id: 'INS_01J00000000000000000000003', validFrom: period.validFrom },
                  { ...local, id: 'INS_01J00000000000000000000004', validTo: period.validTo },
                  {
                    ...local,
                    id: 'INS_01J00000000000000000000005',
                    validFrom: validFrom.replace('.000Z', '.001Z'),
                  },
                  { ...local, id: 'INS_01J00000000000000000000006', verification: undefined },
                ]).impl,
              );
              const result = await withFetch(get, () =>
                submitReceiptPolicies(ASSET, source, token, csrf()),
              );
              expect(get).toHaveBeenCalledTimes(1);
              expect(result).toMatchObject({
                kind: 'POLICIES',
                policies: [
                  {
                    policyNumber: parsed.body.policyNumber,
                    issuance: 'UNAVAILABLE',
                    verificationRefresh: { policyId: local.id, token: expect.any(String) },
                    period: { kind: 'FORM_DATES', validFrom, validTo },
                    href: expect.stringContaining(
                      '#' + policyHistoryAnchor(manager, ASSET, local.id),
                    ),
                  },
                ],
              });
              const refresh = result.kind === 'POLICIES' && result.policies[0]?.verificationRefresh;
              if (!refresh || !refresh.receiptSnapshot) throw new Error('Missing local selection');
              const target = { policyId: local.id, receiptSnapshot: refresh.receiptSnapshot };
              expect(
                await withFetch(get, () =>
                  submitReceiptPolicyRecovery(ASSET, source, token, target, csrf()),
                ),
              ).toEqual({ kind: 'UNAVAILABLE' });
            },
          );

          it('distinguishes no record from bad history, wrong scope and untrusted evidence', async () => {
            const token = await lookupFor(null);
            const read = (rows: unknown, code = 200) =>
              withFetch(answering(rows, code).impl, () =>
                submitReceiptPolicies(ASSET, null, token, csrf()),
              );
            expect(await read([])).toMatchObject({ kind: 'POLICIES', policies: [] });
            for (const evidence of [
              undefined,
              { ...issuance, policyId: renewal.id },
              { ...issuance, assetId: anotherAsset },
              { ...issuance, verified: false },
              { ...issuance, simulated: true },
            ]) {
              expect(await read([{ ...candidate, issuance: evidence }])).toMatchObject({
                kind: 'POLICIES',
                policies: [{ issuance: 'UNAVAILABLE' }],
              });
            }
            for (const rows of [
              [candidate, candidate],
              [{ ...candidate, organizationId: 'ORG_2' }],
              [{ ...candidate, assetId: anotherAsset }],
            ]) {
              expect(await read(rows)).toEqual({ kind: 'UNAVAILABLE' });
            }
            expect(await read([candidate], 403)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await read([], 503)).toEqual({ kind: 'UNAVAILABLE' });
          });

          it('identifies the same receipt policy snapshot across independently signed views', async () => {
            const lookup = await lookupFor(null);
            async function read(
              row: typeof candidate,
            ): Promise<NonNullable<InsurancePolicySummary['verificationRefresh']>> {
              const result = await withFetch(answering([row]).impl, () =>
                submitReceiptPolicies(ASSET, null, lookup, csrf()),
              );
              const refresh = result.kind === 'POLICIES' && result.policies[0]?.verificationRefresh;
              if (!refresh) throw new Error('Missing receipt policy selection');
              return refresh;
            }
            const first = await read(candidate);
            const second = await read(candidate);
            const changed = await read({ ...candidate, policyNumber: 'NEW-08' });
            const repriced = await read({ ...candidate, premiumMinor: '234561' });
            expect(first.token).not.toBe(second.token);
            expect(first.receiptSnapshot).toBeTruthy();
            expect(second.receiptSnapshot).toBe(first.receiptSnapshot);
            expect(changed.receiptSnapshot).not.toBe(first.receiptSnapshot);
            expect(repriced.receiptSnapshot).not.toBe(first.receiptSnapshot);
          });

          async function selectReceiptMatch(lookup: string): Promise<{
            refresh: NonNullable<ReceiptPolicyMatch['verificationRefresh']>;
            target: { policyId: string; receiptSnapshot: string };
          }> {
            const result = await withFetch(answering([candidate]).impl, () =>
              submitReceiptPolicies(ASSET, null, lookup, csrf()),
            );
            const refresh = result.kind === 'POLICIES' && result.policies[0]?.verificationRefresh;
            if (!refresh || !refresh.receiptSnapshot) throw new Error('Missing exact selection');
            const { policyId, receiptSnapshot } = refresh;
            return { refresh, target: { policyId, receiptSnapshot } };
          }

          it('recovers an expired check across access rotation and waits for an explicit recheck', async () => {
            const lookup = await lookupFor(null);
            const { refresh, target } = await selectReceiptMatch(lookup);
            const expired = signPayload(
              manager,
              'insurance-fixture-status',
              JSON.parse(Buffer.from(refresh.token.split('.')[0]!, 'base64url').toString()),
              -1,
            );
            const rotated = {
              ...manager,
              accessToken: actingAccessToken(manager.organizationId, ['FLEET_MANAGER'], {
                jti: 'rotated',
              }),
            };
            jest.mocked(currentSession).mockResolvedValueOnce(rotated);
            expect(
              await withFetch(answering([candidate]).impl, () =>
                submitPolicyVerification(ASSET, candidate.id, refresh.token, csrf()),
              ),
            ).toEqual({ kind: 'UNAVAILABLE' });
            const reply = answering([candidate]);
            const get = jest.fn(reply.impl);
            await withFetch(get, async () => {
              expect(await submitPolicyVerification(ASSET, candidate.id, expired, csrf())).toEqual({
                kind: 'UNAVAILABLE',
              });
              expect(get).not.toHaveBeenCalled();
              jest.mocked(currentSession).mockResolvedValueOnce(rotated);
              const recovery = await submitReceiptPolicyRecovery(
                ASSET,
                null,
                lookup,
                target,
                csrf(),
              );
              expect(recovery).toStrictEqual({
                kind: 'READY',
                refresh: { ...refresh, token: expect.any(String) },
              });
              if (recovery.kind !== 'READY') throw new Error('Recovery failed');
              expect(recovery.refresh.token).not.toBe(refresh.token);
              expect(reply.urls).toEqual([endpoint + '/insurance-policies']);
              jest.mocked(currentSession).mockResolvedValueOnce(rotated);
              expect(
                await submitPolicyVerification(ASSET, candidate.id, recovery.refresh.token, csrf()),
              ).toMatchObject({ kind: 'CHECKED', issuance: 'ISSUED' });
            });
            expectVerificationUrl(reply.urls[1]!, rotated, [candidate]);
            expect(get.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
          });

          it('revalidates the renewal source and reads the latest offline verdict only on recheck', async () => {
            const lookup = await lookupFor(renewal.id);
            const row = { ...candidate, ...renewing.window };
            const records = [renewal, row];
            const result = await withFetch(answering(records).impl, () =>
              submitReceiptPolicies(ASSET, renewal.id, lookup, csrf()),
            );
            const refresh = result.kind === 'POLICIES' && result.policies[0]?.verificationRefresh;
            if (!refresh || !refresh.receiptSnapshot) throw new Error('Missing renewal selection');
            const target = { policyId: refresh.policyId, receiptSnapshot: refresh.receiptSnapshot };
            const recover = () =>
              submitReceiptPolicyRecovery(ASSET, renewal.id, lookup, target, csrf());
            for (const rows of [[row], [{ ...renewal, policyNumber: 'CHANGED' }, row]]) {
              expect(await withFetch(answering(rows).impl, recover)).toEqual({
                kind: 'UNAVAILABLE',
              });
            }
            const recovery = await withFetch(answering(records).impl, recover);
            if (recovery.kind !== 'READY') throw new Error('Missing renewal recovery');
            const revoked = { ...row, issuance: { ...issuance, status: 'REVOKED' } };
            expect(
              await withFetch(answering([renewal, revoked]).impl, () =>
                submitPolicyVerification(ASSET, row.id, recovery.refresh.token, csrf()),
              ),
            ).toMatchObject({ kind: 'CHECKED', issuance: 'REVOKED' });
          });

          it('refuses substituted receipt rows, ownership loss and invalid recovery authority', async () => {
            const lookup = await lookupFor(null);
            const { refresh, target } = await selectReceiptMatch(lookup);
            const denied = { kind: 'UNAVAILABLE' };
            const recover = (form = csrf()) =>
              submitReceiptPolicyRecovery(ASSET, null, lookup, target, form);
            const get = jest.fn(answering([candidate]).impl);
            await withFetch(get, async () => {
              const duplicate = csrf();
              duplicate.append(CSRF_FIELD, manager.csrfToken);
              expect(await recover(duplicate)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              const extra = csrf();
              extra.set('premiumMinor', '0');
              expect(await recover(extra)).toEqual(denied);
              expect(
                await submitReceiptPolicyRecovery(anotherAsset, null, lookup, target, csrf()),
              ).toEqual(denied);
              expect(
                await submitReceiptPolicyRecovery(ASSET, null, refresh.token, target, csrf()),
              ).toEqual(denied);
              const expiredLookup = signPayload(
                manager,
                'insurance-receipt-policies',
                JSON.parse(Buffer.from(lookup.split('.')[0]!, 'base64url').toString()),
                -1,
              );
              expect(
                await submitReceiptPolicyRecovery(ASSET, null, expiredLookup, target, csrf()),
              ).toEqual(denied);
              expect(
                await submitReceiptPolicyRecovery(ASSET, renewal.id, lookup, target, csrf()),
              ).toEqual(denied);
              const injected = { ...target, premiumMinor: '0' };
              expect(
                await submitReceiptPolicyRecovery(ASSET, null, lookup, injected, csrf()),
              ).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await recover()).toEqual(denied);
              jest
                .mocked(currentSession)
                .mockResolvedValueOnce({ ...manager, subject: 'other-owner' });
              expect(await recover()).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                accessToken: actingAccessToken(manager.organizationId, ['OPERATOR']),
              });
              expect(await recover()).toEqual(denied);
            });
            expect(get).not.toHaveBeenCalled();
            expect(await withFetch(answering({}, 403).impl, recover)).toEqual(denied);
            expect(await withFetch(answering([candidate, candidate]).impl, recover)).toEqual(
              denied,
            );
            const other = { ...candidate, id: renewal.id, issuance: undefined };
            expect(
              await withFetch(answering([candidate, other]).impl, () =>
                submitReceiptPolicyRecovery(
                  ASSET,
                  null,
                  lookup,
                  { ...target, policyId: other.id },
                  csrf(),
                ),
              ),
            ).toEqual(denied);
            for (const changed of [
              { id: renewal.id, issuance: undefined },
              { assetId: anotherAsset },
              { organizationId: 'ORG_2' },
              { coverage: 'BODY' },
              { validFrom: candidate.validFrom.replace('Z', '.001Z') },
              { validTo: candidate.validTo.replace('Z', '.001Z') },
              { policyNumber: 'OTHER' },
              { insuredValueMinor: '0' },
              { premiumMinor: '234561' },
              { premiumMinor: undefined },
              { verification: undefined },
            ]) {
              expect(
                await withFetch(answering([{ ...candidate, ...changed }]).impl, recover),
              ).toEqual(denied);
            }
          });

          it('binds a receipt match to a fresh read of the same owner, policy and session', async () => {
            const lookup = await lookupFor(null);
            const result = await withFetch(
              answering([{ ...candidate, issuance: undefined }]).impl,
              () => submitReceiptPolicies(ASSET, null, lookup, csrf()),
            );
            const refresh = result.kind === 'POLICIES' && result.policies[0]?.verificationRefresh;
            if (!refresh) throw new Error('Missing receipt policy selection');
            const { policyId, token } = refresh;
            const check = () => submitPolicyVerification(ASSET, policyId, token, csrf());
            const denied = { kind: 'UNAVAILABLE' };
            const reply = answering([candidate]);
            await withFetch(reply.impl, async () => {
              expect(
                await submitPolicyVerification(ASSET, policyId, token, new FormData()),
              ).toEqual({
                kind: 'REFUSED',
                reason: 'CSRF',
              });
              expect(await submitPolicyVerification(ASSET, renewal.id, token, csrf())).toEqual(
                denied,
              );
              expect(await submitPolicyVerification(anotherAsset, policyId, token, csrf())).toEqual(
                denied,
              );
              expect(await submitPolicyVerification(ASSET, policyId, lookup, csrf())).toEqual(
                denied,
              );
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await check()).toEqual(denied);
              expect(reply.urls).toEqual([]);
              expect(await check()).toMatchObject({
                kind: 'CHECKED',
                result: 'UNAVAILABLE',
                issuance: 'ISSUED',
              });
            });
            expect(reply.urls).toHaveLength(1);
            expectVerificationUrl(reply.urls[0]!, manager, [candidate]);
            for (const changed of [
              { ...candidate, verification: undefined },
              { ...candidate, policyNumber: 'CHANGED' },
              { ...candidate, premiumMinor: '234561' },
              { ...candidate, organizationId: 'ORG_2' },
            ]) {
              expect(await withFetch(answering([changed]).impl, check)).toEqual(denied);
            }
            const simulated = { ...candidate, issuance: { ...issuance, simulated: true } };
            expect(await withFetch(answering([simulated]).impl, check)).toMatchObject({
              kind: 'CHECKED',
              issuance: 'UNAVAILABLE',
            });
          });

          it('rechecks the renewal source and period, including after a transfer', async () => {
            const token = await lookupFor(renewal.id);
            // A pre-upgrade follow-up link lacks the source fingerprint. Recovery
            // must go back through status before matching any policy records.
            const { scope, window, exp } = JSON.parse(
              Buffer.from(token.split('.')[0]!, 'base64url').toString(),
            );
            const legacy = signPayload(
              manager,
              'insurance-receipt-policies',
              { scope, window },
              exp - Math.floor(Date.now() / 1000),
            );
            const legacyRead = answering([renewal, { ...candidate, ...renewing.window }]);
            expect(
              await withFetch(legacyRead.impl, () =>
                submitReceiptPolicies(ASSET, renewal.id, legacy, csrf()),
              ),
            ).toEqual({ kind: 'UNAVAILABLE' });
            expect(legacyRead.urls).toEqual([]);
            for (const rows of [
              [],
              [{ ...renewal, renewalEligible: false }],
              [{ ...renewal, policyNumber: 'OTHER-01' }],
              [{ ...renewal, insurerName: 'دیگر' }],
              [{ ...renewal, premiumMinor: '0' }],
              [{ ...renewal, insuredValueMinor: '9007199254740993' }],
              [{ ...renewal, validFrom: '2026-03-02T00:00:00Z' }],
              [{ ...renewal, validTo: '2027-01-11T23:59:59Z' }],
              [{ ...renewal, validTo: '2027-01-13T00:00:00Z' }],
            ]) {
              const reply = answering([...rows, { ...candidate, ...renewing.window }]);
              expect(
                await withFetch(reply.impl, () =>
                  submitReceiptPolicies(ASSET, renewal.id, token, csrf()),
                ),
              ).toEqual({ kind: 'UNAVAILABLE' });
              expect(reply.urls).toEqual([endpoint + '/insurance-policies']);
            }
          });

          it('blocks forged or stale selections, writes, unauthorized sessions and cross-context reads before dispatch', async () => {
            const token = await lookupFor(null);
            const confirmation = await confirmationForm();
            const reply = answering([candidate]);
            const denied = { kind: 'UNAVAILABLE' };
            const read = (form = csrf()) => submitReceiptPolicies(ASSET, null, token, form);
            await withFetch(reply.impl, async () => {
              expect(await read(new FormData())).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              const twice = csrf();
              twice.append(CSRF_FIELD, manager.csrfToken);
              expect(await read(twice)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              expect(await read(confirmation)).toEqual(denied);
              expect(await submitReceiptPolicies(anotherAsset, null, token, csrf())).toEqual(
                denied,
              );
              expect(await submitReceiptPolicies(ASSET, renewal.id, token, csrf())).toEqual(denied);
              for (const invalid of [token + 'A', String(confirmation.get(SUBMISSION_FIELD))]) {
                expect(await submitReceiptPolicies(ASSET, null, invalid, csrf())).toEqual(denied);
              }
              const write = csrf();
              write.set(SUBMISSION_FIELD, token);
              expect(await submit(write)).toMatchObject(denied);
              for (const session of [
                SESSION,
                { ...manager, subject: 'another-buyer' },
                {
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                },
              ]) {
                jest.mocked(currentSession).mockResolvedValueOnce(session);
                expect(await read()).toEqual(denied);
              }
              jest.mocked(currentSession).mockResolvedValueOnce(null);
              expect(await read()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
              jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
              expect(await read()).toEqual(denied);
            });
            expect(reply.urls).toEqual([]);
          });
        });

        describe('new-sale receipt without browser state', () => {
          const originalQuoteDay = '2027-01-10';
          const previousQuoteDay = '2027-01-09';
          const selection = {
            kind: 'REVIEWED',
            sample: 'sampleB',
            window: both.window,
            offer: selected,
          };
          const recovered = {
            status: 'RECOVERED',
            reference: receipt.reference,
            ownershipBinding: binding,
            selection,
          };
          async function saleSlot(): Promise<string> {
            const page = await withFetch(answering(both).impl, () =>
              fetchInsuranceQuotes(manager, ASSET),
            );
            const key = page?.review?.recoveryKey;
            if (!key) throw new Error('Missing new-sale recovery key');
            return key;
          }

          function proof(
            headers: Headers,
            actor = manager.subject,
            saleAdapterProof?: string,
            review?: { coverageOverlap: boolean; offer: typeof selected },
            choice?: string,
            quoteDay?: string,
          ): string {
            const offer = review?.offer ?? selected;
            return createHmac('sha256', manager.accessToken)
              .update(
                JSON.stringify([
                  review
                    ? 'rasta:insurance-new-sale-review-recovery:v1'
                    : 'rasta:insurance-new-sale-recovery:v1',
                  manager.organizationId,
                  actor,
                  ASSET,
                  headers.get('Idempotency-Key'),
                  ...(quoteDay ? [quoteDay] : []),
                  receipt.reference,
                  binding,
                  'sampleB',
                  both.window.coverage,
                  both.window.validFrom,
                  both.window.validTo,
                  offer.currency,
                  offer.premiumMinor,
                  offer.deductibleMinor,
                  ...(saleAdapterProof ? [saleAdapterProof] : []),
                  ...(review ? [review.coverageOverlap] : []),
                  ...(choice ? [choice] : []),
                ]),
              )
              .digest('base64url');
          }

          it('requires CSRF and sealed original sale terms, never accepting fields or falling back to price or broad lookup', async () => {
            const slot = await saleSlot();
            const { recoveryReference } = await confirmationForm();
            const key = saleRecoveryKey();
            const { payload } = await jwtDecrypt(recoveryReference, key);
            const { newSaleTerms, ...legacy } = payload;
            const form = new FormData();
            const read = (reference = recoveryReference, scope = slot) =>
              submitReviewedNewSaleRecovery(ASSET, scope, reference, form);
            const denied = answering([]);
            await withFetch(denied.impl, async () => {
              jest.mocked(currentSession).mockResolvedValueOnce(null);
              expect(await read()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
              expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, 'wrong');
              expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.append(CSRF_FIELD, manager.csrfToken);
              expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.set('selection', JSON.stringify(newSaleTerms));
              expect(await read()).toEqual({ kind: 'UNAVAILABLE' });
              form.delete('selection');
              expect(await read(recoveryReference, 'stale')).toEqual({ kind: 'DENIED' });
              expect(await read('')).toEqual({ kind: 'UNVERIFIED' });
              expect(await read(recoveryReference + 'x')).toEqual({ kind: 'UNVERIFIED' });
              const terms = { window: both.window, offer: selected };
              for (const [claims, kind] of [
                [legacy, 'UNVERIFIED'],
                [{ ...legacy, newSaleTerms: terms }, 'UNVERIFIED'],
                [
                  { ...legacy, newSaleTerms: { ...terms, adapterBinding: saleBindings.sampleA } },
                  'TERMS_CHANGED',
                ],
              ] as const) {
                const reference = await new EncryptJWT(claims)
                  .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
                  .encrypt(key);
                expect(await read(reference)).toEqual({ kind });
              }
            });
            expect(denied.urls).toEqual([]);
          });

          it.each(['SAVED', 'ATTEMPT'] as const)(
            'accepts only the authenticated sale reference and CSRF field for %s',
            async (mode) => {
              const slot = await saleSlot();
              const { recoveryReference } = await confirmationForm();
              const form = new FormData();
              const read = (reference = recoveryReference, scope = slot) =>
                submitReviewedNewSaleRecovery(ASSET, scope, reference, form, mode);
              const denied = answering([]);
              await withFetch(denied.impl, async () => {
                jest.mocked(currentSession).mockResolvedValueOnce(null);
                expect(await read()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
                expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                form.set(CSRF_FIELD, manager.csrfToken);
                form.set('attemptReference', 'a'.repeat(64));
                expect(await read()).toEqual({ kind: 'UNAVAILABLE' });
                form.delete('attemptReference');
                expect(await read(recoveryReference, 'stale')).toEqual({ kind: 'DENIED' });
                expect(await read(recoveryReference + 'x')).toEqual({ kind: 'UNVERIFIED' });
                expect(
                  await submitReviewedNewSaleRecovery(
                    ASSET,
                    slot,
                    recoveryReference,
                    form,
                    'bad' as 'SAVED',
                  ),
                ).toEqual({ kind: 'UNVERIFIED' });
              });
              expect(denied.urls).toEqual([]);
            },
          );

          it('withholds a selected sale for a foreign proof or a reference expiring during lookup', async () => {
            const slot = await saleSlot();
            const { recoveryReference } = await confirmationForm();
            const { payload } = await jwtDecrypt(recoveryReference, saleRecoveryKey());
            if (!payload.exp) throw new Error('Missing sale reference expiry');
            const expiry = payload.exp * 1_000;
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const read = () =>
              submitReviewedNewSaleRecovery(ASSET, slot, recoveryReference, form, 'ATTEMPT');
            const calls: unknown[] = [];
            for (const [changes, kind] of [
              [{ key: 'other-attempt' }, 'UNAVAILABLE'],
              [{ adapterBinding: saleBindings.sampleA }, 'UNAVAILABLE'],
              [{ premiumMinor: fresh.premiumMinor }, 'UNAVAILABLE'],
              [{}, 'EXPIRED'],
            ] as const) {
              const result = await withFetch(async (url, init) => {
                const headers = new Headers(init?.headers);
                calls.push([
                  String(url),
                  headers.get('Idempotency-Key'),
                  JSON.parse(String(init?.body)),
                ]);
                const response = boundReceipt(headers, 'sampleB', {
                  adapterBinding: saleBindings.sampleB,
                  ...changes,
                });
                if (kind === 'EXPIRED') jest.setSystemTime(expiry);
                return answering(response).impl(url, init);
              }, read);
              expect(result).toEqual({ kind });
            }
            const denied = answering([]);
            expect(await withFetch(denied.impl, read)).toEqual({ kind: 'EXPIRED' });
            expect(denied.urls).toEqual([]);
            expect(calls).toEqual(
              Array(4).fill([
                endpoint + '/insurance-simulations',
                payload.submissionId,
                {
                  operation: 'NEW_SALE_STATUS',
                  receipt: 'BOUND_V1',
                  selection: { ...selection, adapterBinding: saleBindings.sampleB },
                },
              ]),
            );
          });

          it('verifies the reviewed purpose, original adapter, overlap and exact signed rial amounts before showing a sale', async () => {
            const slot = await saleSlot();
            const { recoveryReference } = await confirmationForm();
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const calls: string[] = [];
            for (const [variant, kind] of [
              ['original', 'SIMULATED'],
              ['legacy', 'UNAVAILABLE'],
              ['other adapter', 'UNAVAILABLE'],
              ['missing adapter', 'UNAVAILABLE'],
              ['other overlap', 'UNAVAILABLE'],
              ['other prices', 'UNVERIFIED'],
            ] as const) {
              const recoveredOffer =
                variant === 'other prices' ? { ...selected, ...fresh } : selected;
              const result = await withFetch(
                async (url, init) => {
                  calls.push(String(url));
                  const headers = new Headers(init?.headers);
                  const adapter =
                    variant === 'other adapter' ? saleBindings.sampleA : saleBindings.sampleB;
                  const saleAdapterProof =
                    variant === 'missing adapter'
                      ? undefined
                      : createHmac('sha256', manager.accessToken)
                          .update(
                            JSON.stringify([
                              'rasta:insurance-new-sale-adapter:v1',
                              headers.get('Idempotency-Key'),
                              receipt.reference,
                              adapter,
                            ]),
                          )
                          .digest('base64url');
                  const review =
                    variant === 'legacy'
                      ? undefined
                      : { coverageOverlap: variant === 'other overlap', offer: recoveredOffer };
                  return answering(
                    {
                      ...recovered,
                      selection: { ...selection, offer: recoveredOffer },
                      saleAdapterProof,
                      receiptProof: proof(headers, manager.subject, saleAdapterProof, review),
                    },
                    201,
                  ).impl(url, init);
                },
                () => submitReviewedNewSaleRecovery(ASSET, slot, recoveryReference, form),
              );
              expect(result).toEqual(
                kind === 'SIMULATED'
                  ? {
                      kind,
                      sample: 'sampleB',
                      offer: selected,
                      window: both.window,
                      policyLookup: expect.any(String),
                    }
                  : { kind },
              );
            }
            expect(calls).toEqual(Array(6).fill(endpoint + '/insurance-simulations'));
          });

          it('authenticates the expired sale’s adapter evidence without exposing it or fetching prices', async () => {
            const slot = await saleSlot();
            jest.setSystemTime(new Date(both.window.validFrom));
            const original = 'B'.repeat(43);
            const replacement = 'C'.repeat(43);
            const calls: string[] = [];
            function read(
              signed: string | undefined,
              received: string | undefined,
            ): ReturnType<typeof recoverInsuranceNewSale> {
              return withFetch(
                async (url, init) => {
                  calls.push(String(url));
                  const headers = new Headers(init?.headers);
                  return answering({
                    ...recovered,
                    saleAdapterProof: received,
                    receiptProof: proof(headers, manager.subject, signed),
                  }).impl(url, init);
                },
                () => recoverInsuranceNewSale(manager, ASSET, slot),
              );
            }
            expect(await read(original, original)).toEqual({
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: 'sampleB',
              window: both.window,
              offer: selected,
            });
            const mismatches = [
              [original, replacement],
              [original, undefined],
              [undefined, original],
              ['malformed', 'malformed'],
            ] as const;
            for (const [signed, received] of mismatches) {
              expect(await read(signed, received)).toEqual({ kind: 'UNAVAILABLE' });
            }
            expect(calls).toEqual(
              Array(mismatches.length + 1).fill(endpoint + '/insurance-simulations'),
            );
          });

          it('refuses malformed quote days or missing CSRF before any lookup', async () => {
            const slot = await saleSlot();
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const blocked = answering([]);
            await withFetch(blocked.impl, async () => {
              for (const day of ['', '2027-02-29', '2027-1-10', '2027-01-10T00:00:00Z']) {
                expect(
                  await submitNewSaleRecovery(ASSET, slot, form, 'PRICE_CHOICES', day),
                ).toEqual({
                  kind: 'UNVERIFIED',
                });
              }
              form.delete(CSRF_FIELD);
              expect(
                await submitNewSaleRecovery(ASSET, slot, form, 'SAVED_CHOICES', originalQuoteDay),
              ).toEqual({
                kind: 'REFUSED',
                reason: 'CSRF',
              });
            });
            expect(blocked.urls).toEqual([]);
          });

          it.each([
            { reviewed: false, unresolved: undefined, quoteDay: undefined },
            { reviewed: true, unresolved: undefined, quoteDay: undefined },
            { reviewed: false, unresolved: true, quoteDay: undefined },
            { reviewed: false, unresolved: false, quoteDay: undefined },
            { reviewed: false, unresolved: undefined, quoteDay: originalQuoteDay },
            { reviewed: false, unresolved: true, quoteDay: originalQuoteDay },
            { reviewed: false, unresolved: false, quoteDay: previousQuoteDay },
          ])(
            'binds choices and selected receipt to owner, challenge, review $reviewed, unresolved $unresolved and day $quoteDay',
            async ({ reviewed, unresolved, quoteDay }) => {
              const savedOnly = unresolved !== undefined;
              const slot = await saleSlot();
              const reference = reviewed ? (await confirmationForm()).recoveryReference : null;
              const otherReview = (await confirmationForm()).recoveryReference;
              const form = new FormData();
              form.set(CSRF_FIELD, manager.csrfToken);
              // A fresh recovery can show the recorded terms after the quote expired.
              if (quoteDay) jest.setSystemTime(new Date(both.window.validTo));
              const list = () =>
                reference
                  ? submitReviewedNewSaleRecovery(ASSET, slot, reference, form)
                  : submitNewSaleRecovery(
                      ASSET,
                      slot,
                      form,
                      savedOnly ? 'SAVED_CHOICES' : 'PRICE_CHOICES',
                      quoteDay,
                    );
              const operation = reviewed ? 'NEW_SALE_REVIEW_RECOVERY' : 'NEW_SALE_RECOVERY';
              const choices = ['sc1_' + '1'.repeat(64), 'sc1_' + '2'.repeat(64)];
              const listed = unresolved ? choices.slice(1) : choices;
              const request = {
                operation,
                receipt: 'BOUND_V1',
                ...(quoteDay && { quoteDay }),
                ...(!reviewed && { includePriceChoices: true }),
                ...(savedOnly && { savedOnly: true }),
                ...(reviewed && {
                  review: { selection: { ...selection, adapterBinding: saleBindings.sampleB } },
                }),
              };
              const calls: unknown[] = [];
              const variants = [
                'replayed',
                'reordered',
                'duplicate',
                'extra',
                'swapped status',
                'wrong scope',
                ...(quoteDay ? ['missing day', 'wrong day'] : []),
                'valid',
              ];
              for (const variant of variants) {
                const result = await withFetch(async (url, init) => {
                  calls.push([String(url), JSON.parse(String(init?.body))]);
                  const offered = variant === 'duplicate' ? [choices[0], choices[0]] : listed;
                  const signedStatus =
                    variant === 'wrong scope' ? (savedOnly ? undefined : true) : unresolved;
                  const proof = createHmac('sha256', manager.accessToken)
                    .update(
                      JSON.stringify([
                        'rasta:insurance-new-sale-choices:v1',
                        operation,
                        manager.organizationId,
                        manager.subject,
                        ASSET,
                        variant === 'replayed'
                          ? 'stale'
                          : new Headers(init?.headers).get('Idempotency-Key'),
                        ...(quoteDay && variant !== 'missing day'
                          ? [variant === 'wrong day' ? '2027-01-08' : quoteDay]
                          : []),
                        ...(reviewed
                          ? [
                              'sampleB',
                              both.window.coverage,
                              both.window.validFrom,
                              both.window.validTo,
                              selected.currency,
                              selected.premiumMinor,
                              selected.deductibleMinor,
                              saleBindings.sampleB,
                              false,
                            ]
                          : []),
                        ...(signedStatus !== undefined ? [signedStatus] : []),
                        offered,
                      ]),
                    )
                    .digest('base64url');
                  return answering({
                    status: 'CHOICES',
                    choices: variant === 'reordered' ? [...choices].reverse() : offered,
                    choicesProof: proof,
                    unresolved: variant === 'swapped status' ? !unresolved : signedStatus,
                    ...(variant === 'extra' && { reference: receipt.reference }),
                  }).impl(url, init);
                }, list);
                if (variant !== 'valid') {
                  expect(result).toEqual({ kind: 'UNAVAILABLE' });
                  continue;
                }
                if (result.kind !== 'CHOICES') throw new Error('Missing sealed choices');
                expect(result).toEqual({
                  kind: 'CHOICES',
                  choices: listed.map(() => expect.any(String)),
                  ...(savedOnly && { unresolved }),
                });
                for (const value of [
                  ...choices,
                  receipt.reference,
                  selected.premiumMinor,
                  saleBindings.sampleB,
                ])
                  expect(JSON.stringify(result)).not.toContain(value);
                const choice = result.choices[listed.length - 1]!;
                const choose = (token = choice) =>
                  submitNewSaleChoice(ASSET, slot, token, reference, form);
                const denied = answering([]);
                await withFetch(denied.impl, async () => {
                  form.delete(CSRF_FIELD);
                  expect(await choose()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                  form.set(CSRF_FIELD, manager.csrfToken);
                  form.set(SUBMISSION_FIELD, 'write');
                  expect(await choose()).toEqual({ kind: 'UNAVAILABLE' });
                  form.delete(SUBMISSION_FIELD);
                  expect(await choose(choices[1])).toEqual({ kind: 'UNVERIFIED' });
                  expect(await choose('x' + choice)).toEqual({ kind: 'UNVERIFIED' });
                  expect(await submitNewSaleChoice(ASSET, slot, choice, otherReview, form)).toEqual(
                    { kind: quoteDay ? 'EXPIRED' : 'UNVERIFIED' },
                  );
                  for (const actor of [
                    SESSION,
                    { ...manager, subject: 'USR_2' },
                    {
                      ...manager,
                      organizationId: 'ORG_2',
                      accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                    },
                  ]) {
                    jest.mocked(currentSession).mockResolvedValueOnce(actor);
                    expect(await choose()).toEqual({ kind: 'UNAVAILABLE' });
                  }
                });
                expect(denied.urls).toEqual([]);
                for (const signed of [undefined, ...choices]) {
                  const read = await withFetch(async (url, init) => {
                    calls.push([String(url), JSON.parse(String(init?.body))]);
                    const headers = new Headers(init?.headers);
                    const saleAdapterProof = createHmac('sha256', manager.accessToken)
                      .update(
                        JSON.stringify([
                          'rasta:insurance-new-sale-adapter:v1',
                          headers.get('Idempotency-Key'),
                          receipt.reference,
                          saleBindings.sampleB,
                        ]),
                      )
                      .digest('base64url');
                    return answering({
                      ...recovered,
                      saleAdapterProof,
                      receiptProof: proof(
                        headers,
                        manager.subject,
                        saleAdapterProof,
                        reviewed ? { coverageOverlap: false, offer: selected } : undefined,
                        signed,
                        quoteDay,
                      ),
                    }).impl(url, init);
                  }, choose);
                  expect(read).toEqual(
                    signed === choices[1] && quoteDay !== previousQuoteDay
                      ? {
                          kind: 'SIMULATED',
                          policyLookup: expect.any(String),
                          sample: 'sampleB',
                          window: both.window,
                          offer: selected,
                          ...(unresolved && { unresolved: true }),
                        }
                      : { kind: 'UNAVAILABLE' },
                  );
                }
                jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
                expect(await withFetch(denied.impl, choose)).toEqual({ kind: 'EXPIRED' });
                expect(denied.urls).toEqual([]);
              }
              const path = endpoint + '/insurance-simulations';
              expect(calls).toEqual([
                ...Array(variants.length).fill([path, request]),
                ...Array(3).fill([path, { ...request, choice: choices[1] }]),
              ]);
            },
          );

          it.each([undefined, originalQuoteDay])('pending sale for %s', async (quoteDay) => {
            const dayScope = quoteDay ? [quoteDay] : [];
            const slot = await saleSlot();
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const choice = 'sc1_' + '1'.repeat(64);
            const scope = [manager.organizationId, manager.subject, ASSET];
            const sign = (...values: unknown[]): string =>
              createHmac('sha256', manager.accessToken)
                .update(JSON.stringify(values))
                .digest('base64url');
            const calls: unknown[] = [];
            const read =
              (answer: (key: string) => unknown): typeof fetch =>
              async (url, init) => {
                const key = new Headers(init?.headers).get('Idempotency-Key');
                if (!key) throw new Error('Missing recovery request key');
                calls.push([
                  String(url),
                  init?.method,
                  init?.cache,
                  JSON.parse(String(init?.body)),
                ]);
                return answering(answer(key)).impl(url, init);
              };
            const request = (fields: object): unknown[] => [
              endpoint + '/insurance-simulations',
              'POST',
              'no-store',
              {
                operation: 'NEW_SALE_RECOVERY',
                receipt: 'BOUND_V1',
                includePriceChoices: true,
                ...(quoteDay && { quoteDay }),
                ...fields,
              },
            ];
            const list = async (unresolved: boolean): Promise<string> => {
              const result = await withFetch(
                read((key) => ({
                  status: 'CHOICES',
                  choices: [choice],
                  unresolved,
                  choicesProof: sign(
                    'rasta:insurance-new-sale-choices:v1',
                    'NEW_SALE_RECOVERY',
                    ...scope,
                    key,
                    ...dayScope,
                    unresolved,
                    [choice],
                  ),
                })),
                () => submitNewSaleRecovery(ASSET, slot, form, 'SAVED_CHOICES', quoteDay),
              );
              if (result.kind !== 'CHOICES') throw new Error('Missing saved sale choice');
              return result.choices[0]!;
            };
            const token = await list(true);
            const settled = await list(false);
            expect(calls.splice(0)).toEqual([
              request({ savedOnly: true }),
              request({ savedOnly: true }),
            ]);
            const inspect = (inspectPending: string) =>
              submitNewSaleRecovery(ASSET, slot, form, { inspectPending });
            const reconcile = (reconcilePending: string) =>
              submitNewSaleRecovery(ASSET, slot, form, { reconcilePending });
            const blocked = answering([]);
            await withFetch(blocked.impl, async () => {
              expect(await inspect(settled)).toEqual({ kind: 'UNVERIFIED' });
              expect(
                await submitNewSaleRecovery(
                  ASSET,
                  slot,
                  form,
                  { inspectPending: token },
                  previousQuoteDay,
                ),
              ).toEqual({ kind: 'UNVERIFIED' });
              expect(await inspect(choice)).toEqual({ kind: 'UNVERIFIED' });
              expect(await reconcile(token)).toEqual({ kind: 'UNVERIFIED' });
              expect(
                await submitNewSaleRecovery(ASSET, slot, form, {
                  inspectPending: token,
                  reconcilePending: token,
                }),
              ).toEqual({ kind: 'UNVERIFIED' });
              form.delete(CSRF_FIELD);
              expect(await inspect(token)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
            });
            const pending = { ...selection, coverageOverlap: true };
            const terms = (offer: typeof selected): string[] => [
              selection.sample,
              both.window.coverage,
              both.window.validFrom,
              both.window.validTo,
              offer.currency,
              offer.premiumMinor,
              offer.deductibleMinor,
            ];
            const inspection = (
              signedChoice: string,
              overlap: boolean,
              offer = selected,
              renewalWindowClosed = false,
            ) =>
              withFetch(
                read((key) => ({
                  status: 'PENDING_REVIEW',
                  selection: pending,
                  ...(renewalWindowClosed && { renewalWindowClosed }),
                  ownershipBinding: binding,
                  reviewProof: sign(
                    'rasta:insurance-new-sale-pending-review:v1',
                    ...scope,
                    key,
                    ...dayScope,
                    signedChoice,
                    binding,
                    ...terms(offer),
                    overlap,
                  ),
                })),
                () => inspect(token),
              );
            expect(await inspection('sc1_' + '2'.repeat(64), true)).toEqual({
              kind: 'UNAVAILABLE',
            });
            expect(await inspection(choice, false)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await inspection(choice, true, { ...selected, ...fresh })).toEqual({
              kind: 'UNAVAILABLE',
            });
            const reviewed = await inspection(choice, true);
            expect(calls.splice(0)).toEqual(
              Array(4).fill(request({ pendingReview: { action: 'INSPECT', choice } })),
            );
            expect(reviewed).toEqual({
              kind: 'PENDING_REVIEW',
              sample: selection.sample,
              window: both.window,
              offer: selected,
              coverageOverlap: true,
              reference: expect.any(String),
            });
            if (reviewed.kind !== 'PENDING_REVIEW' || reviewed.renewalWindowClosed)
              throw new Error('Missing sealed sale terms');
            expect(await inspection(choice, true, selected, true)).toEqual({
              kind: 'UNAVAILABLE',
            });
            expect(calls.splice(0)).toEqual([
              request({ pendingReview: { action: 'INSPECT', choice } }),
            ]);
            const { reference } = reviewed;
            await withFetch(blocked.impl, async () => {
              expect(await inspect(reference)).toEqual({ kind: 'UNVERIFIED' });
              expect(await reconcile('x' + reference)).toEqual({ kind: 'UNVERIFIED' });
              expect(await submitNewSaleChoice(ASSET, slot, reference, null, form)).toEqual({
                kind: 'UNVERIFIED',
              });
              form.delete(CSRF_FIELD);
              expect(await reconcile(reference)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              for (const actor of [
                { ...manager, subject: 'USR_2' },
                {
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                },
              ]) {
                jest.mocked(currentSession).mockResolvedValueOnce(actor);
                expect(await reconcile(reference)).toEqual({ kind: 'UNAVAILABLE' });
              }
            });
            const status = (offer: typeof selected, overlap: boolean, bound = true) =>
              withFetch(
                read((key) => {
                  const saleAdapterProof = sign(
                    'rasta:insurance-new-sale-adapter:v1',
                    key,
                    receipt.reference,
                    saleBindings.sampleB,
                  );
                  return {
                    ...recovered,
                    selection: { ...selection, offer },
                    ...(bound && { saleAdapterProof }),
                    receiptProof: sign(
                      'rasta:insurance-new-sale-recovery:v1',
                      ...scope,
                      key,
                      ...dayScope,
                      receipt.reference,
                      binding,
                      ...terms(offer),
                      ...(bound ? [saleAdapterProof] : []),
                      overlap,
                      'RECONCILE',
                      choice,
                    ),
                  };
                }),
                () => reconcile(reference),
              );
            expect(
              await withFetch(
                read(() => ({ status: 'UNVERIFIED' })),
                () => reconcile(reference),
              ),
            ).toEqual({ kind: 'UNVERIFIED' });
            expect(await status(selected, true, false)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await status(selected, false)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await status({ ...selected, ...fresh }, true)).toEqual({
              kind: 'TERMS_CHANGED',
            });
            expect(await status(selected, true)).toEqual({
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: selection.sample,
              window: both.window,
              offer: selected,
            });
            expect(calls).toEqual(
              Array(5).fill(
                request({
                  pendingReview: {
                    action: 'RECONCILE',
                    choice,
                    selection: pending,
                    ownershipBinding: binding,
                  },
                }),
              ),
            );
            const denied = answering({ code: 'FORBIDDEN', message: 'Denied' }, 403);
            expect(await withFetch(denied.impl, () => reconcile(reference))).toEqual({
              kind: 'DENIED',
            });
            jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
            await withFetch(blocked.impl, async () => {
              expect(await inspect(token)).toEqual({ kind: 'EXPIRED' });
              expect(await reconcile(reference)).toEqual({ kind: 'EXPIRED' });
            });
            expect(blocked.urls).toEqual([]);
          });

          it('keeps a saved sale list private until selection and distinguishes denial from missing evidence', async () => {
            const slot = await saleSlot();
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const list = () => submitNewSaleRecovery(ASSET, slot, form, 'SAVED_CHOICES');
            const path = endpoint + '/insurance-simulations';
            const blocked = answering({}, 503);
            expect(
              await withFetch(blocked.impl, () =>
                // @ts-expect-error A caller can supply an invalid action argument at runtime.
                submitNewSaleRecovery(ASSET, slot, form, 'RECONCILE'),
              ),
            ).toEqual({ kind: 'UNVERIFIED' });
            expect(blocked.urls).toEqual([]);
            for (const [status, code] of [
              [403, 'FORBIDDEN'],
              [404, 'NOT_FOUND'],
            ] as const) {
              const denied = answering({ code, message: 'Denied' }, status);
              expect(await withFetch(denied.impl, list)).toEqual({ kind: 'DENIED' });
              expect(denied.urls).toEqual([path]);
            }
            expect(await withFetch(blocked.impl, list)).toEqual({ kind: 'UNAVAILABLE' });
            expect(blocked.urls).toEqual([path]);
            expect(await withFetch(answering({ status: 'UNVERIFIED' }).impl, list)).toEqual({
              kind: 'UNVERIFIED',
            });
            expect(
              await withFetch(async (url, init) => {
                const receiptProof = proof(new Headers(init?.headers));
                return answering({ ...recovered, receiptProof }).impl(url, init);
              }, list),
            ).toEqual({ kind: 'UNAVAILABLE' });
          });

          it('authenticates a status-only retry with a new proof key and discloses only verified terms', async () => {
            const slot = await saleSlot();
            const form = new FormData();
            form.set(CSRF_FIELD, manager.csrfToken);
            const submitRead = () => submitNewSaleRecovery(ASSET, slot, form);
            const keys = new Set<string>();
            const calls: string[] = [];
            await withFetch(
              async (url, init) => {
                const headers = new Headers(init?.headers);
                calls.push(String(url));
                expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
                expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
                expect(init?.cache).toBe('no-store');
                expect(init?.method).toBe('POST');
                expect(JSON.parse(String(init?.body))).toEqual({
                  operation: 'NEW_SALE_RECOVERY',
                  receipt: 'BOUND_V1',
                  includePriceChoices: true,
                });
                const key = headers.get('Idempotency-Key');
                if (!key) throw new Error('Missing receipt request id');
                keys.add(key);
                if (calls.length === 1) return answering({}, 503).impl(url, init);
                return answering({ ...recovered, receiptProof: proof(headers) }).impl(url, init);
              },
              async () => {
                expect(await submitRead()).toEqual({ kind: 'UNAVAILABLE' });
                jest.setSystemTime(new Date(both.window.validFrom));
                expect(await submitRead()).toEqual({
                  kind: 'SIMULATED',
                  policyLookup: expect.any(String),
                  sample: 'sampleB',
                  window: both.window,
                  offer: selected,
                });
              },
            );
            expect(keys.size).toBe(2);
            expect(calls).toEqual(Array(2).fill(endpoint + '/insurance-simulations'));
          });

          it('rejects missing session, CSRF failures, purchase data and a stale or unauthorized slot before the gateway', async () => {
            const slot = await saleSlot();
            const form = new FormData();
            const submitRead = () => submitNewSaleRecovery(ASSET, slot, form);
            const denied = answering([]);
            await withFetch(denied.impl, async () => {
              jest.mocked(currentSession).mockResolvedValueOnce(null);
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, 'wrong');
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.append(CSRF_FIELD, manager.csrfToken);
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.set(SUBMISSION_FIELD, 'forged');
              expect(await submitRead()).toEqual({ kind: 'UNAVAILABLE' });
              form.delete(SUBMISSION_FIELD);
              for (const session of [
                SESSION,
                { ...manager, subject: 'USR_2' },
                {
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                },
              ]) {
                jest.mocked(currentSession).mockResolvedValueOnce(session);
                expect(await submitRead()).toEqual({ kind: 'UNAVAILABLE' });
              }
              expect(
                await recoverInsuranceNewSale({ ...manager, csrfToken: 'rotated' }, ASSET, slot),
              ).toBeUndefined();
              expect(
                await recoverInsuranceNewSale(manager, ASSET.slice(0, -1) + '1', slot),
              ).toBeUndefined();
              expect(await recoverInsuranceNewSale(manager, ASSET, 'stale')).toBeUndefined();
            });
            expect(denied.urls).toEqual([]);
          });

          it('withholds ambiguous status, replayed or foreign proofs, changed ownership, prices and extra data', async () => {
            const slot = await saleSlot();
            const read = () => recoverInsuranceNewSale(manager, ASSET, slot);
            expect(await withFetch(answering({ status: 'UNVERIFIED' }).impl, read)).toEqual({
              kind: 'UNVERIFIED',
            });
            for (const change of [
              (h: Headers) => ({ receiptProof: proof(h, 'USR_2') }),
              () => ({ receiptProof: proof(new Headers()) }),
              () => ({ ownershipBinding: 'B'.repeat(43) }),
              () => ({ selection: { ...selection, adapterBinding: 'B'.repeat(43) } }),
              () => ({ selection: { ...selection, offer: { ...selected, ...fresh } } }),
              () => ({ policyNumber: renewal.policyNumber }),
              () => ({ status: 'UNVERIFIED' }),
            ]) {
              const result = await withFetch(async (url, init) => {
                const headers = new Headers(init?.headers);
                return answering({
                  ...recovered,
                  receiptProof: proof(headers),
                  ...change(headers),
                }).impl(url, init);
              }, read);
              expect(result).toEqual({ kind: 'UNAVAILABLE' });
            }
          });
        });

        describe('renewal receipt without browser state', () => {
          function proof(
            headers: Headers,
            actor = manager.subject,
            extraBinding?: string,
            reviewed?: typeof recovered,
            reconciled?: typeof recovered,
          ): string {
            const evidence = reconciled ?? reviewed ?? recovered;
            const { sample, window, offer } = evidence.selection;
            return createHmac('sha256', manager.accessToken)
              .update(
                JSON.stringify([
                  reviewed
                    ? 'rasta:insurance-renewal-review-recovery:v1'
                    : 'rasta:insurance-renewal-recovery:v1',
                  manager.organizationId,
                  actor,
                  ASSET,
                  renewal.id,
                  headers.get('Idempotency-Key'),
                  evidence.reference,
                  evidence.ownershipBinding,
                  sample,
                  window.coverage,
                  window.validFrom,
                  window.validTo,
                  offer.currency,
                  offer.premiumMinor,
                  offer.deductibleMinor,
                  ...(reconciled ? ['RECONCILE'] : []),
                  ...(extraBinding ? [extraBinding] : []),
                ]),
              )
              .digest('base64url');
          }

          const selection = {
            kind: 'REVIEWED',
            sample: 'sampleB',
            window: renewing.window,
            offer: selected,
          };
          const recovered = {
            status: 'RECOVERED',
            reference: receipt.reference,
            ownershipBinding: binding,
            selection,
          };
          const read = () => recoverInsuranceRenewal(manager, ASSET, renewal.id);

          function savedRenewalList() {
            const form = new FormData();
            const list = () => submitRenewalRecovery(ASSET, renewal.id, form, 'SAVED_CHOICES');
            const request = {
              operation: 'RENEWAL_RECOVERY',
              renewalPolicyId: renewal.id,
              includePriceChoices: true,
              savedOnly: true,
              receipt: 'BOUND_V1',
            };
            const choice = 'rc1_' + '1'.repeat(64);
            const load = (unresolved: boolean | undefined, signed: boolean, choices = [choice]) =>
              withFetch(async (url, init) => {
                if (String(url) === endpoint + '/insurance-policies')
                  return answering([renewal]).impl(url, init);
                expect(String(url)).toBe(endpoint + '/insurance-simulations');
                expect(JSON.parse(String(init?.body))).toEqual(request);
                const headers = new Headers(init?.headers);
                const choicesProof = createHmac('sha256', manager.accessToken)
                  .update(
                    JSON.stringify([
                      'rasta:insurance-renewal-choices:v1',
                      request.operation,
                      manager.organizationId,
                      manager.subject,
                      ASSET,
                      renewal.id,
                      headers.get('Idempotency-Key'),
                      signed,
                      choices,
                    ]),
                  )
                  .digest('base64url');
                return answering({ status: 'CHOICES', choices, unresolved, choicesProof }).impl(
                  url,
                  init,
                );
              }, list);
            return { form, list, load, choice, request };
          }

          it('authenticates the saved-only warning and preserves it when choosing one receipt', async () => {
            const { form, list, load, choice, request } = savedRenewalList();
            const denied = answering([]);
            await withFetch(denied.impl, async () => {
              expect(await list()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
            });
            expect(denied.urls).toEqual([]);
            form.set(CSRF_FIELD, manager.csrfToken);
            expect(await load(false, true)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await load(true, false)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await load(undefined, true, [choice, 'rc1_' + '2'.repeat(64)])).toEqual({
              kind: 'UNAVAILABLE',
            });
            expect(await load(true, true, [choice, choice])).toEqual({ kind: 'UNAVAILABLE' });
            expect(await load(true, true, ['sc1_' + '1'.repeat(64)])).toEqual({
              kind: 'UNAVAILABLE',
            });
            expect(
              await load(
                true,
                true,
                Array.from({ length: 20 }, (_, i) => 'rc1_' + i.toString(16).padStart(64, '0')),
              ),
            ).toEqual({ kind: 'UNAVAILABLE' });
            for (const unresolved of [true, false]) {
              const result = await load(unresolved, unresolved);
              if (result.kind !== 'CHOICES') throw new Error('Missing saved renewal choices');
              expect(result).toEqual({
                kind: 'CHOICES',
                unresolved,
                choices: [expect.any(String)],
              });
              const token = result.choices[0]!;
              expect(token).not.toContain(choice);
              const selectedResult = await withFetch(
                async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  expect(String(url)).toBe(endpoint + '/insurance-simulations');
                  expect(JSON.parse(String(init?.body))).toEqual({ ...request, choice });
                  return answering({
                    ...recovered,
                    receiptProof: proof(new Headers(init?.headers), manager.subject, choice),
                  }).impl(url, init);
                },
                () => submitRenewalRecovery(ASSET, renewal.id, form, { choice: token }),
              );
              expect(selectedResult).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: selection.sample,
                window: selection.window,
                offer: selected,
                ...(unresolved && { unresolved: true }),
              });
            }
          });

          it('binds the inspection to a saved timeout and only reconciles the exact authenticated terms', async () => {
            const expiry = Date.parse(renewal.validTo);
            jest.setSystemTime(expiry - 1);
            const { form, load, choice } = savedRenewalList();
            form.set(CSRF_FIELD, manager.csrfToken);
            const list = await load(true, true);
            const settled = await load(false, false);
            if (list.kind !== 'CHOICES' || settled.kind !== 'CHOICES')
              throw new Error('Missing saved renewal choices');
            const token = list.choices[0]!;
            const inspect = (inspectPending: string) =>
              submitRenewalRecovery(ASSET, renewal.id, form, { inspectPending });
            const reconcile = (reconcilePending: string) =>
              submitRenewalRecovery(ASSET, renewal.id, form, { reconcilePending });
            const blocked = answering([]);
            await withFetch(blocked.impl, async () => {
              expect(await inspect(settled.choices[0]!)).toEqual({ kind: 'UNVERIFIED' });
              expect(await reconcile(token)).toEqual({ kind: 'UNVERIFIED' });
            });
            const lookup = (
              signedChoice: string,
              {
                closed = false,
                signedClosed = closed,
                expireInTransit = false,
              }: { closed?: boolean; signedClosed?: boolean; expireInTransit?: boolean } = {},
            ) =>
              withFetch(
                async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  expect(String(url)).toBe(endpoint + '/insurance-simulations');
                  expect(JSON.parse(String(init?.body))).toEqual({
                    operation: 'RENEWAL_RECOVERY',
                    renewalPolicyId: renewal.id,
                    includePriceChoices: true,
                    pendingReview: { action: 'INSPECT', choice },
                    receipt: 'BOUND_V1',
                  });
                  const reviewProof = createHmac('sha256', manager.accessToken)
                    .update(
                      JSON.stringify([
                        'rasta:insurance-renewal-pending-review:v1',
                        manager.organizationId,
                        manager.subject,
                        ASSET,
                        renewal.id,
                        new Headers(init?.headers).get('Idempotency-Key'),
                        signedChoice,
                        binding,
                        selection.sample,
                        selection.window.coverage,
                        selection.window.validFrom,
                        selection.window.validTo,
                        selected.currency,
                        selected.premiumMinor,
                        selected.deductibleMinor,
                        ...(signedClosed ? [true] : []),
                      ]),
                    )
                    .digest('base64url');
                  if (expireInTransit) jest.setSystemTime(expiry);
                  return answering({
                    status: 'PENDING_REVIEW',
                    selection,
                    ownershipBinding: binding,
                    ...(closed && { renewalWindowClosed: true }),
                    reviewProof,
                  }).impl(url, init);
                },
                () => inspect(token),
              );
            expect(await lookup('rc1_' + '2'.repeat(64))).toEqual({ kind: 'UNAVAILABLE' });
            expect(await lookup(choice, { closed: true, signedClosed: false })).toEqual({
              kind: 'UNAVAILABLE',
            });
            expect(await lookup(choice, { signedClosed: true })).toEqual({ kind: 'UNAVAILABLE' });
            const readOnly = {
              kind: 'PENDING_REVIEW',
              renewalWindowClosed: true,
              sample: selection.sample,
              window: selection.window,
              offer: selected,
            };
            expect(await lookup(choice, { closed: true })).toEqual(readOnly);
            const result = await lookup(choice);
            expect(result).toEqual({
              kind: 'PENDING_REVIEW',
              sample: selection.sample,
              window: selection.window,
              offer: selected,
              reference: expect.any(String),
            });
            if (result.kind !== 'PENDING_REVIEW' || result.renewalWindowClosed)
              throw new Error('Missing renewal review');
            const { reference } = result;
            expect(reference).not.toContain(choice);
            expect(reference).not.toContain(binding);
            await withFetch(blocked.impl, async () => {
              expect(await inspect(reference)).toEqual({ kind: 'UNVERIFIED' });
              expect(await reconcile(reference + 'x')).toEqual({ kind: 'UNVERIFIED' });
              form.delete(CSRF_FIELD);
              expect(await reconcile(reference)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
            });
            const changed = {
              ...recovered,
              selection: { ...selection, offer: { ...selected, ...fresh } },
            };
            const repriced = await withFetch(
              async (url, init) => {
                if (String(url) === endpoint + '/insurance-policies')
                  return answering([renewal]).impl(url, init);
                expect(JSON.parse(String(init?.body))).toEqual({
                  operation: 'RENEWAL_RECOVERY',
                  renewalPolicyId: renewal.id,
                  includePriceChoices: true,
                  pendingReview: {
                    action: 'RECONCILE',
                    choice,
                    selection,
                    ownershipBinding: binding,
                  },
                  receipt: 'BOUND_V1',
                });
                return answering({
                  ...changed,
                  receiptProof: proof(
                    new Headers(init?.headers),
                    manager.subject,
                    choice,
                    undefined,
                    changed,
                  ),
                }).impl(url, init);
              },
              () => reconcile(reference),
            );
            expect(repriced).toEqual({ kind: 'TERMS_CHANGED' });
            expect(await lookup(choice, { expireInTransit: true })).toEqual(readOnly);
            jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
            await withFetch(blocked.impl, async () => {
              expect(await inspect(token)).toEqual({ kind: 'EXPIRED' });
              expect(await reconcile(reference)).toEqual({ kind: 'EXPIRED' });
            });
            expect(blocked.urls).toEqual([]);
          });

          it('requires an authenticated price list and explicit choice when the review is lost', async () => {
            const form = new FormData();
            const list = () => submitRenewalRecovery(ASSET, renewal.id, form, 'PRICE_CHOICES');
            const choose = (choice: string) =>
              submitRenewalRecovery(ASSET, renewal.id, form, { choice });
            const choices = ['rc1_' + '1'.repeat(64), 'rc1_' + '2'.repeat(64)];
            const denied = answering([]);
            await withFetch(denied.impl, async () => {
              expect(await list()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              expect(await choose(choices[1]!)).toEqual({ kind: 'UNVERIFIED' });
            });
            const request = {
              operation: 'RENEWAL_RECOVERY',
              renewalPolicyId: renewal.id,
              includePriceChoices: true,
              receipt: 'BOUND_V1',
            };
            const load = (variant: 'policy' | 'reordered' | 'premature' | 'valid') =>
              withFetch(async (url, init) => {
                if (String(url) === endpoint + '/insurance-policies')
                  return answering([renewal]).impl(url, init);
                expect(String(url)).toBe(endpoint + '/insurance-simulations');
                expect(JSON.parse(String(init?.body))).toEqual(request);
                const headers = new Headers(init?.headers);
                if (variant === 'premature')
                  return answering({ ...recovered, receiptProof: proof(headers) }).impl(url, init);
                const choicesProof = createHmac('sha256', manager.accessToken)
                  .update(
                    JSON.stringify([
                      'rasta:insurance-renewal-choices:v1',
                      request.operation,
                      manager.organizationId,
                      manager.subject,
                      ASSET,
                      variant === 'policy' ? 'INS-SEED-0009' : renewal.id,
                      headers.get('Idempotency-Key'),
                      choices,
                    ]),
                  )
                  .digest('base64url');
                return answering({
                  status: 'CHOICES',
                  choices: variant === 'reordered' ? [...choices].reverse() : choices,
                  choicesProof,
                }).impl(url, init);
              }, list);
            for (const variant of ['policy', 'reordered', 'premature'] as const)
              expect(await load(variant)).toEqual({ kind: 'UNAVAILABLE' });
            const result = await load('valid');
            if (result.kind !== 'CHOICES') throw new Error('Missing renewal choices');
            expect(result.choices).toHaveLength(2);
            for (const value of [...choices, binding, receipt.reference, renewal.policyNumber])
              expect(JSON.stringify(result)).not.toContain(value);
            const token = result.choices[1]!;
            await withFetch(denied.impl, async () => {
              form.delete(CSRF_FIELD);
              expect(await choose(token)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              expect(await choose('x' + token)).toEqual({ kind: 'UNVERIFIED' });
              for (const session of [
                {
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                },
                { ...manager, subject: 'USR_2' },
              ])
                expect(
                  await recoverInsuranceRenewal(session, ASSET, renewal.id, { choice: token }),
                ).toEqual({ kind: 'UNVERIFIED' });
            });
            const changed = answering([{ ...renewal, premiumMinor: '9007199254740993' }]);
            expect(await withFetch(changed.impl, () => choose(token))).toEqual({
              kind: 'TERMS_CHANGED',
            });
            expect(changed.urls).toEqual([endpoint + '/insurance-policies']);

            const retrieve = (signedChoice?: string, status = 200) =>
              withFetch(
                async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  expect(String(url)).toBe(endpoint + '/insurance-simulations');
                  expect(JSON.parse(String(init?.body))).toEqual({
                    ...request,
                    choice: choices[1],
                  });
                  if (status !== 200)
                    return answering(
                      { code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', message: 'Denied' },
                      status,
                    ).impl(url, init);
                  return answering(
                    {
                      ...recovered,
                      receiptProof: proof(
                        new Headers(init?.headers),
                        manager.subject,
                        signedChoice,
                      ),
                    },
                    status,
                  ).impl(url, init);
                },
                () => choose(token),
              );
            for (const status of [403, 404])
              expect(await retrieve(undefined, status)).toEqual({ kind: 'DENIED' });
            expect(await retrieve()).toEqual({ kind: 'UNAVAILABLE' });
            expect(await retrieve(choices[0])).toEqual({ kind: 'UNAVAILABLE' });
            expect(await retrieve(choices[1])).toEqual({
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: selection.sample,
              window: selection.window,
              offer: selected,
            });
            jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
            expect(await withFetch(denied.impl, () => choose(token))).toEqual({ kind: 'EXPIRED' });
            expect(denied.urls).toEqual([]);
          });

          describe('recovery by the reviewed terms', () => {
            const lookup = (reference: unknown, session: WebSession = manager) =>
              recoverReviewedInsuranceRenewal(session, ASSET, renewal.id, reference);

            it('sends only the scoped review under a fresh lookup key and requires CSRF', async () => {
              const { recoveryReference } = await renewalConfirmation();
              const form = new FormData();
              const request = () =>
                submitReviewedRenewalRecovery(ASSET, renewal.id, recoveryReference, form);
              const calls: string[] = [];
              const keys = new Set<string>();
              await withFetch(
                async (url, init) => {
                  calls.push(String(url));
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  const headers = new Headers(init?.headers);
                  const key = headers.get('Idempotency-Key');
                  if (!key) throw new Error('Missing receipt request id');
                  keys.add(key);
                  expect(init?.method).toBe('POST');
                  expect(init?.cache).toBe('no-store');
                  expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
                  expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
                  expect(JSON.parse(String(init?.body))).toEqual({
                    operation: 'RENEWAL_REVIEW_RECOVERY',
                    renewalPolicyId: renewal.id,
                    receipt: 'BOUND_V1',
                    review: { ownershipBinding: binding, selection },
                  });
                  return answering({
                    ...recovered,
                    receiptProof: proof(headers, manager.subject, undefined, recovered),
                  }).impl(url, init);
                },
                async () => {
                  jest.mocked(currentSession).mockResolvedValueOnce(null);
                  expect(await request()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
                  expect(await request()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                  form.set(CSRF_FIELD, 'wrong');
                  expect(await request()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                  form.set(CSRF_FIELD, manager.csrfToken);
                  form.append(CSRF_FIELD, manager.csrfToken);
                  expect(await request()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                  form.set(CSRF_FIELD, manager.csrfToken);
                  form.set(SUBMISSION_FIELD, 'forged');
                  expect(await request()).toEqual({ kind: 'UNAVAILABLE' });
                  expect(calls).toEqual([]);
                  form.delete(SUBMISSION_FIELD);
                  const expected = {
                    kind: 'SIMULATED',
                    policyLookup: expect.any(String),
                    sample: selection.sample,
                    window: selection.window,
                    offer: selected,
                  };
                  expect(await request()).toEqual(expected);
                  expect(await request()).toEqual(expected);
                },
              );
              expect(keys.size).toBe(2);
              const pair = [endpoint + '/insurance-policies', endpoint + '/insurance-simulations'];
              expect(calls).toEqual([...pair, ...pair]);
            });

            it('requires CSRF for group reconciliation and rejects even a signed singleton reply', async () => {
              const { recoveryReference } = await renewalConfirmation();
              const form = new FormData();
              const reconcile = () =>
                submitReviewedRenewalRecovery(
                  ASSET,
                  renewal.id,
                  recoveryReference,
                  form,
                  'RECONCILE_WITH_CHOICES',
                );
              const denied = answering([]);
              await withFetch(denied.impl, async () => {
                expect(await reconcile()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                form.set(CSRF_FIELD, manager.csrfToken);
                form.set(SUBMISSION_FIELD, 'forged');
                expect(await reconcile()).toEqual({ kind: 'UNAVAILABLE' });
                form.delete(SUBMISSION_FIELD);
              });
              expect(denied.urls).toEqual([]);
              const requests: unknown[] = [];
              await withFetch(
                async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  requests.push(JSON.parse(String(init?.body)));
                  return answering({
                    ...recovered,
                    receiptProof: proof(
                      new Headers(init?.headers),
                      manager.subject,
                      undefined,
                      recovered,
                    ),
                  }).impl(url, init);
                },
                async () => {
                  expect(await reconcile()).toEqual({ kind: 'UNAVAILABLE' });
                },
              );
              expect(requests).toEqual([
                {
                  operation: 'RENEWAL_REVIEW_RECOVERY',
                  renewalPolicyId: renewal.id,
                  receipt: 'BOUND_V1',
                  review: { ownershipBinding: binding, selection },
                  includeChoices: true,
                  reconcileUnresolved: true,
                },
              ]);
            });

            it('binds ordered renewal choices and the selected receipt to one reviewed policy', async () => {
              const { recoveryReference } = await renewalConfirmation();
              const otherReview = (await renewalConfirmation()).recoveryReference;
              const form = new FormData();
              const list = () =>
                submitReviewedRenewalRecovery(
                  ASSET,
                  renewal.id,
                  recoveryReference,
                  form,
                  'REVIEW_WITH_CHOICES',
                );
              const choose = (choice: string, reference = recoveryReference) =>
                submitReviewedRenewalRecovery(ASSET, renewal.id, reference, form, { choice });
              const operation = 'RENEWAL_REVIEW_RECOVERY';
              const request = {
                operation,
                renewalPolicyId: renewal.id,
                receipt: 'BOUND_V1',
                review: { ownershipBinding: binding, selection },
              };
              const choices = ['rc1_' + '1'.repeat(64), 'rc1_' + '2'.repeat(64)];
              const denied = answering([]);
              await withFetch(denied.impl, async () => {
                expect(await list()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                form.set(CSRF_FIELD, manager.csrfToken);
                expect(await choose(choices[1]!)).toEqual({ kind: 'UNVERIFIED' });
              });
              const load = (variant: 'policy' | 'reordered' | 'duplicate' | 'sale' | 'valid') =>
                withFetch(async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  expect(String(url)).toBe(endpoint + '/insurance-simulations');
                  expect(JSON.parse(String(init?.body))).toEqual({
                    ...request,
                    includeChoices: true,
                  });
                  const offered = [...choices];
                  if (variant === 'duplicate') offered[1] = offered[0]!;
                  if (variant === 'sale') offered[1] = 'sc1_' + '2'.repeat(64);
                  const { sample, window, offer } = selection;
                  const choicesProof = createHmac('sha256', manager.accessToken)
                    .update(
                      JSON.stringify([
                        'rasta:insurance-renewal-choices:v1',
                        operation,
                        manager.organizationId,
                        manager.subject,
                        ASSET,
                        variant === 'policy' ? 'INS-SEED-0009' : renewal.id,
                        binding,
                        new Headers(init?.headers).get('Idempotency-Key'),
                        sample,
                        window.coverage,
                        window.validFrom,
                        window.validTo,
                        offer.currency,
                        offer.premiumMinor,
                        offer.deductibleMinor,
                        offered,
                      ]),
                    )
                    .digest('base64url');
                  return answering({
                    status: 'CHOICES',
                    choices: variant === 'reordered' ? offered.reverse() : offered,
                    choicesProof,
                  }).impl(url, init);
                }, list);
              for (const variant of ['policy', 'reordered', 'duplicate', 'sale'] as const)
                expect(await load(variant)).toEqual({ kind: 'UNAVAILABLE' });
              const result = await load('valid');
              if (result.kind !== 'CHOICES') throw new Error('Missing sealed choices');
              expect(result.choices).toHaveLength(2);
              for (const value of [...choices, binding, receipt.reference, recoveryReference])
                expect(JSON.stringify(result)).not.toContain(value);
              const token = result.choices[1]!;
              await withFetch(denied.impl, async () => {
                form.delete(CSRF_FIELD);
                expect(await choose(token)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                form.set(CSRF_FIELD, manager.csrfToken);
                expect(await choose(token, otherReview)).toEqual({ kind: 'UNVERIFIED' });
                expect(await choose('x' + token)).toEqual({ kind: 'UNVERIFIED' });
              });
              expect(denied.urls).toEqual([]);
              const retrieve = (signedChoice?: string) =>
                withFetch(
                  async (url, init) => {
                    if (String(url) === endpoint + '/insurance-policies')
                      return answering([renewal]).impl(url, init);
                    expect(JSON.parse(String(init?.body))).toEqual({
                      ...request,
                      choice: choices[1],
                    });
                    return answering({
                      ...recovered,
                      receiptProof: proof(
                        new Headers(init?.headers),
                        manager.subject,
                        signedChoice,
                        recovered,
                      ),
                    }).impl(url, init);
                  },
                  () => choose(token),
                );
              expect(await retrieve()).toEqual({ kind: 'UNAVAILABLE' });
              expect(await retrieve(choices[0])).toEqual({ kind: 'UNAVAILABLE' });
              expect(await retrieve(choices[1])).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: selection.sample,
                window: selection.window,
                offer: selected,
              });
            });

            it('requires CSRF and a proof for the exact saved attempt even with identical terms', async () => {
              const { recoveryReference } = await renewalConfirmation();
              const form = new FormData();
              const request = () =>
                submitReviewedRenewalRecovery(ASSET, renewal.id, recoveryReference, form, 'SAVED');
              const denied = answering([]);
              await withFetch(denied.impl, async () => {
                expect(await request()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
                form.set(CSRF_FIELD, manager.csrfToken);
                form.set(SUBMISSION_FIELD, 'forged');
                expect(await request()).toEqual({ kind: 'UNAVAILABLE' });
                form.delete(SUBMISSION_FIELD);
              });
              expect(denied.urls).toEqual([]);
              const attempts: string[] = [];
              const run = (bindingForProof?: string) =>
                withFetch(async (url, init) => {
                  if (String(url) === endpoint + '/insurance-policies')
                    return answering([renewal]).impl(url, init);
                  attempts.push(JSON.parse(String(init?.body)).review.attemptReference);
                  const headers = new Headers(init?.headers);
                  return answering({
                    ...recovered,
                    receiptProof: proof(headers, manager.subject, bindingForProof, recovered),
                  }).impl(url, init);
                }, request);
              expect(await run()).toEqual({ kind: 'UNAVAILABLE' });
              expect(await run('0'.repeat(64))).toEqual({ kind: 'UNAVAILABLE' });
              expect(attempts[0]).toMatch(/^[a-f0-9]{64}$/);
              expect(await run(attempts[0])).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: selection.sample,
                window: selection.window,
                offer: selected,
              });
              expect(attempts).toEqual(Array(3).fill(attempts[0]));
            });

            it.each(['policy', 'receipt'])(
              'stops saved recovery when the reference expires during the %s read',
              async (stage) => {
                const { recoveryReference } = await renewalConfirmation();
                const calls: string[] = [];
                const policies = endpoint + '/insurance-policies';
                const receipts = endpoint + '/insurance-simulations';
                const result = await withFetch(
                  async (url, init) => {
                    calls.push(String(url));
                    const policy = String(url) === policies;
                    if (stage === (policy ? 'policy' : 'receipt'))
                      jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
                    if (policy) return answering([renewal]).impl(url, init);
                    const { attemptReference } = JSON.parse(String(init?.body)).review;
                    return answering({
                      ...recovered,
                      receiptProof: proof(
                        new Headers(init?.headers),
                        manager.subject,
                        attemptReference,
                        recovered,
                      ),
                    }).impl(url, init);
                  },
                  () =>
                    recoverReviewedInsuranceRenewal(
                      manager,
                      ASSET,
                      renewal.id,
                      recoveryReference,
                      'SAVED',
                    ),
                );
                expect(result).toEqual({ kind: 'EXPIRED' });
                expect(calls).toEqual(stage === 'policy' ? [policies] : [policies, receipts]);
              },
            );

            it('rejects altered, foreign, expired and non-renewal references before any read', async () => {
              const form = await renewalConfirmation();
              const reference = form.recoveryReference;
              const sale = await confirmationForm();
              const denied = answering([]);
              await withFetch(denied.impl, async () => {
                for (const invalid of [
                  null,
                  '',
                  reference + 'A',
                  reference.slice(1),
                  form.get(SUBMISSION_FIELD),
                  sale.recoveryReference,
                ]) {
                  expect(await lookup(invalid)).toEqual({ kind: 'UNVERIFIED' });
                }
                expect(await lookup(reference, SESSION)).toEqual({ kind: 'DENIED' });
                expect(await lookup(reference, { ...manager, csrfToken: 'rotated' })).toEqual({
                  kind: 'UNVERIFIED',
                });
                expect(await lookup(reference, { ...manager, subject: 'USR_2' })).toEqual({
                  kind: 'UNVERIFIED',
                });
                expect(
                  await recoverReviewedInsuranceRenewal(manager, ASSET, otherPolicy, reference),
                ).toEqual({ kind: 'UNVERIFIED' });
                jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
                expect(await lookup(reference)).toEqual({ kind: 'EXPIRED' });
              });
              expect(denied.urls).toEqual([]);
            });

            it('rechecks the original policy, including its identity and money, before lookup', async () => {
              const { recoveryReference } = await renewalConfirmation();
              for (const [policies, kind] of [
                [[{ ...renewal, premiumMinor: '1' }], 'TERMS_CHANGED'],
                [[{ ...renewal, policyNumber: 'different' }], 'TERMS_CHANGED'],
                [[renewal, renewal], 'UNAVAILABLE'],
                [[{ ...renewal, id: otherPolicy }], 'UNAVAILABLE'],
              ] as const) {
                const gateway = answering(policies);
                expect(await withFetch(gateway.impl, () => lookup(recoveryReference))).toEqual({
                  kind,
                });
                expect(gateway.urls).toEqual([endpoint + '/insurance-policies']);
              }
            });

            it('rejects even a valid proof for different terms, a generic proof or a denied read', async () => {
              const { recoveryReference } = await renewalConfirmation();
              const run = (reply: (headers: Headers) => ReturnType<typeof answering>) =>
                withFetch(
                  async (url, init) => {
                    if (String(url) === endpoint + '/insurance-policies')
                      return answering([renewal]).impl(url, init);
                    return reply(new Headers(init?.headers)).impl(url, init);
                  },
                  () => lookup(recoveryReference),
                );
              for (const altered of [
                { ...recovered, ownershipBinding: 'B'.repeat(43) },
                { ...recovered, selection: { ...selection, sample: 'sampleA' } },
                {
                  ...recovered,
                  selection: {
                    ...selection,
                    offer: { ...selected, premiumMinor: fresh.premiumMinor },
                  },
                },
                {
                  ...recovered,
                  selection: {
                    ...selection,
                    window: {
                      ...selection.window,
                      validFrom: '2027-01-13T00:00:00Z',
                      validTo: '2028-01-13T00:00:00Z',
                    },
                  },
                },
              ]) {
                expect(
                  await run((headers) =>
                    answering({
                      ...altered,
                      receiptProof: proof(headers, manager.subject, undefined, altered),
                    }),
                  ),
                ).toEqual({ kind: 'UNVERIFIED' });
              }
              expect(
                await run((headers) => answering({ ...recovered, receiptProof: proof(headers) })),
              ).toEqual({ kind: 'UNAVAILABLE' });
              expect(await run(() => answering({ status: 'UNVERIFIED' }))).toEqual({
                kind: 'UNVERIFIED',
              });
              expect(
                await run(() => answering({ code: 'NOT_FOUND', message: 'Asset not found' }, 404)),
              ).toEqual({ kind: 'DENIED' });
              expect(await run(() => answering({}, 503))).toEqual({ kind: 'UNAVAILABLE' });
            });
          });

          it('requires a current session and a single CSRF field with no submission data', async () => {
            const gateway = answering([]);
            const form = new FormData();
            const submitRead = () => submitRenewalRecovery(ASSET, renewal.id, form);
            await withFetch(gateway.impl, async () => {
              jest.mocked(currentSession).mockResolvedValueOnce(null);
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, 'wrong');
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.append(CSRF_FIELD, manager.csrfToken);
              expect(await submitRead()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.set(BASELINE_FIELD, 'not-a-confirmation');
              expect(await submitRead()).toEqual({ kind: 'UNAVAILABLE' });
            });
            expect(gateway.urls).toEqual([]);
          });

          it('authenticates each status read, even after expiry, without quoting or issuing', async () => {
            const calls: string[] = [];
            const keys = new Set<string>();
            const expired = {
              ...renewal,
              status: 'EXPIRED',
              renewalEligible: false,
              renewalUnavailableReason: 'EXPIRED',
              daysUntilExpiry: 0,
            };
            const expected = {
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: 'sampleB',
              window: renewing.window,
              offer: selected,
            };
            await withFetch(
              async (url, init) => {
                const headers = new Headers(init?.headers);
                expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
                expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
                expect(init?.cache).toBe('no-store');
                calls.push(String(url));
                if (String(url) === endpoint + '/insurance-policies') {
                  expect(init?.method).toBe('GET');
                  return answering([keys.size ? expired : renewal]).impl(url, init);
                }
                expect(init?.method).toBe('POST');
                expect(JSON.parse(String(init?.body))).toEqual({
                  operation: 'RENEWAL_RECOVERY',
                  renewalPolicyId: renewal.id,
                  receipt: 'BOUND_V1',
                });
                const key = headers.get('Idempotency-Key');
                if (!key) throw new Error('Missing receipt request id');
                keys.add(key);
                return answering({ ...recovered, receiptProof: proof(headers) }).impl(url, init);
              },
              async () => {
                const form = new FormData();
                form.set(CSRF_FIELD, manager.csrfToken);
                expect(await submitRenewalRecovery(ASSET, renewal.id, form)).toEqual(expected);
                jest.setSystemTime(new Date(renewal.validTo));
                expect(await read()).toEqual(expected);
              },
            );
            expect(keys.size).toBe(2);
            const pair = [endpoint + '/insurance-policies', endpoint + '/insurance-simulations'];
            expect(calls).toEqual([...pair, ...pair]);
          });

          it('withholds terms for a different actor, stale proof, modified amount or unexpected data', async () => {
            const saleAdapterProof = 'B'.repeat(43);
            for (const change of [
              (h: Headers) => ({ receiptProof: proof(h, 'USR_2') }),
              () => ({ receiptProof: proof(new Headers()) }),
              () => ({ saleAdapterProof }),
              (h: Headers) => ({
                saleAdapterProof,
                receiptProof: proof(h, manager.subject, saleAdapterProof),
              }),
              () => ({ selection: { ...selection, offer: { ...selected, ...fresh } } }),
              () => ({ policyNumber: renewal.policyNumber }),
            ]) {
              const result = await withFetch(async (url, init) => {
                if (String(url) === endpoint + '/insurance-policies')
                  return answering([renewal]).impl(url, init);
                const headers = new Headers(init?.headers);
                return answering({
                  ...recovered,
                  receiptProof: proof(headers),
                  ...change(headers),
                }).impl(url, init);
              }, read);
              expect(result).toEqual({ kind: 'UNAVAILABLE' });
            }
          });

          it('keeps an unconfirmed response distinct from a recovered receipt', async () => {
            const result = await withFetch(
              async (url, init) =>
                answering(
                  String(url) === endpoint + '/insurance-policies'
                    ? [renewal]
                    : { status: 'UNVERIFIED' },
                ).impl(url, init),
              read,
            );
            expect(result).toEqual({ kind: 'UNVERIFIED' });
          });

          it('refuses unauthorized or invalid input and requires one current matching prior policy', async () => {
            const denied = answering([]);
            await withFetch(denied.impl, async () => {
              expect(await recoverInsuranceRenewal(SESSION, ASSET, renewal.id)).toBeUndefined();
              expect(await recoverInsuranceRenewal(manager, ASSET, 'bad-id')).toBeUndefined();
            });
            expect(denied.urls).toEqual([]);
            for (const policies of [
              [renewal, renewal],
              [{ ...renewal, id: otherPolicy }],
              [{ ...renewal, renewalEligible: false }],
            ]) {
              const gateway = answering(policies);
              expect(await withFetch(gateway.impl, read)).toEqual({ kind: 'UNAVAILABLE' });
              expect(gateway.urls).toEqual([endpoint + '/insurance-policies']);
            }
          });
        });

        async function renewalConfirmation(): Promise<FormData & { recoveryReference: string }> {
          const page = await withFetch(answering(boundRenewal).impl, () =>
            fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          expect(JSON.stringify(page)).not.toContain(binding);
          const baseline = page?.review?.tokens.sampleB;
          if (!baseline) throw new Error('Missing renewal review');
          const form = new FormData();
          form.set(CSRF_FIELD, manager.csrfToken);
          form.set(BASELINE_FIELD, baseline);
          const result = await withFetch(
            async (url, init) =>
              answering(
                String(url).endsWith('/insurance-policies') ? [renewal] : boundRenewal,
              ).impl(url, init),
            () => submit(form, ASSET, renewal.id),
          );
          if (result.kind !== 'REVIEWED' || !result.confirmation || !result.recoveryReference)
            throw new Error('Missing confirmation');
          for (const token of [baseline, result.confirmation]) {
            const payload = Buffer.from(token.split('.')[0]!, 'base64url').toString();
            expect(payload).not.toMatch(/ownershipBinding|ownershipGeneration/);
            expect(payload).not.toContain(binding);
          }
          form.delete(BASELINE_FIELD);
          form.set(SUBMISSION_FIELD, result.confirmation);
          return Object.assign(form, { recoveryReference: result.recoveryReference });
        }

        // Older signed confirmations carried a terms digest without an encrypted snapshot.
        async function digestOnlyRenewalConfirmation(): Promise<FormData> {
          const form = await renewalConfirmation();
          const [body] = String(form.get(SUBMISSION_FIELD)).split('.');
          const { renewalReference, source, exp, ...command }: Record<string, unknown> = JSON.parse(
            Buffer.from(body!, 'base64url').toString(),
          );
          expect(renewalReference).toBe(form.recoveryReference);
          expect(source).toMatch(/^[\w-]{43}$/);
          if (typeof exp !== 'number') throw new Error('Missing confirmation expiry');
          const ttl = exp - Math.floor(Date.now() / 1000);
          form.set(
            SUBMISSION_FIELD,
            signPayload(manager, 'insurance-fixture-simulation', command, ttl),
          );
          return form;
        }

        it.each([
          [null, NEW_SALE_STATUS_FIELD],
          [renewal.id, RENEWAL_STATUS_FIELD],
        ] as const)(
          'limits recovery during quote outages to scoped status checks (policy %s)',
          async (policy, field) => {
            const target = policy ? renewal : undefined;
            const initial = policy ? boundRenewal : paired;
            const page = await withFetch(answering(initial).impl, () =>
              fetchInsuranceQuotes(manager, ASSET, target),
            );
            const recoveryKey = page?.review?.recoveryKey;
            expect(recoveryKey).toEqual(expect.any(String));
            const form = await (policy ? renewalConfirmation() : confirmationForm());
            form.delete(SUBMISSION_FIELD);
            form.set(field, form.recoveryReference);
            const unavailable = { status: 'UNAVAILABLE' };
            const withdrawn = {
              ...initial,
              offers: { sampleA: unavailable, sampleB: unavailable },
            };
            for (const [gateway, kind] of [
              [answering({}, 503), 'UNAVAILABLE'],
              [answering({}), 'MALFORMED'],
              [answering(withdrawn), 'OK'],
            ] as const) {
              const methods: (string | undefined)[] = [];
              await withFetch(
                async (url, init) => {
                  methods.push(init?.method);
                  if (init?.method === 'POST') {
                    expect(String(url)).toBe(endpoint + '/insurance-simulations');
                    expect(JSON.parse(String(init.body))).toMatchObject({
                      operation: policy ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS',
                      receipt: 'BOUND_V1',
                      ...(policy && { renewalPolicyId: renewal.id, ownershipBinding: binding }),
                      selection: { sample: 'sampleB', window: initial.window, offer: selected },
                    });
                    return answering({ status: 'UNVERIFIED' }).impl(url, init);
                  }
                  return String(url).endsWith('/insurance-policies')
                    ? answering([renewal]).impl(url, init)
                    : gateway.impl(url, init);
                },
                async () => {
                  const reload = await fetchInsuranceQuotes(manager, ASSET, target);
                  expect(reload?.kind).toBe(kind);
                  expect(reload?.review).toEqual({
                    recoveryKey,
                    assetId: ASSET,
                    renewalPolicyId: policy,
                    csrfToken: manager.csrfToken,
                    tokens: {},
                  });
                  expect(await submit(form, ASSET, policy)).toEqual({
                    kind: 'UNVERIFIED',
                    confirmation: form.recoveryReference,
                  });
                },
              );
              expect(methods).toEqual(policy ? ['GET', 'GET', 'POST'] : ['GET', 'POST']);
            }
            for (const status of [401, 403, 404]) {
              const denied = await withFetch(answering({}, status).impl, () =>
                fetchInsuranceQuotes(manager, ASSET, target),
              );
              expect(denied?.review).toBeUndefined();
            }
            await withFetch(answering({}, 503).impl, async () => {
              expect((await fetchInsuranceQuotes(SESSION, ASSET, target))?.review).toBeUndefined();
              const other = {
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              };
              const switched = await fetchInsuranceQuotes(other, ASSET, target);
              expect(switched?.review?.recoveryKey).toEqual(expect.any(String));
              expect(switched?.review?.recoveryKey).not.toBe(recoveryKey);
              const nextSession = await fetchInsuranceQuotes(
                { ...manager, csrfToken: 'different-session' },
                ASSET,
                target,
              );
              expect(nextSession?.review?.recoveryKey).toEqual(expect.any(String));
              expect(nextSession?.review?.recoveryKey).not.toBe(recoveryKey);
            });
          },
        );

        it.each([
          [null, NEW_SALE_STATUS_FIELD],
          [renewal.id, RENEWAL_STATUS_FIELD],
        ] as const)(
          'rejects expired, altered or out-of-scope recovery before I/O (policy %s)',
          async (policy, field) => {
            const form = await (policy ? renewalConfirmation() : confirmationForm());
            const reference = form.recoveryReference;
            expect(reference).not.toContain(String(form.get(SUBMISSION_FIELD)));
            const gateway = answering(both);
            const denied = { kind: 'UNAVAILABLE' };
            await withFetch(gateway.impl, async () => {
              form.set(SUBMISSION_FIELD, reference);
              expect(await submit(form, ASSET, policy)).toEqual(denied);
              form.delete(SUBMISSION_FIELD);
              form.set(field, reference + 'xx');
              expect(await submit(form, ASSET, policy)).toEqual(denied);
              form.set(field, reference);
              expect(await submit(form, 'AST_01J00000000000000000000001', policy)).toEqual(denied);
              expect(await submit(form, ASSET, otherPolicy)).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
              expect(await submit(form, ASSET, policy)).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await submit(form, ASSET, policy)).toEqual(denied);
              const nextLogin = { ...manager, csrfToken: 'x'.repeat(manager.csrfToken.length) };
              form.set(CSRF_FIELD, nextLogin.csrfToken);
              expect(await submit(form, ASSET, policy)).toEqual({
                kind: 'REFUSED',
                reason: 'CSRF',
              });
              jest.mocked(currentSession).mockResolvedValueOnce(nextLogin);
              expect(await submit(form, ASSET, policy)).toEqual(denied);
              form.set(CSRF_FIELD, manager.csrfToken);
              jest.setSystemTime(new Date('2030-01-01T00:00:00Z'));
              expect(await submit(form, ASSET, policy)).toEqual(denied);
            });
            expect(gateway.urls).toEqual([]);
          },
        );

        it.each([
          ['new sale repricing', null, paired, repricedSale, NEW_SALE_STATUS_FIELD],
          [
            'renewal repricing',
            renewal.id,
            boundRenewal,
            { ...repricedRenewal, ownershipBinding: binding },
            RENEWAL_STATUS_FIELD,
          ],
          [
            'ownership change',
            renewal.id,
            boundRenewal,
            { ...renewing, ownershipBinding: 'B'.repeat(43) },
            RENEWAL_STATUS_FIELD,
          ],
          ['missing binding', renewal.id, boundRenewal, renewing, RENEWAL_STATUS_FIELD],
        ] as const)(
          'keeps a digest-only confirmation unresolved after %s without another POST',
          async (_reason, policy, initial, changed, statusField) => {
            const form = await (policy ? digestOnlyRenewalConfirmation() : confirmationForm());
            const confirmation = String(form.get(SUBMISSION_FIELD));
            const methods: (string | undefined)[] = [];
            let interrupted = false;
            await withFetch(
              async (url, init) => {
                methods.push(init?.method);
                if (init?.method === 'POST') {
                  interrupted = true;
                  return answering({}, 504).impl(url, init);
                }
                if (String(url).endsWith('/insurance-policies'))
                  return answering([renewal]).impl(url, init);
                return answering(interrupted ? changed : initial).impl(url, init);
              },
              async () => {
                expect(await submit(form, ASSET, policy)).toEqual({ kind: 'RETRY', confirmation });
                form.delete(SUBMISSION_FIELD);
                form.set(statusField, confirmation);
                expect(await submit(form, ASSET, policy)).toEqual({
                  kind: 'STATUS_TERMS_CHANGED',
                  confirmation,
                });
              },
            );
            const reads = policy ? ['GET', 'GET'] : ['GET'];
            expect(methods).toEqual([...reads, 'POST', ...reads]);
          },
        );

        it('reopens an expired renewal link only for its receipt scope without fetching offers', async () => {
          jest.setSystemTime(new Date(renewal.validTo));
          const gateway = answering([
            {
              ...renewal,
              status: 'EXPIRED',
              renewalEligible: false,
              renewalUnavailableReason: 'EXPIRED',
            },
          ]);
          await withFetch(gateway.impl, async () => {
            const policies = await fetchInsurancePolicies(manager, ASSET);
            if (policies?.kind !== 'OK' || !policies.data[0]?.renewalRecoveryKey)
              throw new Error('Missing receipt scope');
            const policy = policies.data[0];
            for (let refresh = 0; refresh < 2; refresh++) {
              expect(await fetchInsuranceQuotes(manager, ASSET, policy)).toEqual({
                kind: 'RECEIPT_ONLY',
                review: {
                  assetId: ASSET,
                  csrfToken: manager.csrfToken,
                  recoveryKey: policy.renewalRecoveryKey,
                  renewalPolicyId: renewal.id,
                  tokens: {},
                },
              });
            }
            const otherOrganization = {
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            };
            for (const session of [SESSION, otherOrganization]) {
              expect(await fetchInsuranceQuotes(session, ASSET, policy)).toEqual({
                kind: 'NOT_FOUND',
              });
            }
            for (const changed of [
              { ...policy, renewalUnavailableReason: undefined },
              { ...policy, renewalRecoveryKey: 'foreign-scope' },
              { ...policy, insurerName: ' ' },
              { ...policy, policyNumber: '\t' },
            ]) {
              expect(await fetchInsuranceQuotes(manager, ASSET, changed)).toEqual({
                kind: 'NOT_FOUND',
              });
            }
          });
          expect(gateway.urls).toEqual([endpoint + '/insurance-policies']);
        });

        it('reopens only the saved renewal after expiry with the original scope and key', async () => {
          const expiry = Date.parse(renewal.validTo);
          jest.setSystemTime(expiry - 1);
          const form = await renewalConfirmation();
          const expired = {
            ...renewal,
            status: 'EXPIRED',
            renewalEligible: false,
            renewalUnavailableReason: 'EXPIRED',
          };
          const posts: { key: string | null; operation: string }[] = [];
          let closed = false;
          await withFetch(
            async (url, init) => {
              if (String(url) === endpoint + '/insurance-policies') {
                return answering([closed ? expired : renewal]).impl(url, init);
              }
              if (init?.method === 'GET') {
                expect(closed).toBe(false);
                return answering(boundRenewal).impl(url, init);
              }
              expect(String(url)).toBe(endpoint + '/insurance-simulations');
              const headers = new Headers(init?.headers);
              posts.push({
                key: headers.get('Idempotency-Key'),
                operation: JSON.parse(String(init?.body)).operation,
              });
              return answering(
                boundReceipt(headers, 'sampleB', {
                  validFrom: renewing.window.validFrom,
                  validTo: renewing.window.validTo,
                  renewalPolicyId: renewal.id,
                  ownershipBinding: binding,
                }),
              ).impl(url, init);
            },
            async () => {
              const policies = () => fetchInsurancePolicies(manager, ASSET);
              const before = await policies();
              if (before?.kind !== 'OK') throw new Error('Missing policy');
              const key = before.data[0]?.renewalRecoveryKey;
              expect(key).toBeTruthy();
              const saved = await submit(form, ASSET, renewal.id);
              expect(saved).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: 'sampleB',
                window: renewing.window,
                offer: selected,
              });
              closed = true;
              jest.setSystemTime(expiry);
              expect(await policies()).toMatchObject({ data: [{ renewalRecoveryKey: key }] });
              expect(await submit(form, ASSET, renewal.id)).toMatchObject({ kind: 'UNAVAILABLE' });
              form.delete(SUBMISSION_FIELD);
              form.set(RENEWAL_STATUS_FIELD, form.recoveryReference);
              for (const session of [
                SESSION,
                {
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                },
              ]) {
                jest.mocked(currentSession).mockResolvedValueOnce(session);
                expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
              }
              expect(await submit(form, ASSET, renewal.id)).toEqual({
                ...saved,
                policyLookup: expect.any(String),
              });
            },
          );
          const key = posts[0]?.key;
          expect(key).toBeTruthy();
          expect(posts).toEqual([
            { key, operation: 'RENEWAL_SIMULATION' },
            { key, operation: 'RENEWAL_STATUS' },
          ]);
        });

        it('keeps restored terms private when the current policy changes or ownership is uncertain', async () => {
          const form = await renewalConfirmation();
          form.delete(SUBMISSION_FIELD);
          form.set(RENEWAL_STATUS_FIELD, form.recoveryReference);
          expect(form.recoveryReference.length).toBeLessThanOrEqual(2048);
          expect(form.recoveryReference).not.toContain(binding);
          expect(form.recoveryReference).not.toContain(selected.premiumMinor);
          for (const [policy, result] of [
            [
              { ...renewal, policyNumber: 'OTHER-01' },
              { kind: 'STATUS_TERMS_CHANGED', confirmation: form.recoveryReference },
            ],
            [
              { ...renewal, insurerName: 'دیگر' },
              { kind: 'STATUS_TERMS_CHANGED', confirmation: form.recoveryReference },
            ],
            [
              { ...renewal, premiumMinor: '1' },
              { kind: 'STATUS_TERMS_CHANGED', confirmation: form.recoveryReference },
            ],
            [
              { ...renewal, renewalEligible: false },
              {
                kind: 'UNAVAILABLE',
                comparisonHref: expect.stringContaining(
                  `/assets/${ASSET}?renewalPolicyId=${renewal.id}&`,
                ),
              },
            ],
          ] as const) {
            const gateway = answering([policy]);
            expect(await withFetch(gateway.impl, () => submit(form, ASSET, renewal.id))).toEqual(
              result,
            );
            expect(gateway.urls).toEqual([endpoint + '/insurance-policies']);
          }
        });

        it('re-reads the changed renewal premium for comparison and stops quoting at expiry', async () => {
          const expiry = Date.parse(renewal.validTo);
          jest.setSystemTime(expiry - 1);
          const { key, form } = await comparisonRequest(true);
          const status = await renewalConfirmation();
          status.delete(SUBMISSION_FIELD);
          status.set(RENEWAL_STATUS_FIELD, status.recoveryReference);
          const policy = { ...renewal, premiumMinor: '450001' };
          const expired = {
            ...policy,
            status: 'EXPIRED',
            renewalEligible: false,
            renewalUnavailableReason: 'EXPIRED',
          };
          const policies = endpoint + '/insurance-policies';
          const quotes =
            endpoint + '/insurance-quotes?renewalPolicyId=' + renewal.id + '&bindOwnership=true';
          const reads: string[] = [];
          const compare = () => refreshInsuranceComparison(ASSET, renewal.id, key, form);
          await withFetch(
            async (url, init) => {
              reads.push(String(url));
              expect(init?.method).toBe('GET');
              expect(init?.body).toBeUndefined();
              return answering(
                String(url) === policies ? [Date.now() < expiry ? policy : expired] : boundRenewal,
              ).impl(url, init);
            },
            async () => {
              expect(await submit(status, ASSET, renewal.id)).toEqual({
                kind: 'STATUS_TERMS_CHANGED',
                confirmation: status.recoveryReference,
              });
              expect(reads).toEqual([policies]);
              const fresh = await compare();
              expect(fresh).toMatchObject({
                kind: 'COMPARISON',
                current: { premiumMinor: policy.premiumMinor },
                tokens: { sampleB: expect.any(String) },
              });
              expect(reads).toEqual([policies, policies, quotes]);
              jest.setSystemTime(expiry);
              expect(await compare()).toEqual({ kind: 'UNAVAILABLE' });
              expect(reads).toEqual([policies, policies, quotes, policies]);
            },
          );
        });

        async function checkLostRenewal(
          afterExpiry: boolean,
          useSignedConfirmation = false,
        ): Promise<void> {
          const expiry = Date.parse(renewal.validTo);
          if (afterExpiry) jest.setSystemTime(expiry - 1);
          const form = await renewalConfirmation();
          const confirmation = String(form.get(SUBMISSION_FIELD));
          const statusToken = useSignedConfirmation ? confirmation : form.recoveryReference;
          form.set('premiumMinor', '1');
          form.set('ownershipGeneration', '9');
          form.set('ownershipBinding', 'C'.repeat(43));
          const posts: { key: string | null; body: unknown }[] = [];
          let quoteReads = 0;
          let policyReads = 0;
          let transferred = false;
          await withFetch(
            async (url, init) => {
              const headers = new Headers(init?.headers);
              expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
              expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
              if (init?.method === 'GET') {
                if (String(url) === endpoint + '/insurance-policies') {
                  policyReads++;
                  if (afterExpiry && posts.length) {
                    return answering([
                      {
                        ...renewal,
                        status: 'EXPIRED',
                        renewalEligible: false,
                        ...(!transferred && { renewalUnavailableReason: 'EXPIRED' }),
                      },
                    ]).impl(url, init);
                  }
                  return answering([renewal]).impl(url, init);
                }
                expect(String(url)).toBe(
                  endpoint +
                    '/insurance-quotes?renewalPolicyId=' +
                    renewal.id +
                    '&bindOwnership=true',
                );
                quoteReads++;
                return answering(
                  posts.length ? { ...repricedRenewal, ownershipBinding: binding } : boundRenewal,
                ).impl(url, init);
              }
              expect(String(url)).toBe(endpoint + '/insurance-simulations');
              expect(init?.method).toBe('POST');
              posts.push({
                key: headers.get('Idempotency-Key'),
                body: JSON.parse(String(init?.body)),
              });
              if (posts.length === 1) return answering({}, 504).impl(url, init);
              if (posts.length === 2) return answering({ status: 'UNVERIFIED' }).impl(url, init);
              return answering(
                boundReceipt(headers, 'sampleB', {
                  validFrom: renewing.window.validFrom,
                  validTo: renewing.window.validTo,
                  ...(posts.length === 5 && fresh),
                  renewalPolicyId: posts.length === 4 ? otherPolicy : renewal.id,
                  ownershipBinding: posts.length === 3 ? 'B'.repeat(43) : binding,
                }),
              ).impl(url, init);
            },
            async () => {
              expect(await submit(form, ASSET, renewal.id)).toEqual({
                kind: 'RETRY',
                confirmation,
              });
              const retry = { kind: 'RETRY', confirmation: statusToken };
              if (afterExpiry) jest.setSystemTime(expiry);
              form.set(RENEWAL_STATUS_FIELD, statusToken);
              expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
              form.delete(SUBMISSION_FIELD);
              // Status accepts only the CSRF token and reference, even after a lost reply.
              expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
              expect(policyReads).toBe(1);
              form.delete('premiumMinor');
              form.delete('ownershipGeneration');
              form.delete('ownershipBinding');
              if (afterExpiry) {
                transferred = true;
                expect(await submit(form, ASSET, renewal.id)).toMatchObject({
                  kind: 'UNAVAILABLE',
                });
                expect(posts).toHaveLength(1);
                transferred = false;
              }
              expect(await submit(form, ASSET, renewal.id)).toEqual({
                kind: 'UNVERIFIED',
                confirmation: statusToken,
              });
              expect(await submit(form, ASSET, renewal.id)).toEqual(retry);
              expect(await submit(form, ASSET, renewal.id)).toEqual(retry);
              expect(await submit(form, ASSET, renewal.id)).toEqual(retry);
              expect(await submit(form, ASSET, renewal.id)).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: 'sampleB',
                window: renewing.window,
                offer: selected,
              });
            },
          );
          const key = posts[0]?.key;
          expect(key).toMatch(/^[a-f0-9-]{36}$/);
          const body = {
            operation: 'RENEWAL_SIMULATION',
            receipt: 'BOUND_V1',
            renewalPolicyId: renewal.id,
            ownershipBinding: binding,
            selection: {
              kind: 'REVIEWED',
              sample: 'sampleB',
              window: renewing.window,
              offer: selected,
            },
          };
          const check = { key, body: { ...body, operation: 'RENEWAL_STATUS' } };
          expect(posts).toEqual([{ key, body }, check, check, check, check, check]);
          expect(quoteReads).toBe(1);
          expect(policyReads).toBe(posts.length + (afterExpiry ? 1 : 0));
        }

        it('checks a lost renewal reply with the original key and amounts after repricing', () =>
          checkLostRenewal(false));

        it('recovers the signed renewal after repricing only for matching ownership, policy and amounts', () =>
          checkLostRenewal(false, true));

        it('withholds signed renewal status when the active policy or its ownership check denies access', async () => {
          const form = await renewalConfirmation();
          const confirmation = String(form.get(SUBMISSION_FIELD));
          form.set(RENEWAL_STATUS_FIELD, confirmation);
          form.delete(SUBMISSION_FIELD);
          const status = () => submit(form, ASSET, renewal.id);
          const transferred = answering([{ ...renewal, renewalEligible: false }]);
          expect(await withFetch(transferred.impl, status)).toMatchObject({ kind: 'UNAVAILABLE' });
          expect(transferred.urls).toEqual([endpoint + '/insurance-policies']);

          for (const [body, expected] of [
            [{}, { kind: 'RETRY', confirmation }],
            [{ code: 'NOT_FOUND', message: 'Asset not found' }, { kind: 'UNAVAILABLE' }],
          ] as const) {
            const policies = answering([renewal]);
            const refused = answering(body, 404);
            const result = await withFetch(async (url, init) => {
              if (String(url) === endpoint + '/insurance-policies') return policies.impl(url, init);
              expect(init?.method).toBe('POST');
              expect(JSON.parse(String(init?.body))).toMatchObject({
                operation: 'RENEWAL_STATUS',
                renewalPolicyId: renewal.id,
                ownershipBinding: binding,
              });
              return refused.impl(url, init);
            }, status);
            expect(result).toEqual(expected);
            expect(policies.urls).toEqual([endpoint + '/insurance-policies']);
            expect(refused.urls).toEqual([endpoint + '/insurance-simulations']);
          }
        });

        it('rejects transferred or mismatched ownership before recovering a lost renewal after expiry by status only', () =>
          checkLostRenewal(true));

        it('recovers a lost renewal from the signed confirmation after expiry without requoting', () =>
          checkLostRenewal(true, true));

        it('never dispatches the signed renewal after expiry or restores a different policy premium', async () => {
          const form = await renewalConfirmation();
          const confirmation = String(form.get(SUBMISSION_FIELD));
          const policy = {
            ...renewal,
            status: 'EXPIRED',
            renewalEligible: false,
            renewalUnavailableReason: 'EXPIRED',
          };
          const expired = answering([policy]);
          expect(
            await withFetch(expired.impl, () => submit(form, ASSET, renewal.id)),
          ).toMatchObject({
            kind: 'UNAVAILABLE',
          });
          expect(expired.urls).toEqual([endpoint + '/insurance-policies']);

          form.delete(SUBMISSION_FIELD);
          form.set(RENEWAL_STATUS_FIELD, confirmation);
          const changed = answering([{ ...policy, premiumMinor: '1' }]);
          expect(await withFetch(changed.impl, () => submit(form, ASSET, renewal.id))).toEqual({
            kind: 'STATUS_TERMS_CHANGED',
            confirmation,
          });
          expect(changed.urls).toEqual([endpoint + '/insurance-policies']);
        });

        describe('renewal price changed at the owner', () => {
          const repricing = {
            path: 'selection.offer',
            code: 'RENEWAL_REPRICED_BEFORE_CLAIM',
            message: 'Renewal offer repriced before claim',
          };
          const refusal = {
            code: 'BUSINESS_RULE_VIOLATION',
            message: 'Insurance offer changed or unavailable',
          };
          const changed = { ...refusal, details: [repricing] };
          const updated = { ...repricedRenewal, ownershipBinding: binding };

          it.each([
            ['ambiguous refusal', refusal, 422],
            [
              'unrecognised reason',
              { ...refusal, details: [{ ...repricing, code: 'UNKNOWN' }] },
              422,
            ],
            [
              'unrelated field',
              { ...refusal, details: [{ ...repricing, path: 'selection' }] },
              422,
            ],
            [
              'conflicting evidence',
              { ...refusal, details: [repricing, { ...repricing, path: 'policy' }] },
              422,
            ],
            ['wrong error code', { ...changed, code: 'NOT_FOUND' }, 422],
            ['lost acknowledgement', changed, 503],
          ] as const)(
            'keeps the original status key after %s, even if a lookup reports repricing',
            async (_label, problem, status) => {
              const form = await renewalConfirmation();
              const confirmation = String(form.get(SUBMISSION_FIELD));
              const keys: (string | null)[] = [];
              const bodies: Record<string, unknown>[] = [];
              const reads: string[] = [];
              await withFetch(
                async (url, init) => {
                  if (init?.method !== 'POST') {
                    reads.push(String(url));
                    return answering(
                      String(url).endsWith('/insurance-policies') ? [renewal] : boundRenewal,
                    ).impl(url, init);
                  }
                  keys.push(new Headers(init.headers).get('Idempotency-Key'));
                  bodies.push(JSON.parse(String(init.body)));
                  return (
                    keys.length === 1 ? answering(problem, status) : answering(changed, 422)
                  ).impl(url, init);
                },
                async () => {
                  expect(await submit(form, ASSET, renewal.id)).toEqual({
                    kind: 'RETRY',
                    confirmation,
                  });
                  form.delete(SUBMISSION_FIELD);
                  form.set(RENEWAL_STATUS_FIELD, form.recoveryReference);
                  expect(await submit(form, ASSET, renewal.id)).toEqual({
                    kind: 'RETRY',
                    confirmation: form.recoveryReference,
                  });
                },
              );
              expect(reads.filter((url) => !url.endsWith('/insurance-policies'))).toHaveLength(1);
              expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
              expect(keys).toEqual([keys[0], keys[0]]);
              expect(bodies[0]).toMatchObject({
                operation: 'RENEWAL_SIMULATION',
                ownershipBinding: binding,
                renewalPolicyId: renewal.id,
                receipt: 'BOUND_V1',
              });
              expect(bodies[1]).toEqual({ ...bodies[0], operation: 'RENEWAL_STATUS' });
            },
          );

          it.each([
            ['same price', [renewal], boundRenewal],
            ['missing binding', [renewal], repricedRenewal],
            ['reassigned ownership', [renewal], { ...updated, ownershipBinding: 'B'.repeat(43) }],
            ['changed source premium', [{ ...renewal, premiumMinor: '1' }], updated],
            ['another policy', [{ ...renewal, id: otherPolicy }], updated],
            [
              'expired policy',
              [
                {
                  ...renewal,
                  status: 'EXPIRED',
                  renewalEligible: false,
                  renewalUnavailableReason: 'EXPIRED',
                },
              ],
              updated,
            ],
            ['denied comparison', [renewal], null],
          ] as const)(
            'withholds a replacement after repricing with %s',
            async (_label, policies, quotes) => {
              const form = await renewalConfirmation();
              let posts = 0;
              const result = await withFetch(
                async (url, init) => {
                  if (init?.method === 'POST') {
                    posts++;
                    return answering(changed, 422).impl(url, init);
                  }
                  if (String(url).endsWith('/insurance-policies'))
                    return answering(posts ? policies : [renewal]).impl(url, init);
                  if (!posts) return answering(boundRenewal).impl(url, init);
                  return quotes === null
                    ? answering({ code: 'FORBIDDEN', message: 'Access denied' }, 403).impl(
                        url,
                        init,
                      )
                    : answering(quotes).impl(url, init);
                },
                () => submit(form, ASSET, renewal.id),
              );
              expect(posts).toBe(1);
              expect(result).toMatchObject({ kind: 'UNAVAILABLE' });
              expect(result).not.toHaveProperty('replacement');
              expect(JSON.stringify(result)).not.toContain(binding);
            },
          );
        });

        async function checkExpiredPending(useSignedConfirmation: boolean): Promise<void> {
          const expiry = Date.parse(renewal.validTo);
          jest.setSystemTime(expiry - 1);
          const form = await renewalConfirmation();
          const statusToken = useSignedConfirmation
            ? String(form.get(SUBMISSION_FIELD))
            : form.recoveryReference;
          form.delete(SUBMISSION_FIELD);
          form.set(RENEWAL_STATUS_FIELD, statusToken);
          jest.setSystemTime(expiry);
          const policies = answering([
            {
              ...renewal,
              status: 'EXPIRED',
              renewalEligible: false,
              renewalUnavailableReason: 'EXPIRED',
            },
          ]);
          const refused = answering(
            { code: 'BUSINESS_RULE_VIOLATION', message: 'Renewal unavailable' },
            422,
          );
          const keys: (string | null)[] = [];
          await withFetch(
            async (url, init) => {
              if (String(url) === endpoint + '/insurance-policies') return policies.impl(url, init);
              expect(String(url)).toBe(endpoint + '/insurance-simulations');
              expect(init?.method).toBe('POST');
              expect(JSON.parse(String(init?.body))).toMatchObject({
                operation: 'RENEWAL_STATUS',
                renewalPolicyId: renewal.id,
                ownershipBinding: binding,
                receipt: 'BOUND_V1',
              });
              keys.push(new Headers(init?.headers).get('Idempotency-Key'));
              return refused.impl(url, init);
            },
            async () => {
              for (let check = 0; check < 2; check++) {
                expect(await submit(form, ASSET, renewal.id)).toEqual({
                  kind: 'RETRY',
                  confirmation: statusToken,
                });
              }
            },
          );
          expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
          expect(keys).toEqual([keys[0], keys[0]]);
          expect(policies.urls).toHaveLength(2);
        }

        it('keeps an expired renewal pending when lookup is refused before completion', () =>
          checkExpiredPending(false));

        it('keeps the signed confirmation pending when an expired status check is refused', () =>
          checkExpiredPending(true));

        it.each(['policies', 'quotes'])(
          'keeps renewal status lookup-only across %s outages',
          async (stage) => {
            const form = await (stage === 'quotes'
              ? digestOnlyRenewalConfirmation()
              : renewalConfirmation());
            const confirmation = String(form.get(SUBMISSION_FIELD));
            const retry = { kind: 'RETRY', confirmation };
            const methods: (string | undefined)[] = [];
            await withFetch(
              async (url, init) => {
                methods.push(init?.method);
                if (stage === 'quotes' && String(url).endsWith('/insurance-policies'))
                  return answering([renewal]).impl(url, init);
                return answering({}, 503).impl(url, init);
              },
              async () => {
                expect(await submit(form, ASSET, renewal.id)).toEqual({
                  ...retry,
                  retryConfirmation: true,
                });
                form.delete(SUBMISSION_FIELD);
                form.set(RENEWAL_STATUS_FIELD, confirmation);
                expect(await submit(form, ASSET, renewal.id)).toEqual(retry);
              },
            );
            expect(methods).toEqual(Array(stage === 'quotes' ? 4 : 2).fill('GET'));
          },
        );

        it.each([null, renewal.id])(
          'returns signed fixture amounts and restarts review without dispatch on confirmation repricing (policy %s)',
          async (policy) => {
            const form = await (policy ? renewalConfirmation() : confirmationForm());
            form.set('premiumMinor', '1');
            form.set('deductibleMinor', '0');
            const current = policy
              ? { ...repricedRenewal, ownershipBinding: binding }
              : repricedSale;
            const methods: (string | undefined)[] = [];
            const read: typeof fetch = async (url, init) => {
              methods.push(init?.method);
              return answering(
                String(url).endsWith('/insurance-policies') ? [renewal] : current,
              ).impl(url, init);
            };
            const result = await withFetch(read, () => submit(form, ASSET, policy));
            expect(methods).toEqual(policy ? ['GET', 'GET'] : ['GET']);
            if (result.kind !== 'CHANGED') throw new Error('Expected fresh review');
            const { repricing, restartToken, restartSelection, restartDraft, ...recovery } = result;
            expect(restartDraft).toEqual(policy ? undefined : sealedDraft);
            expect(restartSelection).toEqual(
              policy ? undefined : expect.stringMatching(/^[\w-]{43}$/),
            );
            expect(repricing).toEqual({ sample: 'sampleB', original, fresh });
            expectRecovery(recovery, 'CHANGED', policy ?? undefined);
            if (!restartToken) throw new Error('Missing restart selection');
            const restart = new FormData();
            restart.set(CSRF_FIELD, manager.csrfToken);
            restart.set(BASELINE_FIELD, restartToken);
            const reviewed = await withFetch(read, () => submit(restart, ASSET, policy));
            expect(methods).toEqual(policy ? ['GET', 'GET', 'GET', 'GET'] : ['GET', 'GET']);
            expect(reviewed).toMatchObject({
              kind: 'REVIEWED',
              sample: 'sampleB',
              offer: current.offers.sampleB,
              confirmation: expect.any(String),
              recoveryReference: expect.any(String),
            });
            if (reviewed.kind !== 'REVIEWED') throw new Error('Expected fresh terms');
            expect(reviewed.confirmation).not.toEqual(form.get(SUBMISSION_FIELD));
            expect(reviewed.recoveryReference).not.toEqual(form.recoveryReference);
          },
        );

        it.each([
          [
            'transfer and return',
            { ...repricedRenewal, ownershipBinding: 'B'.repeat(43) },
            renewal,
          ],
          ['missing binding', repricedRenewal, renewal],
          ['changed policy number', boundRenewal, { ...renewal, policyNumber: 'OTHER-01' }],
          [
            'changed insurer',
            { ...repricedRenewal, ownershipBinding: binding },
            { ...renewal, insurerName: 'دیگر' },
          ],
          [
            'changed dates',
            { ...repriced, ownershipBinding: binding },
            { ...renewal, validTo: both.window.validFrom },
          ],
          [
            'changed policy premium',
            { ...repricedRenewal, ownershipBinding: binding },
            { ...renewal, premiumMinor: '1' },
          ],
        ] as const)(
          'blocks renewal dispatch and repricing on %s',
          async (_reason, current, policy) => {
            const form = await renewalConfirmation();
            const methods: (string | undefined)[] = [];
            const result = await withFetch(
              async (url, init) => {
                methods.push(init?.method);
                return answering(
                  String(url).endsWith('/insurance-policies') ? [policy] : current,
                ).impl(url, init);
              },
              () => submit(form, ASSET, renewal.id),
            );
            expectRecovery(result, 'CHANGED', renewal.id);
            expect(methods).toEqual(['GET', 'GET']);
          },
        );

        it.each([SUBMISSION_FIELD, RENEWAL_STATUS_FIELD])(
          'refuses renewal substitution, downgrade, scope loss and invalid CSRF before I/O for %s',
          async (field) => {
            const form = await renewalConfirmation();
            const token = String(form.get(SUBMISSION_FIELD));
            form.delete(SUBMISSION_FIELD);
            form.set(field, token);
            const gateway = answering(boundRenewal);
            await withFetch(gateway.impl, async () => {
              const denied = { kind: 'UNAVAILABLE' };
              expect(await submit(form)).toEqual(denied);
              expect(await submit(form, ASSET, otherPolicy)).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
              expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
              form.append(field, token);
              expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
              form.set(field, token + 'x');
              expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
              form.set(field, token);
              form.set(CSRF_FIELD, 'wrong');
              expect(await submit(form, ASSET, renewal.id)).toEqual({
                kind: 'REFUSED',
                reason: 'CSRF',
              });
            });
            expect(gateway.urls).toHaveLength(0);
          },
        );

        it.each(['sampleA', 'sampleB'] as const)(
          'posts only scoped %s terms and returns the same receipt on replay',
          async (sample) => {
            const form = await confirmationForm(sample);
            form.set('sample', sample === 'sampleA' ? 'sampleB' : 'sampleA');
            form.set('premiumMinor', '1');
            const retry = { kind: 'RETRY', confirmation: form.get(SUBMISSION_FIELD) };
            const confirmed = {
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample,
              window: both.window,
              offer: both.offers[sample],
            };
            const calls: { url: string; init: RequestInit }[] = [];
            let attempt = 0;
            await withFetch(
              async (url, init) => {
                calls.push({ url: String(url), init: init ?? {} });
                if (init?.method === 'GET') return answering(paired).impl(url, init);
                const reply = boundReceipt(new Headers(init?.headers), sample, {
                  adapterBinding: saleBindings[sample],
                });
                attempt++;
                if (attempt === 1) return answering({}, 504).impl(url, init);
                if (attempt === 2)
                  return answering({ ...reply, policyNumber: 'private' }).impl(url, init);
                return answering(reply).impl(url, init);
              },
              async () => {
                expect(await submit(form)).toEqual(retry);
                expect(await submit(form)).toEqual(retry);
                expect(await submit(form)).toEqual(confirmed);
                expect(await submit(form)).toEqual(confirmed);
              },
            );
            const pair = [
              `GET ${endpoint}/insurance-quotes?includeOverlap=true`,
              `POST ${endpoint}/insurance-simulations`,
            ];
            expect(calls.map(({ url, init }) => `${init.method} ${url}`)).toEqual([
              ...pair,
              ...pair,
              ...pair,
              ...pair,
            ]);
            const keys: (string | null)[] = [];
            for (const { init } of calls) {
              const headers = new Headers(init.headers);
              expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
              expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
              if (init.method === 'GET') continue;
              keys.push(headers.get('Idempotency-Key'));
              expect(JSON.parse(String(init.body))).toEqual({
                receipt: 'BOUND_V1',
                selection: {
                  kind: 'REVIEWED',
                  sample,
                  window: both.window,
                  offer: both.offers[sample],
                  adapterBinding: saleBindings[sample],
                },
              });
            }
            expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
            expect(keys).toEqual([keys[0], keys[0], keys[0], keys[0]]);
          },
        );

        it.each([
          ['missing proof', null],
          ['another sample', { sample: 'sampleA' }],
          ['another organization', { organization: 'ORG_2' }],
          ['another asset', { asset: 'AST_01J00000000000000000000001' }],
          ['another submission', { key: '00000000-0000-4000-8000-000000000002' }],
          ['another reference', { reference: 'SIM-00000000-0000-4000-8000-000000000002' }],
          ['different coverage', { coverage: 'OTHER' }],
          ['different start', { validFrom: '2027-01-12T00:00:00Z' }],
          ['different end', { validTo: '2028-01-12T00:00:00Z' }],
          ['different currency', { currency: 'USD' }],
          ['one rial off premium', { premiumMinor: fresh.premiumMinor }],
          ['one rial off deductible', { deductibleMinor: fresh.deductibleMinor }],
        ] as const)(
          'withholds receipt for %s and preserves only the retry token',
          async (_, changes) => {
            const form = await confirmationForm();
            const outcome = await withFetch(
              (url, init) => {
                if (init?.method === 'GET') return answering(paired).impl(url, init);
                const reply = changes
                  ? boundReceipt(new Headers(init?.headers), 'sampleB', {
                      ...changes,
                      adapterBinding: saleBindings.sampleB,
                    })
                  : receipt;
                return answering(reply).impl(url, init);
              },
              () => submit(form),
            );
            expect(outcome).toEqual({ kind: 'RETRY', confirmation: form.get(SUBMISSION_FIELD) });
          },
        );

        it.each([SUBMISSION_FIELD, NEW_SALE_STATUS_FIELD])(
          'rejects invalid CSRF, mixed forms, wrong purpose, asset, renewal, role and tenant before I/O for %s',
          async (field) => {
            const form = await confirmationForm();
            const token = String(form.get(SUBMISSION_FIELD));
            form.delete(SUBMISSION_FIELD);
            form.set(field, token);
            const baseline = await selection();
            const gateway = answering(both);
            const denied = { kind: 'UNAVAILABLE' };
            await withFetch(gateway.impl, async () => {
              form.set(CSRF_FIELD, 'wrong');
              expect(await submit(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              expect(await submit(form, 'AST_01J00000000000000000000001')).toEqual(denied);
              expect(await submit(form, ASSET, renewal.id)).toEqual(denied);
              jest
                .mocked(currentSession)
                .mockResolvedValueOnce(SESSION)
                .mockResolvedValueOnce({
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                });
              expect(await submit(form)).toEqual(denied);
              expect(await submit(form)).toEqual(denied);
              form.append(field, token);
              expect(await submit(form)).toEqual(denied);
              form.set(field, String(baseline.get(BASELINE_FIELD)));
              expect(await submit(form)).toEqual(denied);
              form.set(field, token + 'x');
              expect(await submit(form)).toEqual(denied);
              baseline.set(field, token);
              expect(await submit(baseline)).toEqual(denied);
            });
            expect(gateway.urls).toEqual([]);
          },
        );

        it('suppresses confirmation repricing when the sale window also moves', async () => {
          const form = await confirmationForm();
          jest.setSystemTime(new Date('2027-01-11T00:00:00Z'));
          const gateway = answering({ ...repricedRenewal, saleBindings });
          expectRecovery(await withFetch(gateway.impl, () => submit(form)), 'CHANGED');
          expect(gateway.urls).toEqual([`${endpoint}/insurance-quotes?includeOverlap=true`]);
        });

        it.each([
          { ...repricedSale, coverageOverlap: true },
          { ...paired, coverageOverlap: true },
          comparison,
        ])(
          'requires fresh review before POST on changed terms or an unbound withdrawal %#',
          async (changed) => {
            const form = await confirmationForm();
            const gateway = answering(changed);
            expectRecovery(await withFetch(gateway.impl, () => submit(form)), 'CHANGED');
            expect(gateway.urls).toEqual([`${endpoint}/insurance-quotes?includeOverlap=true`]);
          },
        );

        it.each([
          ['confirmation', comparison],
          ['confirmation', { ...comparison, coverageOverlap: true }],
          ['review', comparison],
          ['review', { ...comparison, coverageOverlap: true }],
        ] as const)(
          'requires fresh review before POST on withdrawal at %s and scopes the alternative %#',
          async (stage, quote) => {
            const form = stage === 'review' ? await selection() : await confirmationForm();
            const gateway = answering({ ...quote, saleBindings });
            await withFetch(gateway.impl, async () => {
              const changed = await submit(form);
              if (changed.kind !== 'CHANGED') throw new Error('Missing withdrawal');
              const { replacement, ...recovery } = changed;
              expectRecovery(recovery, 'CHANGED');
              expect(replacement).toEqual({
                kind: 'COMPARISON',
                quote,
                tokens: { sampleA: expect.any(String) },
                selections: { sampleA: opaqueSelection },
              });
              if (!replacement?.tokens.sampleA) throw new Error('Missing alternative');
              const baseline = new FormData();
              baseline.set(BASELINE_FIELD, replacement.tokens.sampleA);
              expect(await submit(baseline)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              baseline.set(CSRF_FIELD, manager.csrfToken);
              const denied = { kind: 'UNAVAILABLE' };
              expect(await submit(baseline, 'AST_01J00000000000000000000001')).toEqual(denied);
              jest
                .mocked(currentSession)
                .mockResolvedValueOnce(SESSION)
                .mockResolvedValueOnce({
                  ...manager,
                  organizationId: 'ORG_2',
                  accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
                });
              expect(await submit(baseline)).toEqual(denied);
              expect(await submit(baseline)).toEqual(denied);
            });
            expect(gateway.urls).toEqual([`${endpoint}/insurance-quotes?includeOverlap=true`]);
          },
        );

        it('refuses a receipt omitting the reviewed overlap disclosure', async () => {
          const initial = { ...paired, coverageOverlap: true };
          const form = await confirmationForm('sampleB', initial);
          const result = await withFetch(
            async (url, init) => {
              if (init?.method === 'GET') return answering(initial).impl(url, init);
              return answering(
                boundReceipt(new Headers(init?.headers), 'sampleB', {
                  adapterBinding: saleBindings.sampleB,
                }),
              ).impl(url, init);
            },
            () => submit(form),
          );
          expect(result).toEqual({ kind: 'RETRY', confirmation: form.get(SUBMISSION_FIELD) });
        });

        it.each([
          ['repricing', repriced],
          ['withdrawal', comparison],
        ] as const)(
          'recovers the original overlapping sale after %s with one fixture dispatch',
          async (_reason, current) => {
            const initial = { ...paired, coverageOverlap: true };
            const form = await confirmationForm('sampleB', initial);
            const dispatch = jest.fn((headers: Headers) =>
              boundReceipt(headers, 'sampleB', {
                coverageOverlap: true,
                adapterBinding: saleBindings.sampleB,
              }),
            );
            let issued: ReturnType<typeof boundReceipt> | undefined;
            let transferred = false;
            const requests: unknown[] = [];
            await withFetch(
              async (url, init) => {
                if (init?.method === 'GET')
                  return answering(issued ? current : initial).impl(url, init);
                const headers = new Headers(init?.headers);
                const body: { operation?: string } = JSON.parse(String(init?.body));
                requests.push({ key: headers.get('Idempotency-Key'), body });
                if (body.operation === 'NEW_SALE_STATUS') {
                  const response = transferred
                    ? answering({ code: 'NOT_FOUND', message: 'Asset not found' }, 404)
                    : answering(issued);
                  return response.impl(url, init);
                }
                issued = dispatch(headers);
                return answering({}, 504).impl(url, init);
              },
              async () => {
                expect(await submit(form)).toEqual({
                  kind: 'RETRY',
                  confirmation: form.get(SUBMISSION_FIELD),
                });
                const reload = await fetchInsuranceQuotes(manager, ASSET);
                expect(reload).toMatchObject({ kind: 'OK', data: current });
                const status = new FormData();
                status.set(CSRF_FIELD, manager.csrfToken);
                status.set(NEW_SALE_STATUS_FIELD, form.recoveryReference);
                expect(await submit(status)).toEqual({
                  kind: 'SIMULATED',
                  policyLookup: expect.any(String),
                  sample: 'sampleB',
                  window: both.window,
                  offer: selected,
                });
                transferred = true;
                expect(await submit(status)).toEqual({ kind: 'UNAVAILABLE' });
              },
            );
            expect(dispatch).toHaveBeenCalledTimes(1);
            const key = dispatch.mock.calls[0]?.[0].get('Idempotency-Key');
            const body = {
              receipt: 'BOUND_V1',
              selection: {
                kind: 'REVIEWED',
                sample: 'sampleB',
                window: both.window,
                offer: selected,
                coverageOverlap: true,
                adapterBinding: saleBindings.sampleB,
              },
            };
            const lookup = { key, body: { ...body, operation: 'NEW_SALE_STATUS' } };
            expect(requests).toEqual([{ key, body }, lookup, lookup]);
          },
        );

        it('scopes an opaque selection to the actor, organization, session, asset and exact selected terms', async () => {
          async function read(quote: unknown, actor = manager, asset = ASSET): Promise<string> {
            const page = await withFetch(answering(quote).impl, () =>
              fetchInsuranceQuotes(actor, asset),
            );
            const hint = page?.review?.selections?.sampleB;
            if (!hint) throw new Error('Missing bound selection');
            expect(hint).toEqual(opaqueSelection);
            expect(hint).not.toBe(page?.review?.recoveryKey);
            expect(hint).not.toBe(page?.review?.tokens.sampleB);
            expect(hint).not.toBe(page?.review?.selections?.sampleA);
            return hint;
          }
          const saved = await read(paired);
          expect(await read(paired)).toBe(saved);
          const partial = {
            ...paired,
            offers: { ...paired.offers, sampleA: { status: 'UNAVAILABLE' } },
          };
          const individual = await read(partial);
          expect(individual).not.toBe(saved);
          expect(await read(partial)).toBe(individual);
          expect(
            await read({ ...paired, saleBindings: { ...saleBindings, sampleA: 'C'.repeat(43) } }),
          ).toBe(saved);
          for (const actor of [
            { ...manager, subject: 'USR_2' },
            { ...manager, csrfToken: 'rotated-csrf' },
            {
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            },
          ])
            expect(await read(paired, actor)).not.toBe(saved);
          expect(await read(paired, manager, 'AST_01J00000000000000000000001')).not.toBe(saved);
          for (const current of [
            { ...paired, coverageOverlap: true },
            { ...paired, saleBindings: { ...saleBindings, sampleB: 'C'.repeat(43) } },
            ...[
              { premiumMinor: fresh.premiumMinor },
              { deductibleMinor: fresh.deductibleMinor },
            ].map((change) => ({
              ...paired,
              offers: { ...paired.offers, sampleB: { ...selected, ...change } },
            })),
          ])
            expect(await read(current)).not.toBe(saved);
        });

        it('keeps an unbound sale comparable but requires a fresh review even if prices match', async () => {
          const page = await withFetch(answering(both).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          expect(page?.kind === 'OK' && page.data).toEqual(both);
          expect(page?.review?.selections).toBeUndefined();
          const form = await selection(false, 'sampleB', both);
          form.set('adapterBinding', saleBindings.sampleB);
          for (const current of [both, repriced, paired]) {
            const gateway = answering(current);
            expectRecovery(await withFetch(gateway.impl, () => submit(form)), 'CHANGED');
            expect(gateway.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
          }
        });

        it.each(['signed', 'encrypted'] as const)(
          'allows an older unbound sale to check status with a %s reference but never to dispatch',
          async (referenceType) => {
            const form = await selection(false, 'sampleB', both);
            const [body] = String(form.get(BASELINE_FIELD)).split('.');
            const { exp, ...claims }: Record<string, unknown> = JSON.parse(
              Buffer.from(body!, 'base64url').toString(),
            );
            if (typeof exp !== 'number') throw new Error('Missing selection expiry');
            const submissionId = '00000000-0000-4000-8000-000000000002';
            const confirmation = signPayload(
              manager,
              'insurance-fixture-simulation',
              { ...claims, submissionId },
              exp - Math.floor(Date.now() / 1000),
            );
            const reference =
              referenceType === 'signed'
                ? confirmation
                : await new EncryptJWT({
                    ...claims,
                    submissionId,
                    exp,
                    newSaleTerms: { window: both.window, offer: selected },
                  })
                    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
                    .encrypt(saleRecoveryKey());
            form.delete(BASELINE_FIELD);
            form.set(SUBMISSION_FIELD, confirmation);
            const posts: { key: string | null; body: unknown }[] = [];
            const quotes = answering(both);
            await withFetch(
              async (url, init) => {
                if (init?.method === 'GET') return quotes.impl(url, init);
                const headers = new Headers(init?.headers);
                posts.push({
                  key: headers.get('Idempotency-Key'),
                  body: JSON.parse(String(init?.body)),
                });
                return answering(boundReceipt(headers, 'sampleB')).impl(url, init);
              },
              async () => {
                expectRecovery(await submit(form), 'CHANGED');
                expect(posts).toHaveLength(0);
                if (referenceType === 'encrypted')
                  jest.setSystemTime(new Date(both.window.validFrom));
                form.delete(SUBMISSION_FIELD);
                form.set(NEW_SALE_STATUS_FIELD, reference);
                expect(await submit(form)).toMatchObject({ kind: 'SIMULATED', sample: 'sampleB' });
              },
            );
            expect(quotes.urls).toHaveLength(referenceType === 'signed' ? 2 : 1);
            expect(posts).toEqual([
              {
                key: submissionId,
                body: {
                  operation: 'NEW_SALE_STATUS',
                  selection: {
                    kind: 'REVIEWED',
                    sample: 'sampleB',
                    window: both.window,
                    offer: selected,
                  },
                  receipt: 'BOUND_V1',
                },
              },
            ]);
          },
        );

        const saleCapabilities = { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' } as const;
        const mixed = {
          ...paired,
          saleCapabilities,
          saleBindings: { ...saleBindings, sampleA: saleCapabilities.sampleA },
        };

        it('compares both prices but signs only the capable provider and refuses stale selections', async () => {
          const page = await withFetch(answering(mixed).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          expect(page?.kind === 'OK' && page.data).toEqual({ ...both, saleCapabilities });
          expect(page?.review?.tokens).toEqual({ sampleB: expect.any(String) });
          expect(page?.review?.selections).toEqual({ sampleB: opaqueSelection });
          expect(JSON.stringify(page)).not.toContain(saleBindings.sampleB);
          const renewalPage = await withFetch(
            answering({ ...boundRenewal, saleCapabilities }).impl,
            () => fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          expect(renewalPage?.review?.tokens).toEqual({ sampleB: expect.any(String) });
          expect(renewalPage?.review?.selections).toBeUndefined();
          expect(renewalPage?.review?.renewalSelections).toEqual({ sampleB: opaqueSelection });
          expect(renewalPage?.review?.preview?.saleCapabilities).toEqual(saleCapabilities);
          await confirmationForm('sampleB', mixed);
          for (const form of [
            await selection(false, 'sampleA'),
            await confirmationForm('sampleA'),
          ]) {
            form.set('adapterBinding', saleBindings.sampleB);
            const gateway = answering(mixed);
            expectRecovery(await withFetch(gateway.impl, () => submit(form)), 'CHANGED');
            expect(gateway.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
          }
        });

        it.each(['review', 'confirmation'] as const)(
          'returns both prices when the selected sale becomes comparison-only at %s',
          async (stage) => {
            const form =
              stage === 'review'
                ? await selection(false, 'sampleA')
                : await confirmationForm('sampleA');
            const gateway = answering(mixed);
            const changed = await withFetch(gateway.impl, () => submit(form));
            if (changed.kind !== 'CHANGED') throw new Error('Expected a changed sale');
            const { replacement, ...recovery } = changed;
            expectRecovery(recovery, 'CHANGED');
            expect(replacement).toEqual({
              kind: 'COMPARISON',
              quote: { ...both, saleCapabilities },
              tokens: { sampleB: expect.any(String) },
              selections: { sampleB: opaqueSelection },
              saleDrafts: { sampleB: sealedDraft },
            });
            if (!replacement?.tokens.sampleB) throw new Error('Missing alternative');
            const next = new FormData();
            next.set(CSRF_FIELD, manager.csrfToken);
            next.set(SUBMISSION_FIELD, replacement.tokens.sampleB);
            expect(await withFetch(gateway.impl, () => submit(next))).toEqual({
              kind: 'UNAVAILABLE',
            });
            const quoteUrl = endpoint + '/insurance-quotes?includeOverlap=true';
            expect(gateway.urls).toEqual([quoteUrl]);
            next.delete(SUBMISSION_FIELD);
            next.set(BASELINE_FIELD, replacement.tokens.sampleB);
            const reviewed = await withFetch(gateway.impl, () => submit(next));
            expect(reviewed).toMatchObject({
              kind: 'REVIEWED',
              sample: 'sampleB',
              window: both.window,
              offer: selected,
              confirmation: expect.any(String),
            });
            expect(gateway.urls).toEqual([quoteUrl, quoteUrl]);
            if (reviewed.kind !== 'REVIEWED' || !reviewed.confirmation)
              throw new Error('Missing fresh confirmation');
            next.delete(BASELINE_FIELD);
            next.set(SUBMISSION_FIELD, reviewed.confirmation);
            const stale = answering({
              ...mixed,
              saleBindings: { ...mixed.saleBindings, sampleB: 'C'.repeat(43) },
            });
            expectRecovery(await withFetch(stale.impl, () => submit(next)), 'CHANGED');
            expect(stale.urls).toEqual([quoteUrl]);
            await expectBoundSimulation(next, mixed);
          },
        );

        it('rejects missing, unknown or contradictory sale capabilities and bindings', async () => {
          const saleCapabilities = { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' };
          const bindings = { ...saleBindings, sampleA: 'COMPARISON_ONLY' };
          for (const invalid of [
            { ...both, saleCapabilities },
            { ...paired, saleCapabilities },
            { ...both, saleBindings: bindings },
            { ...both, saleBindings: bindings, saleCapabilities: { sampleA: 'COMPARISON_ONLY' } },
            {
              ...both,
              saleBindings: bindings,
              saleCapabilities: { ...saleCapabilities, sampleB: 'LIVE' },
            },
            {
              ...both,
              saleCapabilities,
              saleBindings: { ...bindings, sampleB: 'COMPARISON_ONLY' },
            },
            { ...both, saleCapabilities, saleBindings: { ...bindings, sampleC: binding } },
          ]) {
            const result = await withFetch(answering(invalid).impl, () =>
              fetchInsuranceQuotes(manager, ASSET),
            );
            expect(result).toMatchObject({ kind: 'MALFORMED', review: { tokens: {} } });
          }
        });

        it('keeps sale routing private and rejects adapter substitution even for identical terms', async () => {
          const page = await withFetch(answering(paired).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          expect(page?.kind === 'OK' && page.data).toEqual(both);
          const baseline = await selection(false, 'sampleB', paired);
          const confirmation = await confirmationForm('sampleB', paired);
          const browser = [
            JSON.stringify(page),
            ...[baseline.get(BASELINE_FIELD), confirmation.get(SUBMISSION_FIELD)].map((token) =>
              Buffer.from(String(token).split('.')[0]!, 'base64url').toString(),
            ),
          ].join(' ');
          expect(browser).not.toMatch(/saleBindings|adapterBinding/);
          for (const opaque of Object.values(saleBindings)) expect(browser).not.toContain(opaque);

          const methods: string[] = [];
          for (const current of [
            both,
            { ...paired, saleBindings: { ...saleBindings, sampleB: 'C'.repeat(43) } },
          ]) {
            for (const form of [baseline, confirmation]) {
              const result = await withFetch(
                async (url, init) => {
                  methods.push(String(init?.method));
                  return answering(current).impl(url, init);
                },
                () => submit(form),
              );
              expectRecovery(result, 'CHANGED');
            }
          }
          expect(methods).toEqual(['GET', 'GET', 'GET', 'GET']);
        });

        it('reconstructs prior terms after a sibling outage and dispatches once with a fresh review', async () => {
          const page = await withFetch(answering(paired).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          const key = page?.review?.recoveryKey;
          const draft = page?.review?.saleDrafts?.sampleB;
          if (!key || !draft) throw new Error('Missing sale draft');
          const form = new FormData();
          form.set(CSRF_FIELD, manager.csrfToken);
          const retry = () =>
            refreshInsuranceComparison(ASSET, null, key, form, `compare:${draft}`);
          const outage = {
            ...both,
            offers: { ...both.offers, sampleA: { status: 'UNAVAILABLE' } },
          };
          const partial = answering({ ...outage, saleBindings });
          const stale = await confirmationForm();
          expectRecovery(await withFetch(partial.impl, () => submit(stale)), 'CHANGED');
          const individual = await withFetch(partial.impl, retry);
          expect(individual).toEqual({
            kind: 'COMPARISON',
            quote: outage,
            tokens: { sampleB: expect.any(String) },
            selections: { sampleB: opaqueSelection },
            retrySaleComparison: true,
          });
          const quoteUrl = endpoint + '/insurance-quotes?includeOverlap=true';
          expect(partial.urls).toEqual([quoteUrl, quoteUrl]);
          if (individual.kind !== 'COMPARISON' || !individual.tokens.sampleB)
            throw new Error('Missing individual baseline');
          const baseline = new FormData();
          baseline.set(CSRF_FIELD, manager.csrfToken);
          baseline.set(BASELINE_FIELD, individual.tokens.sampleB);
          const reviewed = await withFetch(partial.impl, () => submit(baseline));
          if (reviewed.kind !== 'REVIEWED' || !reviewed.confirmation)
            throw new Error('Missing individual confirmation');
          const previousSale = { sample: 'sampleB', window: both.window, offer: selected };
          const unchanged = answering(paired);
          expectRecovery(await withFetch(unchanged.impl, () => submit(baseline)), 'CHANGED');
          baseline.delete(BASELINE_FIELD);
          baseline.set(SUBMISSION_FIELD, reviewed.confirmation);
          expectRecovery(await withFetch(unchanged.impl, () => submit(baseline)), 'CHANGED');
          expect(await withFetch(unchanged.impl, retry)).toMatchObject({
            kind: 'COMPARISON',
            quote: both,
            previousSale,
          });
          expect(unchanged.urls).toEqual([quoteUrl, quoteUrl, quoteUrl]);

          const restored = answering(repricedSale);
          const comparison = await withFetch(restored.impl, retry);
          expect(comparison).toEqual({
            kind: 'COMPARISON',
            quote: repriced,
            previousSale,
            tokens: { sampleA: expect.any(String), sampleB: expect.any(String) },
            selections: { sampleA: opaqueSelection, sampleB: opaqueSelection },
            saleDrafts: { sampleA: sealedDraft, sampleB: sealedDraft },
          });
          if (comparison.kind !== 'COMPARISON' || !comparison.tokens.sampleB)
            throw new Error('Missing restored baseline');
          expect(await withFetch(restored.impl, () => submit(stale))).toMatchObject({
            kind: 'CHANGED',
            repricing: { sample: 'sampleB', original, fresh },
          });
          form.set(BASELINE_FIELD, comparison.tokens.sampleB);
          const next = await withFetch(restored.impl, () => submit(form));
          if (next.kind !== 'REVIEWED' || !next.confirmation || !next.recoveryReference)
            throw new Error('Missing restored confirmation');
          expect(next.offer).toEqual(repriced.offers.sampleB);
          expect(next.recoveryReference).not.toBe(stale.recoveryReference);
          expect(restored.urls).toEqual([quoteUrl, quoteUrl, quoteUrl]);
          form.delete(BASELINE_FIELD);
          form.set(SUBMISSION_FIELD, next.confirmation);
          const posts: unknown[] = [];
          const result = await withFetch(
            async (url, init) => {
              if (init?.method === 'GET') return restored.impl(url, init);
              const headers = new Headers(init?.headers);
              posts.push({
                url: String(url),
                method: init?.method,
                key: headers.get('Idempotency-Key'),
                organization: headers.get('X-Organization-Id'),
                body: JSON.parse(String(init?.body)),
              });
              return answering({}, 503).impl(url, init);
            },
            () => submit(form),
          );
          expect(result).toEqual({ kind: 'RETRY', confirmation: next.confirmation });
          expect(restored.urls).toEqual([quoteUrl, quoteUrl, quoteUrl, quoteUrl]);
          expect(posts).toEqual([
            {
              url: endpoint + '/insurance-simulations',
              method: 'POST',
              key: expect.any(String),
              organization: manager.organizationId,
              body: {
                selection: {
                  kind: 'REVIEWED',
                  sample: 'sampleB',
                  window: both.window,
                  offer: repriced.offers.sampleB,
                  adapterBinding: saleBindings.sampleB,
                },
                receipt: 'BOUND_V1',
              },
            },
          ]);
        });

        it('rejects a changed owner, asset, actor, scope or expired comparison without dispatch', async () => {
          const page = await withFetch(answering(paired).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          const key = page?.review?.recoveryKey;
          const draft = page?.review?.saleDrafts?.sampleB;
          const otherAsset = 'AST_01J00000000000000000000001';
          const other = await withFetch(answering(paired).impl, () =>
            fetchInsuranceQuotes(manager, otherAsset),
          );
          const otherKey = other?.review?.recoveryKey;
          if (!key || !draft || !otherKey) throw new Error('Missing scoped sale drafts');
          const stale = await confirmationForm();
          const retry = `compare:${draft}`;
          const form = new FormData();
          const read = () => refreshInsuranceComparison(ASSET, null, key, form, retry);
          const denied = { kind: 'UNAVAILABLE' };
          const changed = answering({
            ...paired,
            saleBindings: { ...saleBindings, sampleB: 'C'.repeat(43) },
          });
          await withFetch(changed.impl, async () => {
            expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
            form.set(CSRF_FIELD, manager.csrfToken);
            jest
              .mocked(currentSession)
              .mockResolvedValueOnce(SESSION)
              .mockResolvedValueOnce({ ...manager, subject: 'USR_2' })
              .mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
            expect(await read()).toEqual(denied);
            expect(await read()).toEqual(denied);
            expect(await read()).toEqual(denied);
            expect(
              await refreshInsuranceComparison(otherAsset, null, otherKey, form, retry),
            ).toEqual(denied);
            expect(
              await refreshInsuranceComparison(ASSET, null, key, form, retry.slice(0, -4)),
            ).toEqual(denied);
            expect(await submit(stale, otherAsset)).toEqual(denied);
            expect(changed.urls).toEqual([]);
            expect(await read()).toEqual(denied);
            expectRecovery(await submit(stale), 'CHANGED');
            jest.setSystemTime(new Date('2037-01-01T00:00:00Z'));
            expect(await read()).toEqual(denied);
          });
          const quoteUrl = endpoint + '/insurance-quotes?includeOverlap=true';
          expect(changed.urls).toEqual([quoteUrl, quoteUrl]);
        });

        it('hands off only freshly signed terms after a comparison-only sale outage', async () => {
          const saleCapabilities = { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' } as const;
          const bindings = { ...saleBindings, sampleA: saleCapabilities.sampleA };
          const outage = { ...comparison, saleCapabilities };
          const page = await withFetch(answering({ ...outage, saleBindings: bindings }).impl, () =>
            fetchInsuranceQuotes(manager, ASSET),
          );
          if (page?.kind !== 'OK' || !page.review?.recoveryKey)
            throw new Error('Missing retry scope');
          expect(page.data).toEqual(outage);
          expect(page.review.tokens).toEqual({});
          expect(page.review).not.toHaveProperty('selections');

          const key = page.review.recoveryKey;
          const form = new FormData();
          form.set(CSRF_FIELD, manager.csrfToken);
          const quote = { ...both, window: renewing.window, saleCapabilities };
          const recovered = { ...quote, saleBindings: bindings };
          const gateway = answering(recovered);
          jest.setSystemTime(new Date('2027-01-11T00:00:01Z'));
          const result = await withFetch(gateway.impl, () =>
            refreshInsuranceComparison(ASSET, null, key, form),
          );
          expect(result).toEqual({
            kind: 'COMPARISON',
            quote,
            tokens: { sampleB: expect.any(String) },
            selections: { sampleB: opaqueSelection },
            saleDrafts: { sampleB: sealedDraft },
          });
          if (result.kind !== 'COMPARISON' || !result.tokens.sampleB)
            throw new Error('Missing recovered signature');

          form.set(BASELINE_FIELD, JSON.stringify(quote.offers.sampleA));
          expect(await withFetch(gateway.impl, () => submit(form))).toEqual({
            kind: 'UNAVAILABLE',
          });
          expect(gateway.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
          form.set(BASELINE_FIELD, result.tokens.sampleB);
          const reviewed = await withFetch(gateway.impl, () => submit(form));
          if (reviewed.kind !== 'REVIEWED' || !reviewed.confirmation)
            throw new Error('Missing confirmation');
          expect(reviewed).toMatchObject({
            sample: 'sampleB',
            window: quote.window,
            offer: selected,
          });
          form.delete(BASELINE_FIELD);
          form.set(SUBMISSION_FIELD, reviewed.confirmation);
          const changed = answering({ ...recovered, offers: repriced.offers });
          expect(await withFetch(changed.impl, () => submit(form))).toMatchObject({
            kind: 'CHANGED',
            repricing: { sample: 'sampleB', original, fresh },
          });
          expect(changed.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);

          const posts: unknown[] = [];
          const receipt = await withFetch(
            async (url, init) => {
              if (init?.method === 'GET') return gateway.impl(url, init);
              const headers = new Headers(init?.headers);
              posts.push({
                url: String(url),
                method: init?.method,
                key: headers.get('Idempotency-Key'),
                organization: headers.get('X-Organization-Id'),
                body: JSON.parse(String(init?.body)),
              });
              const reply = boundReceipt(headers, 'sampleB', {
                validFrom: quote.window.validFrom,
                validTo: quote.window.validTo,
                adapterBinding: bindings.sampleB,
              });
              return answering(reply).impl(url, init);
            },
            () => submit(form),
          );
          const terms = { sample: 'sampleB', window: quote.window, offer: selected };
          expect(posts).toEqual([
            {
              url: endpoint + '/insurance-simulations',
              method: 'POST',
              key: expect.any(String),
              organization: manager.organizationId,
              body: {
                selection: { kind: 'REVIEWED', ...terms, adapterBinding: bindings.sampleB },
                receipt: 'BOUND_V1',
              },
            },
          ]);
          expect(receipt).toEqual({
            kind: 'SIMULATED',
            ...terms,
            policyLookup: expect.any(String),
          });
        });

        it('submits once with only the matching selected adapter, ignoring other routing changes', async () => {
          const form = await confirmationForm();
          form.set('adapterBinding', saleBindings.sampleA);
          const current = { ...paired, saleBindings: { ...saleBindings, sampleA: 'C'.repeat(43) } };
          await expectBoundSimulation(form, current);
        });

        async function expectBoundSimulation(
          form: FormData,
          current: typeof paired,
        ): Promise<void> {
          const posts: unknown[] = [];
          const result = await withFetch(
            async (url, init) => {
              if (init?.method === 'GET') return answering(current).impl(url, init);
              posts.push(JSON.parse(String(init?.body)));
              const reply = boundReceipt(new Headers(init?.headers), 'sampleB', {
                adapterBinding: saleBindings.sampleB,
              });
              return answering(reply).impl(url, init);
            },
            () => submit(form),
          );
          expect(result).toEqual({
            kind: 'SIMULATED',
            policyLookup: expect.any(String),
            sample: 'sampleB',
            window: both.window,
            offer: selected,
          });
          expect(posts).toEqual([
            {
              selection: {
                kind: 'REVIEWED',
                sample: 'sampleB',
                window: both.window,
                offer: selected,
                adapterBinding: saleBindings.sampleB,
              },
              receipt: 'BOUND_V1',
            },
          ]);
        }

        it('fails closed on malformed or ambiguous sale bindings and bindings on a renewal', async () => {
          for (const invalid of [
            { sampleA: binding },
            { ...saleBindings, sampleB: binding },
            { ...saleBindings, sampleB: 'bad' },
          ]) {
            const result = await withFetch(answering({ ...both, saleBindings: invalid }).impl, () =>
              fetchInsuranceQuotes(manager, ASSET),
            );
            expect(result).toMatchObject({ kind: 'MALFORMED', review: { tokens: {} } });
          }
          const result = await withFetch(answering({ ...boundRenewal, saleBindings }).impl, () =>
            fetchInsuranceQuotes(manager, ASSET, renewal),
          );
          expect(result).toMatchObject({ kind: 'MALFORMED', review: { tokens: {} } });
        });

        it('requires explicit acceptance of recovered pricing and verifies only the selected adapter on timeout replay', async () => {
          const form = await selection(false, 'sampleB', paired);
          form.set('adapterBinding', saleBindings.sampleA);
          expectRecovery(
            await withFetch(answering({ ...comparison, saleBindings }).impl, () => submit(form)),
            'UNAVAILABLE',
          );
          const current = {
            ...repriced,
            offers: { ...repriced.offers, sampleA: comparison.offers.sampleB },
            saleBindings: { ...saleBindings, sampleA: 'C'.repeat(43) },
          };
          const requests: { key: string | null; body: unknown }[] = [];
          const gateway: typeof fetch = async (url, init) => {
            if (init?.method === 'GET') return answering(current).impl(url, init);
            const headers = new Headers(init?.headers);
            requests.push({
              key: headers.get('Idempotency-Key'),
              body: JSON.parse(String(init?.body)),
            });
            if (requests.length === 1) return answering({}, 504).impl(url, init);
            const adapterBinding =
              requests.length === 2 ? saleBindings.sampleA : saleBindings.sampleB;
            return answering(
              boundReceipt(headers, 'sampleB', { ...fresh, adapterBinding }),
              201,
            ).impl(url, init);
          };
          await withFetch(gateway, async () => {
            const changed = await submit(form);
            expect(changed).toMatchObject({
              kind: 'CHANGED',
              repricing: { sample: 'sampleB', original, fresh },
            });
            if (changed.kind !== 'CHANGED' || !changed.restartToken)
              throw new Error('Missing repricing');
            form.set(BASELINE_FIELD, changed.restartToken);
            const reviewed = await submit(form);
            if (
              reviewed.kind !== 'REVIEWED' ||
              !reviewed.confirmation ||
              !reviewed.recoveryReference
            )
              throw new Error('Missing confirmation');
            expect(requests).toHaveLength(0);
            form.delete(BASELINE_FIELD);
            form.set(SUBMISSION_FIELD, reviewed.confirmation);
            expect(await submit(form)).toEqual({
              kind: 'RETRY',
              confirmation: reviewed.confirmation,
            });
            const status = new FormData();
            status.set(CSRF_FIELD, manager.csrfToken);
            status.set(NEW_SALE_STATUS_FIELD, reviewed.recoveryReference);
            expect(await submit(status)).toMatchObject({ kind: 'RETRY' });
            expect(await submit(status)).toEqual({
              kind: 'SIMULATED',
              policyLookup: expect.any(String),
              sample: 'sampleB',
              window: both.window,
              offer: repriced.offers.sampleB,
            });
          });
          const key = requests[0]?.key;
          expect(key).toBeTruthy();
          const body = {
            receipt: 'BOUND_V1',
            selection: {
              kind: 'REVIEWED',
              sample: 'sampleB',
              window: both.window,
              offer: repriced.offers.sampleB,
              adapterBinding: saleBindings.sampleB,
            },
          };
          const lookup = { key, body: { ...body, operation: 'NEW_SALE_STATUS' } };
          expect(requests).toEqual([{ key, body }, lookup, lookup]);
        });

        function saleRecoveryKey(): Buffer {
          return createHmac('sha256', TEST_SESSION_SECRET)
            .update(
              JSON.stringify([
                'rasta-web/insurance/v1',
                'status',
                manager.subject,
                manager.csrfToken,
                manager.organizationId,
                ASSET,
                null,
              ]),
            )
            .digest();
        }

        it('requires a matching live quote for digest-only references and rejects inconsistent overlap', async () => {
          const form = await confirmationForm();
          const key = saleRecoveryKey();
          const { payload } = await jwtDecrypt(form.recoveryReference, key);
          const { newSaleTerms, ...legacy } = payload;
          const snapshot = {
            window: both.window,
            offer: selected,
            adapterBinding: saleBindings.sampleB,
          };
          expect(newSaleTerms).toEqual(snapshot);
          form.delete(SUBMISSION_FIELD);
          const gateway = answering(repricedSale);
          const withdrawn = answering({ ...comparison, saleBindings });
          for (const claims of [
            { ...legacy, newSaleTerms: { ...snapshot, coverageOverlap: true } },
            legacy,
          ]) {
            const reference = await new EncryptJWT(claims)
              .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
              .encrypt(key);
            form.set(NEW_SALE_STATUS_FIELD, reference);
            for (const current of [gateway, withdrawn]) {
              expect(await withFetch(current.impl, () => submit(form))).toEqual({
                kind: 'STATUS_TERMS_CHANGED',
                confirmation: reference,
              });
            }
          }
          expect(gateway.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
          expect(withdrawn.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
        });

        describe('sale review after a local storage failure', () => {
          const retry = (
            form: FormData,
            asset = ASSET,
            policy: string | null = null,
          ): Promise<InsuranceReviewState> =>
            submitInsuranceReview(asset, policy, { kind: 'IDLE' }, form, 'REVIEW_SALE');

          it('accepts only a clean signed selection for the same authorized buyer and asset', async () => {
            const form = await selection();
            const command = await confirmationForm();
            const renewalForm = await selection(true);
            const gateway = answering(paired);
            const unavailable = { kind: 'UNAVAILABLE' };
            await withFetch(gateway.impl, async () => {
              expect(await retry(command)).toEqual(unavailable);
              command.delete(SUBMISSION_FIELD);
              command.set(NEW_SALE_STATUS_FIELD, command.recoveryReference);
              expect(await retry(command)).toEqual(unavailable);
              expect(await retry(renewalForm, ASSET, renewal.id)).toEqual(unavailable);
              expect(await retry(renewalForm)).toEqual(unavailable);
              expect(await retry(form, 'AST_01J00000000000000000000001')).toEqual(unavailable);
              jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
              expect(await retry(form)).toEqual(unavailable);
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await retry(form)).toEqual(unavailable);
              for (const field of [
                SUBMISSION_FIELD,
                NEW_SALE_STATUS_FIELD,
                RENEWAL_STATUS_FIELD,
                'premiumMinor',
                'adapterBinding',
              ]) {
                form.set(field, 'injected');
                expect(await retry(form)).toEqual(unavailable);
                form.delete(field);
              }
              form.append(CSRF_FIELD, manager.csrfToken);
              expect(await retry(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.delete(CSRF_FIELD);
              expect(await retry(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              form.set(CSRF_FIELD, manager.csrfToken);
              form.append(BASELINE_FIELD, 'duplicate');
              expect(await retry(form)).toEqual(unavailable);
            });
            expect(gateway.urls).toEqual([]);
          });

          it('rereads the exact quote and issues a fresh confirmation without submitting', async () => {
            const form = await selection();
            const gateway = answering(paired);
            const first = await withFetch(gateway.impl, () => submit(form));
            const result = await withFetch(gateway.impl, () => retry(form));
            if (first.kind !== 'REVIEWED' || result.kind !== 'REVIEWED')
              throw new Error('Missing sale review');
            expect(result).toMatchObject({
              sample: 'sampleB',
              offer: selected,
              window: both.window,
              confirmation: expect.any(String),
              recoveryReference: expect.any(String),
            });
            expect(result.confirmation).not.toBe(first.confirmation);
            expect(result.recoveryReference).not.toBe(first.recoveryReference);
            expect(gateway.urls).toEqual(
              Array(2).fill(endpoint + '/insurance-quotes?includeOverlap=true'),
            );
          });

          it('requires explicit repricing and rejects a changed adapter or coverage period', async () => {
            const form = await selection();
            const repricing = await withFetch(answering(repricedSale).impl, () => retry(form));
            expect(repricing).toEqual({
              kind: 'CHANGED',
              comparisonHref: expect.any(String),
              restartToken: expect.any(String),
              restartSelection: opaqueSelection,
              restartDraft: sealedDraft,
              repricing: { sample: 'sampleB', original, fresh },
            });
            const changed = answering({
              ...paired,
              saleBindings: { ...saleBindings, sampleB: 'C'.repeat(43) },
            });
            expectRecovery(await withFetch(changed.impl, () => retry(form)), 'CHANGED');
            jest.setSystemTime(new Date('2027-01-11T00:00:00Z'));
            const moved = answering({ ...repricedRenewal, saleBindings });
            expectRecovery(await withFetch(moved.impl, () => retry(form)), 'CHANGED');
            expect(moved.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
          });
        });

        it('accepts a refusal check only for a clean, CSRF-verified pending sale lookup', async () => {
          const form = await confirmationForm();
          const check = (policyId: string | null = null) =>
            submitInsuranceReview(ASSET, policyId, { kind: 'IDLE' }, form, 'COMPARE');
          const gateway = answering({}, 503);
          await withFetch(gateway.impl, async () => {
            const unavailable = { kind: 'UNAVAILABLE' };
            expect(await check()).toEqual(unavailable);
            form.set(NEW_SALE_STATUS_FIELD, form.recoveryReference);
            expect(await check()).toEqual(unavailable);
            form.delete(SUBMISSION_FIELD);
            form.set('premiumMinor', '1');
            expect(await check()).toEqual(unavailable);
            form.delete('premiumMinor');
            form.append(NEW_SALE_STATUS_FIELD, form.recoveryReference);
            expect(await check()).toEqual(unavailable);
            form.set(NEW_SALE_STATUS_FIELD, form.recoveryReference);
            form.delete(CSRF_FIELD);
            expect(await check()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
            form.set(CSRF_FIELD, manager.csrfToken);
            form.delete(NEW_SALE_STATUS_FIELD);
            form.set(RENEWAL_STATUS_FIELD, form.recoveryReference);
            expect(await check(renewal.id)).toEqual(unavailable);
          });
          expect(gateway.urls).toEqual([]);
        });

        it('keeps the original status reference on mismatched refusals or a failed comparison', async () => {
          const form = await confirmationForm();
          const reference = form.recoveryReference;
          form.delete(SUBMISSION_FIELD);
          form.set(NEW_SALE_STATUS_FIELD, reference);
          const reads = answering({}, 503);
          const keys: (string | null)[] = [];
          for (const changes of [
            { purpose: 'rasta:insurance-simulation:v1' },
            { organization: 'another-organization' },
            { asset: 'AST_01J00000000000000000000001' },
            { key: '00000000-0000-4000-8000-000000000012' },
            { sample: 'sampleA' },
            { premiumMinor: fresh.premiumMinor },
            { deductibleMinor: fresh.deductibleMinor },
            { adapter: saleBindings.sampleA },
            {},
          ]) {
            const result = await withFetch(
              async (url, init) => {
                if (init?.method === 'GET') return reads.impl(url, init);
                const key = new Headers(init?.headers).get('Idempotency-Key');
                keys.push(key);
                const fields = {
                  purpose: 'rasta:insurance-new-sale-refusal:v1',
                  organization: manager.organizationId,
                  asset: ASSET,
                  key,
                  sample: 'sampleB',
                  coverage: both.window.coverage,
                  validFrom: both.window.validFrom,
                  validTo: both.window.validTo,
                  currency: selected.currency,
                  ...original,
                  adapter: saleBindings.sampleB,
                  ...changes,
                };
                const refusalProof = createHmac('sha256', manager.accessToken)
                  .update(JSON.stringify(Object.values(fields)))
                  .digest('base64url');
                return answering({ status: 'PRE_DISPATCH_REFUSED', refusalProof }).impl(url, init);
              },
              () => submitInsuranceReview(ASSET, null, { kind: 'IDLE' }, form, 'COMPARE'),
            );
            expect(result).toEqual({ kind: 'RETRY', confirmation: reference });
            expect(reads.urls).toHaveLength(Object.keys(changes).length ? 0 : 1);
          }
          expect(keys).toEqual(Array(9).fill(expect.any(String)));
          expect(new Set(keys).size).toBe(1);
          expect(reads.urls).toEqual([endpoint + '/insurance-quotes?includeOverlap=true']);
        });

        it('checks a lost reply using only the signed selection and key until a bound receipt arrives', async () => {
          const form = await confirmationForm();
          const confirmation = form.get(SUBMISSION_FIELD);
          const posts: { key: string | null; body: unknown }[] = [];
          await withFetch(
            async (url, init) => {
              if (init?.method === 'GET') return answering(paired).impl(url, init);
              const headers = new Headers(init?.headers);
              expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
              expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
              expect(String(url)).toBe(endpoint + '/insurance-simulations');
              posts.push({
                key: headers.get('Idempotency-Key'),
                body: JSON.parse(String(init?.body)),
              });
              if (posts.length === 1) return answering({}, 504).impl(url, init);
              if (posts.length === 2) return answering({ status: 'UNVERIFIED' }).impl(url, init);
              return answering(
                boundReceipt(headers, 'sampleB', {
                  adapterBinding: saleBindings.sampleB,
                  ...(posts.length === 3 && { premiumMinor: fresh.premiumMinor }),
                }),
              ).impl(url, init);
            },
            async () => {
              expect(await submit(form)).toEqual({ kind: 'RETRY', confirmation });
              const retry = { kind: 'RETRY', confirmation: form.recoveryReference };
              form.set(NEW_SALE_STATUS_FIELD, form.recoveryReference);
              expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
              form.delete(SUBMISSION_FIELD);
              form.set('premiumMinor', '1');
              expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
              expect(posts).toHaveLength(1);
              form.delete('premiumMinor');
              expect(await submit(form)).toEqual({
                kind: 'UNVERIFIED',
                confirmation: form.recoveryReference,
              });
              expect(await submit(form)).toEqual(retry);
              expect(await submit(form)).toEqual({
                kind: 'SIMULATED',
                policyLookup: expect.any(String),
                sample: 'sampleB',
                window: both.window,
                offer: both.offers.sampleB,
              });
            },
          );
          const key = posts[0]?.key;
          expect(key).toMatch(/^[a-f0-9-]{36}$/);
          const body = {
            receipt: 'BOUND_V1',
            selection: {
              kind: 'REVIEWED',
              sample: 'sampleB',
              window: both.window,
              offer: both.offers.sampleB,
              adapterBinding: saleBindings.sampleB,
            },
          };
          const check = { key, body: { ...body, operation: 'NEW_SALE_STATUS' } };
          expect(posts).toEqual([{ key, body }, check, check, check]);
        });

        it('keeps status lookup-only across quote outages and rejects renewal tokens', async () => {
          const form = await confirmationForm();
          const confirmation = String(form.get(SUBMISSION_FIELD));
          const gateway = answering({}, 503);
          const retry = { kind: 'RETRY', confirmation };
          expect(await withFetch(gateway.impl, () => submit(form))).toEqual({
            ...retry,
            retryConfirmation: true,
          });
          form.delete(SUBMISSION_FIELD);
          form.set(NEW_SALE_STATUS_FIELD, confirmation);
          expect(await withFetch(gateway.impl, () => submit(form))).toEqual(retry);
          form.delete(NEW_SALE_STATUS_FIELD);
          form.set(RENEWAL_STATUS_FIELD, confirmation);
          expect(await withFetch(gateway.impl, () => submit(form))).toEqual({
            kind: 'UNAVAILABLE',
          });
          const renewalForm = await renewalConfirmation();
          renewalForm.set(NEW_SALE_STATUS_FIELD, String(renewalForm.get(SUBMISSION_FIELD)));
          renewalForm.delete(SUBMISSION_FIELD);
          expect(
            await withFetch(gateway.impl, () => submit(renewalForm, ASSET, renewal.id)),
          ).toEqual({ kind: 'UNAVAILABLE' });
          expect(gateway.urls).toEqual(
            Array(2).fill(endpoint + '/insurance-quotes?includeOverlap=true'),
          );
        });

        const staleSale = {
          code: 'BUSINESS_RULE_VIOLATION',
          message: 'Insurance offer changed or unavailable',
        };

        it('replaces a refused sale with scoped offers and only sends the newly confirmed terms', async () => {
          const obsolete = await selection();
          const form = await confirmationForm();
          const changedBinding = 'C'.repeat(43);
          const current = {
            ...repricedSale,
            saleBindings: { ...saleBindings, sampleB: changedBinding },
          };
          const calls: string[] = [];
          const posts: { key: string | null; body: unknown }[] = [];
          const gateway: typeof fetch = async (url, init) => {
            const headers = new Headers(init?.headers);
            expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
            expect(headers.get('X-Organization-Id')).toBe(manager.organizationId);
            calls.push(`${init?.method} ${String(url).slice(endpoint.length)}`);
            if (init?.method === 'GET')
              return answering(posts.length ? current : paired).impl(url, init);
            posts.push({
              key: headers.get('Idempotency-Key'),
              body: JSON.parse(String(init?.body)),
            });
            return (
              posts.length === 1 ? answering(staleSale, 422) : answering({ status: 'UNVERIFIED' })
            ).impl(url, init);
          };
          await withFetch(gateway, async () => {
            const refused = await submit(form);
            expect(calls).toEqual([
              'GET /insurance-quotes?includeOverlap=true',
              'POST /insurance-simulations',
              'GET /insurance-quotes?includeOverlap=true',
            ]);
            expect(refused).toEqual({
              kind: 'CHANGED',
              comparisonHref: expect.any(String),
              replacement: {
                kind: 'COMPARISON',
                quote: repriced,
                tokens: { sampleA: expect.any(String), sampleB: expect.any(String) },
                selections: { sampleA: opaqueSelection, sampleB: opaqueSelection },
                saleDrafts: { sampleA: sealedDraft, sampleB: sealedDraft },
              },
            });
            if (refused.kind !== 'CHANGED' || !refused.replacement?.tokens.sampleB)
              throw new Error('Missing replacement selection');
            const token = refused.replacement.tokens.sampleB;
            expect(token).not.toEqual(obsolete.get(BASELINE_FIELD));
            const visible = JSON.stringify(refused);
            for (const secret of [
              changedBinding,
              saleBindings.sampleB,
              form.recoveryReference,
              manager.accessToken,
            ])
              expect(visible).not.toContain(secret);
            expect(await submit(obsolete)).toMatchObject({ kind: 'CHANGED' });
            expect(await submit(form)).toMatchObject({ kind: 'CHANGED' });
            const freshForm = new FormData();
            freshForm.set(CSRF_FIELD, manager.csrfToken);
            freshForm.set(SUBMISSION_FIELD, token);
            expect(await submit(freshForm)).toEqual({ kind: 'UNAVAILABLE' });
            freshForm.delete(SUBMISSION_FIELD);
            freshForm.set(BASELINE_FIELD, token);
            async function rejectOutOfScope(): Promise<void> {
              const before = calls.length;
              jest.mocked(currentSession).mockResolvedValueOnce({
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              });
              expect(await submit(freshForm)).toEqual({ kind: 'UNAVAILABLE' });
              jest.mocked(currentSession).mockResolvedValueOnce(SESSION);
              expect(await submit(freshForm)).toEqual({ kind: 'UNAVAILABLE' });
              freshForm.set(CSRF_FIELD, 'wrong');
              expect(await submit(freshForm)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
              freshForm.set(CSRF_FIELD, manager.csrfToken);
              expect(calls).toHaveLength(before);
            }
            await rejectOutOfScope();
            const reviewed = await submit(freshForm);
            expect(reviewed).toMatchObject({
              kind: 'REVIEWED',
              sample: 'sampleB',
              offer: current.offers.sampleB,
            });
            if (
              reviewed.kind !== 'REVIEWED' ||
              !reviewed.confirmation ||
              !reviewed.recoveryReference
            )
              throw new Error('Missing fresh confirmation');
            expect(reviewed.confirmation).not.toBe(form.get(SUBMISSION_FIELD));
            expect(reviewed.recoveryReference).not.toBe(form.recoveryReference);
            expect(posts).toHaveLength(1);
            freshForm.delete(BASELINE_FIELD);
            freshForm.set(SUBMISSION_FIELD, reviewed.confirmation);
            await rejectOutOfScope();
            expect(await submit(freshForm)).toEqual({
              kind: 'UNVERIFIED',
              confirmation: reviewed.confirmation,
            });
            expect(posts).toHaveLength(2);
            expect(posts[1]?.key).not.toBe(posts[0]?.key);
            expect(posts[1]).toEqual({
              key: expect.any(String),
              body: {
                selection: {
                  kind: 'REVIEWED',
                  sample: 'sampleB',
                  window: current.window,
                  offer: current.offers.sampleB,
                  adapterBinding: changedBinding,
                },
                receipt: 'BOUND_V1',
              },
            });
          });
        });

        it('retires expired terms at UTC rollover and only signs the remaining offer', async () => {
          const form = await confirmationForm();
          const tomorrow = {
            ...comparison,
            window: {
              ...comparison.window,
              validFrom: '2027-01-12T00:00:00Z',
              validTo: '2028-01-12T00:00:00Z',
            },
          };
          const methods: (string | undefined)[] = [];
          const result = await withFetch(
            async (url, init) => {
              methods.push(init?.method);
              if (init?.method === 'GET')
                return answering(
                  methods.length === 1 ? paired : { ...tomorrow, saleBindings },
                ).impl(url, init);
              jest.setSystemTime(new Date('2027-01-11T00:00:00Z'));
              return answering(staleSale, 422).impl(url, init);
            },
            () => submit(form),
          );
          expect(methods).toEqual(['GET', 'POST', 'GET']);
          expect(result).toEqual({
            kind: 'CHANGED',
            comparisonHref: expect.any(String),
            replacement: {
              kind: 'COMPARISON',
              quote: tomorrow,
              tokens: { sampleA: expect.any(String) },
              selections: { sampleA: opaqueSelection },
            },
          });
        });

        it.each([403, 404, 503])(
          'withholds replacement terms after a scoped read returns %i',
          async (status) => {
            const form = await confirmationForm();
            const calls: (string | undefined)[] = [];
            const result = await withFetch(
              async (url, init) => {
                calls.push(init?.method);
                if (init?.method === 'POST') return answering(staleSale, 422).impl(url, init);
                return (
                  calls.length === 1 ? answering(paired) : answering(repricedSale, status)
                ).impl(url, init);
              },
              () => submit(form),
            );
            expect(calls).toEqual(['GET', 'POST', 'GET']);
            expectRecovery(result, 'UNAVAILABLE');
          },
        );

        it.each([
          [503, staleSale],
          [422, { ...staleSale, message: 'Insurance sale receipt unavailable' }],
          [422, { ...staleSale, code: 'INTERNAL_ERROR' }],
        ] as const)(
          'keeps status only after an uncertain dispatch (%i, %j) or a refused lookup',
          async (status, problem) => {
            const form = await confirmationForm();
            const methods: (string | undefined)[] = [];
            const gateway: typeof fetch = async (url, init) => {
              methods.push(init?.method);
              if (init?.method === 'GET') return answering(paired).impl(url, init);
              return (
                methods.length === 2 ? answering(problem, status) : answering(staleSale, 422)
              ).impl(url, init);
            };
            expect(await withFetch(gateway, () => submit(form))).toEqual({
              kind: 'RETRY',
              confirmation: form.get(SUBMISSION_FIELD),
            });
            expect(methods).toEqual(['GET', 'POST']);
            form.delete(SUBMISSION_FIELD);
            form.set(NEW_SALE_STATUS_FIELD, form.recoveryReference);
            expectRecovery(await withFetch(gateway, () => submit(form)), 'UNAVAILABLE');
            expect(methods).toEqual(['GET', 'POST', 'POST']);
          },
        );

        it('preserves the unverified confirmation for lookup and requires fresh review on a last-moment refusal', async () => {
          const confirm = async (reply: typeof fetch): Promise<InsuranceReviewState> => {
            const form = await confirmationForm();
            return withFetch(
              (url, init) => (init?.method === 'GET' ? answering(paired).impl : reply)(url, init),
              () => submit(form),
            );
          };
          expect(await confirm(answering({ status: 'UNVERIFIED' }).impl)).toEqual({
            kind: 'UNVERIFIED',
            confirmation: expect.any(String),
          });
          const refused = answering(
            { code: 'BUSINESS_RULE_VIOLATION', message: 'Insurance offer changed or unavailable' },
            422,
          );
          expectRecovery(await confirm(refused.impl), 'UNAVAILABLE');
        });
      });

      it.each([{ premiumMinor: '9223372036854775806' }, { deductibleMinor: '35001' }])(
        'requires explicit reconfirmation after restarting a one-rial change %j',
        async (change) => {
          const form = await selection();
          form.set('premiumMinor', '1');
          form.set('deductibleMinor', '2');
          form.set('sample', 'sampleA');
          const current = {
            ...paired,
            offers: { ...both.offers, sampleB: { ...selected, ...change } },
          };
          const methods: (string | undefined)[] = [];
          const posts: { key: string | null; body: unknown }[] = [];
          const gateway: typeof fetch = async (url, init) => {
            methods.push(init?.method);
            if (init?.method === 'GET') return answering(current).impl(url, init);
            posts.push({
              key: new Headers(init?.headers).get('Idempotency-Key'),
              body: JSON.parse(String(init?.body)),
            });
            return answering({ status: 'UNVERIFIED' }).impl(url, init);
          };
          const result = await withFetch(gateway, () => submit(form));
          expect(result).toEqual({
            kind: 'CHANGED',
            repricing: { sample: 'sampleB', original, fresh: { ...original, ...change } },
            restartToken: expect.any(String),
            restartSelection: expect.stringMatching(/^[\w-]{43}$/),
            restartDraft: sealedDraft,
            comparisonHref: expect.any(String),
          });
          if (result.kind !== 'CHANGED' || !result.restartToken) throw new Error('Missing restart');
          form.set(BASELINE_FIELD, result.restartToken);
          const reviewed = await withFetch(gateway, () => submit(form));
          expect(methods).toEqual(['GET', 'GET']);
          expect(reviewed).toMatchObject({
            kind: 'REVIEWED',
            sample: 'sampleB',
            offer: current.offers.sampleB,
          });
          if (reviewed.kind !== 'REVIEWED' || !reviewed.confirmation)
            throw new Error('Missing confirmation');
          form.delete(BASELINE_FIELD);
          form.set(SUBMISSION_FIELD, reviewed.confirmation);
          for (const attempt of [1, 2]) {
            expect(await withFetch(gateway, () => submit(form))).toEqual({
              kind: 'UNVERIFIED',
              confirmation: reviewed.confirmation,
            });
            expect(posts).toHaveLength(attempt);
          }
          expect(methods).toEqual(['GET', 'GET', 'GET', 'POST', 'GET', 'POST']);
          expect(posts[0]).toEqual({
            key: expect.any(String),
            body: {
              selection: {
                kind: 'REVIEWED',
                sample: 'sampleB',
                window: both.window,
                offer: current.offers.sampleB,
                adapterBinding: saleBindings.sampleB,
              },
              receipt: 'BOUND_V1',
            },
          });
          expect(posts[1]).toEqual(posts[0]);
        },
      );

      it('only reads on replay and drops prior prices when the organization or access changes', async () => {
        const form = await selection();
        const gateway = answering(repricedSale);
        const denied = answering(repricedSale, 403);
        const calls: RequestInit[] = [];
        await withFetch(
          async (url, init) => {
            calls.push(init ?? {});
            return (calls.length <= 2 ? gateway : denied).impl(url, init);
          },
          async () => {
            const first = await submit(form);
            const replay = () => submitInsuranceReview(ASSET, null, first, form);
            const second = await replay();
            for (const result of [first, second]) {
              if (result.kind !== 'CHANGED') throw new Error('Expected fresh selection');
              const { repricing, restartToken, restartSelection, restartDraft, ...recovery } =
                result;
              expect(restartDraft).toEqual(sealedDraft);
              expect(restartToken).toEqual(expect.any(String));
              expect(restartSelection).toEqual(expect.stringMatching(/^[\w-]{43}$/));
              expect(repricing).toEqual({
                sample: 'sampleB',
                original,
                fresh: { premiumMinor: '9223372036854775806', deductibleMinor: '35001' },
              });
              expectRecovery(recovery, 'CHANGED');
            }
            jest.mocked(currentSession).mockResolvedValueOnce({
              ...manager,
              organizationId: 'ORG_2',
              accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
            });
            expect(await replay()).toEqual({ kind: 'UNAVAILABLE' });
            expect(calls).toHaveLength(2);
            expect(await replay()).toEqual({ kind: 'UNAVAILABLE' });
          },
        );
        const url = `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`;
        expect(gateway.urls).toEqual([url, url]);
        expect(denied.urls).toEqual([url]);
        for (const call of calls) {
          expect(call).toMatchObject({ method: 'GET', cache: 'no-store' });
          expect(call.body).toBeUndefined();
        }
      });

      it('withholds both prices when the overlap changes alongside them', async () => {
        const form = await selection();
        const { impl } = answering({ ...repricedSale, coverageOverlap: true });
        expectRecovery(await withFetch(impl, () => submit(form)), 'CHANGED');
      });

      it('withholds even a valid new window after UTC midnight', async () => {
        const form = await selection();
        jest.setSystemTime(new Date('2027-01-11T00:00:00Z'));
        const window = {
          ...both.window,
          validFrom: '2027-01-12T00:00:00Z',
          validTo: '2028-01-12T00:00:00Z',
        };
        expectRecovery(
          await withFetch(answering({ ...repricedSale, window }).impl, () => submit(form)),
          'CHANGED',
        );
      });

      it('gives each expired offer a fresh new-policy URL without replaying the selection', async () => {
        const form = await selection();
        jest.setSystemTime(new Date('2027-01-11T00:00:00Z'));
        const { impl, urls } = answering(paired);
        const first = expectRecovery(await withFetch(impl, () => submit(form)), 'UNAVAILABLE');
        const second = expectRecovery(await withFetch(impl, () => submit(form)), 'UNAVAILABLE');
        expect(first.recompare).not.toBe(second.recompare);
        expect(urls).toHaveLength(2);
        const policies = { kind: 'OK' as const, data: [renewal] };
        expect(
          insuranceComparisonTarget(await pageParamsWithContext(manager, first), policies),
        ).toEqual({
          renewal: undefined,
          requireSelection: true,
        });
        const ambiguous = { ...first, recompare: ['one', 'two'] };
        expect(
          insuranceComparisonTarget(await pageParamsWithContext(manager, ambiguous), policies),
        ).toBeUndefined();
      });

      it.each([
        [200, comparison],
        [200, { ...both, source: 'LIVE' }],
        [403, both],
        [404, both],
        [503, both],
      ] as const)(
        'discloses nothing on unavailable, malformed or inaccessible offers (%i)',
        async (status, data) => {
          const form = await selection();
          const { impl, urls } = answering(data, status);
          const result = await withFetch(impl, () => submit(form));
          if (status === 403 || status === 404) expect(result).toEqual({ kind: 'UNAVAILABLE' });
          else expectRecovery(result, 'UNAVAILABLE');
          expect(urls).toHaveLength(1);
        },
      );

      it('rejects missing, wrong or ambiguous CSRF before contacting the gateway', async () => {
        const form = await selection();
        const { impl, urls } = answering(both);
        await withFetch(impl, async () => {
          for (const values of [[], ['wrong'], [manager.csrfToken, 'wrong']]) {
            form.delete(CSRF_FIELD);
            for (const value of values) form.append(CSRF_FIELD, value);
            expect(await submit(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
          }
        });
        expect(urls).toEqual([]);
      });

      async function restartForm(): Promise<FormData> {
        const form = await selection();
        const result = await withFetch(answering(repricedSale).impl, () => submit(form));
        if (result.kind !== 'CHANGED' || !result.restartToken) throw new Error('Missing restart');
        form.set(BASELINE_FIELD, result.restartToken);
        return form;
      }

      it('rechecks withdrawal, overlap and further repricing before issuing a new confirmation', async () => {
        const form = await restartForm();
        const methods: (string | undefined)[] = [];
        const check = (quote: unknown) =>
          withFetch(
            async (url, init) => {
              methods.push(init?.method);
              return answering(quote).impl(url, init);
            },
            () => submit(form),
          );
        expectRecovery(await check(comparison), 'UNAVAILABLE');
        expectRecovery(await check({ ...repricedSale, coverageOverlap: true }), 'CHANGED');
        expect(await check(paired)).toEqual({
          kind: 'CHANGED',
          repricing: { sample: 'sampleB', original: fresh, fresh: original },
          restartToken: expect.any(String),
          restartSelection: expect.stringMatching(/^[\w-]{43}$/),
          restartDraft: sealedDraft,
          comparisonHref: expect.any(String),
        });
        expect(methods).toEqual(['GET', 'GET', 'GET']);
      });

      it.each([false, true])(
        'rejects foreign assets, changed authority, tampering and ambiguous choices before any read (restart %s)',
        async (restart) => {
          const form = await (restart ? restartForm() : selection());
          const { impl, urls } = answering(both);
          await withFetch(impl, async () => {
            const wrongPurpose = new FormData();
            wrongPurpose.set(CSRF_FIELD, manager.csrfToken);
            wrongPurpose.set(SUBMISSION_FIELD, String(form.get(BASELINE_FIELD)));
            expect(await submit(wrongPurpose)).toEqual({ kind: 'UNAVAILABLE' });
            form.set(CSRF_FIELD, 'wrong');
            expect(await submit(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
            form.set(CSRF_FIELD, manager.csrfToken);
            expect(await submit(form, ASSET, renewal.id)).toEqual({ kind: 'UNAVAILABLE' });
            expect(await submit(form, 'AST_01J00000000000000000000001')).toEqual({
              kind: 'UNAVAILABLE',
            });
            for (const session of [
              SESSION,
              { ...manager, subject: 'USR_2' },
              {
                ...manager,
                organizationId: 'ORG_2',
                accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
              },
            ]) {
              jest.mocked(currentSession).mockResolvedValueOnce(session);
              expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
            }
            form.append(BASELINE_FIELD, 'forged');
            expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
            form.set(BASELINE_FIELD, 'forged');
            expect(await submit(form)).toEqual({ kind: 'UNAVAILABLE' });
          });
          expect(urls).toEqual([]);
        },
      );
    });

    it.each([
      ['2027-01-11T20:30:00Z', '2027-01-12T00:00:00Z', '2028-01-12T00:00:00Z'],
      ['2027-01-12T00:00:00Z', '2027-01-12T00:00:00Z', '2028-01-12T00:00:00Z'],
    ])(
      'binds the renewal window to expiry %s and sends only identifiers',
      async (expiry, validFrom, validTo) => {
        const data = { ...comparison, window: { ...comparison.window, validFrom, validTo } };
        const { impl, urls } = answering(data);
        expect(
          await withFetch(impl, () =>
            fetchInsuranceQuotes(SESSION, ASSET, { ...renewal, validTo: expiry }),
          ),
        ).toMatchObject({ kind: 'OK', data });
        expect(urls).toEqual([
          `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?renewalPolicyId=${renewal.id}&bindOwnership=true`,
        ]);
      },
    );

    it('discards a general comparison starting before policy expiry', async () => {
      const { impl } = answering(comparison);
      expect(
        await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET, renewal)),
      ).toMatchObject({ kind: 'MALFORMED' });
    });

    it.each([
      { renewalEligible: false },
      { renewalEligible: undefined },
      { renewalUnavailableReason: 'OVERLAP' as const },
      { renewalBlockingPolicyIds: ['INS-BLOCK'] },
      { renewalOpensAt: '2027-01-11T00:00:00Z' },
      { id: 'POL-PRIVATE' },
      { coverage: 'COMPREHENSIVE' },
      { status: 'CANCELLED' as const },
      { status: 'EXPIRED' as const },
      { validFrom: '2027-01-11T00:00:00Z' },
      { validTo: '2027-01-10T23:59:59.999Z' },
    ])('never queries a locally ineligible renewal %j', async (over) => {
      const { impl, urls } = answering(comparison);
      expect(
        await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET, { ...renewal, ...over })),
      ).toEqual({ kind: 'NOT_FOUND' });
      expect(urls).toEqual([]);
    });

    it.each([
      undefined,
      '',
      'invalid',
      '{"provinceId":"test","modules":["parts"]}',
      '{"provinceId":"test","modules":["insurance","insurance"]}',
    ])('skips requests without an explicit opt-in (%s)', async (profile) => {
      if (profile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
      else process.env.RASTA_PROVINCE_PROFILE = profile;
      const { impl, urls } = answering(comparison);
      // Province selection is cached per server bundle. Give each deployment its own cache.
      await jest.isolateModulesAsync(async () => {
        const records = await import('./asset-records');
        expect(
          await withFetch(impl, () => records.fetchInsuranceQuotes(SESSION, ASSET)),
        ).toBeUndefined();
        expect(
          await withFetch(impl, () => records.fetchInsuranceQuotes(SESSION, ASSET, renewal)),
        ).toBeUndefined();
        expect(
          await withFetch(impl, () => records.fetchInsurancePolicies(SESSION, ASSET)),
        ).toBeUndefined();
        expect(
          await records.recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_abcd', impl),
        ).toMatchObject({ kind: 'FORBIDDEN' });
      });
      expect(urls).toEqual([]);
    });

    it('rejects a new-sale warning on a renewal comparison', async () => {
      const { impl } = answering({ ...comparison, coverageOverlap: true });
      const adjacent = { ...renewal, validTo: comparison.window.validFrom };
      expect(
        await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET, adjacent)),
      ).toMatchObject({
        kind: 'MALFORMED',
      });
    });

    it('reads the new-sale warning with the asset comparison through the session gateway', async () => {
      const data = { ...comparison, coverageOverlap: true };
      const { impl, urls } = answering(data);
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
        kind: 'OK',
        data,
      });
      expect(urls).toEqual([
        `http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes?includeOverlap=true`,
      ]);
    });

    it.each([
      ['short', comparison.window.validFrom, '2027-01-11T01:00:00Z'],
      ['extended', comparison.window.validFrom, '2028-01-12T00:00:00Z'],
      ['shifted', '2027-01-11T05:00:00Z', '2028-01-11T05:00:00Z'],
      ['day after tomorrow', '2027-01-12T00:00:00Z', '2028-01-12T00:00:00Z'],
    ])('discards the entire response for a wrong term (%s)', async (_, validFrom, validTo) => {
      const { impl } = answering({
        ...comparison,
        window: { ...comparison.window, validFrom, validTo },
      });
      const result = await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET));
      expect(result).toMatchObject({ kind: 'MALFORMED' });
      expect(result).not.toHaveProperty('data');
    });

    it('checks tomorrow when the response arrives across UTC midnight', async () => {
      const { impl } = answering(comparison);
      const delayed: typeof fetch = (...args) => {
        jest.setSystemTime(new Date(comparison.window.validFrom));
        return impl(...args);
      };
      expect(await withFetch(delayed, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
        kind: 'MALFORMED',
      });
    });

    it('accepts a year rollover with exactly 365 days across a leap day', async () => {
      jest.setSystemTime(new Date('2027-12-31T23:59:59.999Z'));
      const payload = {
        ...comparison,
        window: {
          ...comparison.window,
          validFrom: '2028-01-01T00:00:00.000Z',
          validTo: '2028-12-31T00:00:00.000Z',
        },
      };
      const { impl } = answering(payload);
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toEqual({
        kind: 'OK',
        data: payload,
      });
    });

    it.each([
      { source: 'LIVE' },
      { policyNumber: 'private' },
      { coverageOverlap: 'true' },
      { coverageOverlap: { id: 'private' } },
    ])('refuses a response outside the fixture contract', async (extra) => {
      const { impl } = answering({ ...comparison, ...extra });
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
        kind: 'MALFORMED',
      });
    });

    it('preserves the service refusal', async () => {
      const { impl } = answering({}, 403);
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
        kind: 'FORBIDDEN',
      });
    });
  });

  const POLICY = {
    id: 'INS_1',
    assetId: ASSET,
    organizationId: 'ORG_1',
    policyNumber: 'POL-1',
    insurerName: 'بیمه ایران',
    coverage: 'THIRD_PARTY',
    premiumMinor: '120000000',
    insuredValueMinor: null,
    validFrom: '2026-09-30T20:30:00.000Z',
    validTo: '2027-09-30T20:30:00.000Z',
    status: 'ACTIVE',
    daysUntilExpiry: 362,
    documentId: 'DOC_SECRET',
  };

  describe('incident policy and claim evidence', () => {
    const expired = { ...POLICY, id: 'INS-OLD', status: 'EXPIRED' };
    const coveragePeriod = { validFrom: expired.validFrom, validTo: expired.validTo };
    const renewalPeriod = {
      validFrom: '2027-09-30T20:30:00.001Z',
      validTo: '2028-09-30T20:30:00.000Z',
    };
    const renewal = { ...POLICY, id: 'INS-NEW', ...renewalPeriod };
    const other = { ...POLICY, id: 'INS-OTHER', policyNumber: 'POL-2' };
    const claim = {
      id: 'CLM-ONE',
      assetId: ASSET,
      policyId: expired.id,
      incidentAt: expired.validFrom,
      status: 'SUBMITTED',
      description: 'private description',
      claimedAmountMinor: '123456789',
    };
    const document = {
      id: 'CLD-ONE',
      documentId: 'private document',
      state: 'ATTACHED',
      documentRemovedAt: null,
    };
    const removed = {
      id: 'CLD-TWO',
      documentId: 'removed document',
      state: 'DOCUMENT_REMOVED',
      documentRemovedAt: expired.validTo,
    };
    const manager = { ...SESSION, accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']) };

    async function history(rows = [other, expired], session = SESSION) {
      const read = await withFetch(answering(rows).impl, () =>
        fetchInsurancePolicies(session, ASSET),
      );
      if (read?.kind !== 'OK') throw new Error('expected policy history');
      return read.data;
    }

    describe('claim filing document selection', () => {
      const root = `http://gateway.test:3000/v1/assets/${ASSET}`;
      const claims = root + '/insurance-claims';
      const asset = { id: ASSET, organizationId: manager.organizationId, status: 'ACTIVE' };
      const report = {
        id: 'ADR-REPORT',
        documentId: 'DOC-REPORT',
        kind: 'OTHER',
        title: 'گزارش حادثه',
        issuedAt: null,
        expiresAt: null,
      };
      const photo = { ...report, id: 'ADR-PHOTO', documentId: 'DOC-PHOTO', title: 'تصویر خسارت' };
      const dossier = { asset, documents: [report, photo] };
      const incident = {
        description: 'شرح حادثه\nآسیب به بدنهٔ خودرو',
        claimNumber: 'TEST-123',
        claimedAmountMinor: '9007199254740993',
      };

      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2027-10-02T00:00:00Z') });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      async function filingForm() {
        const policies = await history([expired], manager);
        const read = await withFetch(
          (url) => answering(String(url) === root + '/dossier' ? dossier : []).impl(url),
          () => fetchInsuranceClaims(manager, ASSET, policies, undefined, dossier.documents),
        );
        const [first, second] = read?.filingDocuments ?? [];
        if (!first || !second) throw new Error('expected two verified dossier choices');
        const submissionId = mintSubmissionId(manager);
        const draft = {
          ...incident,
          baseline: sealClaimBaseline(manager, { assetId: ASSET, claimAnchor: null, submissionId }),
          selection: policyHistoryAnchor(manager, ASSET, expired.id),
          incidentAt: '2026-10-01T00:00',
        };
        const form = new FormData();
        form.set(CSRF_FIELD, manager.csrfToken);
        form.set(SUBMISSION_FIELD, submissionId);
        for (const [name, value] of Object.entries(draft)) form.set(name, value);
        form.set('description', draft.description.replace('\n', '\r\n'));
        return { form, draft, submissionId, first: first.value, second: second.value };
      }

      function submit(form: FormData, gateway: typeof fetch) {
        jest.mocked(currentSession).mockResolvedValueOnce(manager);
        return withFetch(gateway, () => submitClaimRecord(ASSET, null, IDLE_RECORD_FORM, form));
      }

      it('keeps the incident draft but rejects every repeated choice before either write', async () => {
        const { form, draft, first, second } = await filingForm();
        const gateway = answering(null);
        for (const choices of [
          [first, second],
          [first, first],
          [first, ''],
          ['', second],
          ['', ''],
        ]) {
          form.delete('claimDocument');
          for (const choice of choices) form.append('claimDocument', choice);
          const values = recordClaimFormValues(form);
          expect(values).toEqual({ ...draft, claimDocument: '' });
          expect(parseClaimForm(values, null)).toEqual({
            ok: false,
            fieldErrors: { claimDocument: expect.any(String) },
          });
          expect(await submit(form, gateway.impl)).toEqual({
            kind: 'REFUSED',
            reason: 'SUBMISSION',
          });
        }
        expect(gateway.urls).toEqual([]);
      });

      it('allows omission or a single blank but never echoes or drops a raw document ID', async () => {
        const { form, draft } = await filingForm();
        expect(recordClaimFormValues(form)).toEqual(draft);
        form.set('claimDocument', '');
        expect(recordClaimFormValues(form)).toEqual(draft);
        expect(parseClaimForm(recordClaimFormValues(form), null).ok).toBe(true);
        form.set('claimDocument', photo.documentId);
        const gateway = answering(null);
        expect(await submit(form, gateway.impl)).toMatchObject({
          kind: 'INVALID',
          values: { ...draft, claimDocument: '' },
          fieldErrors: { claimDocument: expect.any(String) },
        });
        expect(gateway.urls).toEqual([]);
      });

      it.each([
        ['missing', [report], 'NOT_FOUND'],
        ['relinked', [report, { ...photo, id: 'ADR-REPLACED' }], 'NOT_FOUND'],
        ['unverified', [report, { ...photo, verified: false }], 'INVALID'],
        ['cross-asset', [report, { ...photo, assetId: 'AST-OTHER' }], 'INVALID'],
        ['cross-tenant', [report, { ...photo, organizationId: 'ORG_2' }], 'INVALID'],
      ] as const)('stops at the dossier read for a %s selection', async (_, documents, kind) => {
        const { form, second } = await filingForm();
        form.set('claimDocument', second);
        const requests: string[] = [];
        const result = await submit(form, (url, init) => {
          requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
          return answering({ asset, documents }).impl(url);
        });
        expect(result).toMatchObject({ kind });
        expect(requests).toEqual([`GET ${root}/dossier`]);
      });

      it('files once and attaches only the chosen verified document once with a separate key', async () => {
        const { form, second, submissionId } = await filingForm();
        form.set('claimDocument', second);
        const body = { ...incident, policyId: expired.id, incidentAt: expired.validFrom };
        const receipt = {
          ...claim,
          ...body,
          submittedBy: manager.subject,
          approvedAmountMinor: null,
          decidedAt: null,
          decidedBy: null,
          decisionNotes: null,
          settledAt: null,
          settlementReference: null,
          createdAt: claim.incidentAt,
          updatedAt: claim.incidentAt,
        };
        const attachment = {
          ...document,
          documentId: photo.documentId,
          attachedBy: manager.subject,
          attachedAt: claim.incidentAt,
        };
        const writes: { url: string; method: string; key: string | null; body: unknown }[] = [];
        await expect(
          submit(form, (url, init) => {
            const path = String(url);
            const method = init?.method ?? 'GET';
            if (method === 'GET') {
              if (path === root + '/dossier') return answering(dossier).impl(url);
              if (path === root + '/insurance-policies') return answering([expired]).impl(url);
              if (path === claims) return answering([claim]).impl(url);
              if (path === claims + '/' + claim.id)
                return answering({ ...receipt, documents: [] }).impl(url);
              throw new Error('unexpected claim read');
            }
            writes.push({
              url: path,
              method,
              key: new Headers(init?.headers).get('Idempotency-Key'),
              body: JSON.parse(String(init?.body)),
            });
            return answering(path === claims ? receipt : attachment, 201).impl(url);
          }),
        ).rejects.toThrow('NEXT_REDIRECT');
        expect(writes).toEqual([
          { url: claims, method: 'POST', key: submissionId, body },
          {
            url: `${claims}/${claim.id}/documents`,
            method: 'POST',
            key: expect.any(String),
            body: { documentId: photo.documentId },
          },
        ]);
        expect(writes[1]?.key).not.toBe(submissionId);
      });
    });

    it('matches only the recorded expired policy, including both endpoints to the millisecond', async () => {
      const policies = await history();
      const incidents = [
        new Date(Date.parse(expired.validFrom) - 1).toISOString(),
        expired.validFrom,
        expired.validTo,
        new Date(Date.parse(expired.validTo) + 1).toISOString(),
      ];
      const list = answering(
        incidents.map((incidentAt, i) => ({ ...claim, id: `CLM-${i}`, incidentAt })),
      );
      const result = await withFetch(list.impl, () =>
        fetchInsuranceClaims(SESSION, ASSET, policies, claim.id),
      );
      expect(list.urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/insurance-claims`]);
      if (result?.kind !== 'OK') throw new Error('expected claim list');
      expect(result.data.map((row) => row.policy?.number)).toEqual([
        undefined,
        'POL-1',
        'POL-1',
        undefined,
      ]);
      expect(result.data[1]?.policy?.href).toContain(
        `policyFocus=${policies[1]?.historyAnchor}&ctx=`,
      );
      expect(result.data[1]?.canStartReview).toBe(false);
      expect(result.data[0]?.evidenceHref).toBeNull();
    });

    it('never substitutes an overlapping policy or links a cancelled or differently scoped record', async () => {
      const policies = await history();
      for (const rows of [
        await history([other]),
        await history([{ ...expired, status: 'CANCELLED' }]),
        await history([{ ...expired, validTo: expired.validFrom }]),
        policies.map((row) => ({
          ...row,
          historyAnchor: policyHistoryAnchor(SESSION, 'AST-OTHER', row.id),
        })),
      ]) {
        expect(
          await withFetch(answering([claim]).impl, () =>
            fetchInsuranceClaims(SESSION, ASSET, rows, undefined),
          ),
        ).toMatchObject({
          kind: 'OK',
          data: [{ policy: null, canStartReview: false, evidenceHref: null }],
        });
      }
    });

    it.each(
      [
        [{ ...claim, assetId: 'AST-OTHER' }],
        [{ ...claim, organizationId: 'ORG-OTHER' }],
        [claim, claim],
      ].map((rows) => ({ rows })),
    )('rejects foreign or ambiguous lists %#', async ({ rows }) => {
      const policies = await history();
      expect(
        await withFetch(answering(rows).impl, () =>
          fetchInsuranceClaims(SESSION, ASSET, policies, undefined),
        ),
      ).toMatchObject({ kind: 'MALFORMED' });
    });

    it('keeps list denial separate from an empty list', async () => {
      const policies = await history();
      expect(
        await withFetch(answering([], 403).impl, () =>
          fetchInsuranceClaims(SESSION, ASSET, policies, undefined),
        ),
      ).toEqual({ kind: 'FORBIDDEN' });
    });

    async function selected(extra: Record<string, unknown>, status = 200) {
      const policies = await history([renewal, expired], manager);
      const list = answering([claim, { ...claim, id: 'CLM-TWO', status: 'UNDER_REVIEW' }]);
      const read = (focus?: string) => fetchInsuranceClaims(manager, ASSET, policies, focus);
      const first = await withFetch(list.impl, () => read());
      if (first?.kind !== 'OK' || !first.data[0]) throw new Error('expected claim');
      const { anchor, evidenceHref } = first.data[0];
      expect(evidenceHref).toContain(`claimFocus=${anchor}&ctx=`);
      const detail = answering({ ...claim, coveragePeriod, ...extra }, status);
      const result = await withFetch(
        (url, init) =>
          String(url).endsWith('/insurance-claims') ? list.impl(url, init) : detail.impl(url, init),
        () => read(anchor),
      );
      expect(detail.urls).toEqual([
        `http://gateway.test:3000/v1/assets/${ASSET}/insurance-claims/${claim.id}`,
      ]);
      if (result?.kind !== 'OK') throw new Error('expected claim list');
      expect(result.data[0]).toEqual({
        anchor,
        evidenceHref,
        incidentAt: claim.incidentAt,
        status: claim.status,
        policy: { number: expired.policyNumber, href: expect.stringContaining('policyFocus=') },
        canStartReview: true,
        evidence: expect.any(Object),
      });
      expect(JSON.stringify(result.data)).not.toMatch(
        /CLM-ONE|CLD-ONE|INS-OLD|INS-NEW|claimedAmountMinor|"123456789"|private description|private document|removed document/,
      );
      expect(result.data[1]?.canStartReview).toBe(false);
      return result.data[0];
    }

    it('keeps the original term after renewal and exposes only dates and counts', async () => {
      const row = await selected({
        coveragePeriod: { ...coveragePeriod, validFrom: '2026-10-01T00:00:00+03:30' },
        documents: [document, removed],
      });
      expect(row?.canStartReview).toBe(true);
      expect(row?.evidence).toEqual({
        kind: 'OK',
        data: { coveragePeriod, attached: 1, removed: 1 },
      });
    });

    it('distinguishes confirmed empty documents from denied detail', async () => {
      expect((await selected({ documents: [] }))?.evidence).toEqual({
        kind: 'OK',
        data: { coveragePeriod, attached: 0, removed: 0 },
      });
      expect((await selected({ documents: [] }, 403))?.evidence).toEqual({ kind: 'FORBIDDEN' });
    });

    it.each([
      undefined,
      null,
      renewalPeriod,
      { ...coveragePeriod, validFrom: '2026-09-30T20:29:59.999Z' },
      { ...coveragePeriod, validTo: '2027-09-30T20:30:00.001Z' },
      { ...coveragePeriod, validTo: '2027-09-30T20:30:00.0001Z' },
      { ...coveragePeriod, validFrom: '2026-09-30T20:30:00' },
      { ...coveragePeriod, organizationId: 'ORG-OTHER' },
      { ...coveragePeriod, policyId: renewal.id },
    ])('withholds all evidence for an unconfirmed coverage period %#', async (period) => {
      const row = await selected({ coveragePeriod: period, documents: [document] });
      expect(row?.evidence).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
    });

    it.each([
      {},
      { documents: [{ ...document, state: 'UNKNOWN' }] },
      { documents: [document, document] },
      { documents: [{ ...removed, documentRemovedAt: null }] },
      { documents: [{ ...document, organizationId: 'ORG-OTHER' }] },
      { documents: [{ ...document, claimId: 'CLM-TWO' }] },
      { documents: [], organizationId: 'ORG-OTHER' },
      { documents: [], assetId: 'AST-OTHER' },
      { documents: [], id: 'CLM-TWO' },
      { documents: [], status: 'SETTLED' },
      { documents: [], policyId: other.id },
      { documents: [], incidentAt: expired.validTo },
    ])('treats stale, foreign or unknown evidence as unavailable %#', async (extra) => {
      expect((await selected(extra))?.evidence).toMatchObject({ kind: 'MALFORMED' });
    });
  });

  function expectVerificationUrl(
    input: string,
    manager: WebSession,
    policies: readonly Omit<
      typeof POLICY,
      'assetId' | 'organizationId' | 'documentId' | 'daysUntilExpiry'
    >[],
  ): void {
    const { searchParams } = new URL(input);
    const checkId = searchParams.get('checkId');
    expect(checkId).toMatch(/^[a-f0-9-]{36}$/);
    const digest = (fields: readonly unknown[]): string =>
      createHmac('sha256', manager.accessToken).update(JSON.stringify(fields)).digest('base64url');
    const checks = policies.map((policy) => {
      const snapshot = digest([
        'rasta:insurance-policy:v1',
        manager.organizationId,
        ASSET,
        policy.id,
        policy.status,
        policy.policyNumber,
        policy.insurerName,
        policy.coverage,
        policy.validFrom,
        policy.validTo,
        policy.premiumMinor,
        policy.insuredValueMinor,
      ]);
      return digest(['rasta:insurance-verification:v1', checkId, snapshot]);
    });
    expect(input).toBe(
      `http://gateway.test:3000/v1/assets/${ASSET}/insurance-policies?checkId=${checkId}&verificationChecks=${checks.join('.')}`,
    );
  }

  describe('fixture status refresh', () => {
    const manager = { ...SESSION, accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']) };
    const outage = { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' };
    const row = { ...POLICY, id: 'INS-ONE', verification: outage };
    const match = { ...row, verification: { ...outage, result: 'MATCH' } };
    const second = { ...row, id: 'INS-TWO' };
    const third = { ...row, id: 'INS-THREE' };

    async function batchSelection(): Promise<{ policyId: string; token: string }[]> {
      jest.mocked(currentSession).mockResolvedValue(manager);
      const initial = await withFetch(answering([row, second, third]).impl, () =>
        fetchInsurancePolicies(manager, ASSET),
      );
      if (initial?.kind !== 'OK') throw new Error('expected policy list');
      return initial.data.map(({ id, verificationRefresh }) => ({
        policyId: id,
        token: verificationRefresh!.token,
      }));
    }

    it('returns only selected, unchanged fixture verdicts from one authenticated GET', async () => {
      const targets = await batchSelection();
      const get = jest.fn(
        answering([
          second,
          { ...match, id: third.id, policyNumber: 'changed' },
          { ...match, id: 'INS-FOUR' },
          match,
        ]).impl,
      );
      expect(await withFetch(get, () => submitPolicyVerifications(ASSET, targets, csrf()))).toEqual(
        {
          kind: 'RESULTS',
          checks: [
            {
              policyId: second.id,
              state: {
                kind: 'CHECKED',
                result: 'UNAVAILABLE',
                message: 'اطلاعات نمونه در دسترس نیست.',
              },
            },
            {
              policyId: row.id,
              state: {
                kind: 'CHECKED',
                result: 'MATCH',
                message: 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
              },
            },
          ],
        },
      );
      expect(get).toHaveBeenCalledTimes(1);
      const [url, init] = get.mock.calls[0]!;
      expectVerificationUrl(String(url), manager, [row, second, third]);
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
    });

    it.each([
      [403, [match, second]],
      [503, []],
      [200, [match, { ...second, assetId: 'AST_OTHER' }]],
      [200, [match, { ...second, organizationId: 'ORG_2' }]],
      [200, [match, second, second]],
    ] as const)(
      'withholds the batch on denial, outage or inconsistent scope %#',
      async (status, body) => {
        const targets = await batchSelection();
        const { impl, urls } = answering(body, status);
        expect(
          await withFetch(impl, () => submitPolicyVerifications(ASSET, targets, csrf())),
        ).toEqual({ kind: 'UNAVAILABLE' });
        expect(urls).toHaveLength(1);
      },
    );

    it('validates the entire bounded selection, CSRF, reviewer and tenant before reading', async () => {
      const targets = await batchSelection();
      const first = targets[0]!;
      const last = targets[2]!;
      const { impl, urls } = answering([match, second]);
      await withFetch(impl, async () => {
        const denied = { kind: 'UNAVAILABLE' };
        for (const invalid of [
          [],
          Array.from({ length: MAX_VERIFICATION_SELECTIONS + 1 }, () => first),
          [first, first],
          [first, { ...last, policyId: second.id }],
          [first, { ...last, token: last.token + 'x' }],
        ])
          expect(await submitPolicyVerifications(ASSET, invalid, csrf())).toEqual(denied);
        expect(
          await submitPolicyVerifications('AST_01J00000000000000000000001', targets, csrf()),
        ).toEqual(denied);
        const write = csrf();
        write.set(SUBMISSION_FIELD, 'confirmation');
        expect(await submitPolicyVerifications(ASSET, targets, write)).toEqual(denied);
        expect(await submitPolicyVerifications(ASSET, targets, new FormData())).toEqual({
          kind: 'REFUSED',
          reason: 'CSRF',
        });
        for (const session of [
          SESSION,
          { ...manager, subject: 'USR_2' },
          {
            ...manager,
            organizationId: 'ORG_2',
            accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValue(session);
          expect(await submitPolicyVerifications(ASSET, targets, csrf())).toEqual(denied);
        }
      });
      expect(urls).toEqual([]);
    });

    async function selection(): Promise<string> {
      jest.mocked(currentSession).mockResolvedValue(manager);
      const initial = await withFetch(answering([row, { ...match, id: 'INS-TWO' }]).impl, () =>
        fetchInsurancePolicies(manager, ASSET),
      );
      if (initial?.kind !== 'OK') throw new Error('expected policy list');
      expect(initial.data[1]?.verificationRefresh).toBeUndefined();
      const token = initial.data[0]?.verificationRefresh?.token;
      if (!token) throw new Error('expected fixture refresh');
      return token;
    }

    function csrf(): FormData {
      const form = new FormData();
      form.set(CSRF_FIELD, SESSION.csrfToken);
      return form;
    }

    const issued = {
      source: 'OFFLINE',
      assetId: ASSET,
      policyId: row.id,
      status: 'ISSUED',
      verified: true,
      simulated: false,
    };

    it('rechecks a saved mismatch without issuance against the same owner with fresh challenges', async () => {
      jest.mocked(currentSession).mockResolvedValue(manager);
      const scope = 'IDENTITY_AND_PERIOD';
      const mismatch = {
        ...row,
        verification: { ...outage, scope, result: 'MISMATCH', mismatchedFields: ['validTo'] },
      };
      const initial = await withFetch(answering([mismatch]).impl, () =>
        fetchInsurancePolicies(manager, ASSET),
      );
      if (initial?.kind !== 'OK') throw new Error('expected policy list');
      const saved = initial.data[0];
      const token = saved?.verificationRefresh?.token;
      if (!token) throw new Error('expected mismatch refresh');
      expect(saved).not.toHaveProperty('issuance');
      const corrected = { ...row, verification: { ...match.verification, scope } };
      const challenges = new Set<string | null>();
      for (const [record, expected] of [
        [
          mismatch,
          {
            kind: 'CHECKED',
            result: 'MISMATCH',
            scope,
            message: expect.stringContaining('مغایرت'),
          },
        ],
        [{ ...corrected, organizationId: 'ORG_2' }, { kind: 'UNAVAILABLE' }],
        [
          corrected,
          { kind: 'CHECKED', result: 'MATCH', scope, message: expect.stringContaining('مطابقت') },
        ],
      ] as const) {
        const get = jest.fn(answering([record]).impl);
        const result = await withFetch(get, () =>
          submitPolicyVerification(ASSET, row.id, token, csrf()),
        );
        expect(result).toStrictEqual(expected);
        expect(get).toHaveBeenCalledTimes(1);
        const [url, init] = get.mock.calls[0]!;
        expectVerificationUrl(String(url), manager, [row]);
        challenges.add(new URL(String(url)).searchParams.get('checkId'));
        expect(init?.method ?? 'GET').toBe('GET');
        expect(init?.body).toBeUndefined();
      }
      expect(challenges.size).toBe(3);
    });

    it('rechecks issuance even after a fixture match and returns only the new verdicts', async () => {
      jest.mocked(currentSession).mockResolvedValue(manager);
      const initial = await withFetch(answering([{ ...match, issuance: issued }]).impl, () =>
        fetchInsurancePolicies(manager, ASSET),
      );
      if (initial?.kind !== 'OK') throw new Error('expected policy list');
      const first = initial.data[0];
      const token = first?.verificationRefresh?.token;
      if (!token) throw new Error('expected issuance refresh');
      expect(first).toMatchObject({
        issuance: 'ISSUED',
        premiumMinor: POLICY.premiumMinor,
        status: POLICY.status,
        verification: match.verification,
      });
      const fresh = answering([{ ...match, issuance: { ...issued, status: 'REVOKED' } }]);
      expect(
        await withFetch(fresh.impl, () => submitPolicyVerification(ASSET, row.id, token, csrf())),
      ).toEqual({
        kind: 'CHECKED',
        issuance: 'REVOKED',
        result: 'MATCH',
        message: 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
      });
      expect(fresh.urls).toHaveLength(1);
      expect(
        await withFetch(
          answering([{ ...match, issuance: issued, verification: undefined }]).impl,
          () => submitPolicyVerification(ASSET, row.id, token, csrf()),
        ),
      ).toEqual({ kind: 'UNAVAILABLE' });
    });

    it.each([
      null,
      { source: 'OFFLINE', status: 'UNAVAILABLE' },
      { ...issued, simulated: true },
      { ...issued, verified: false },
      { ...issued, policyId: second.id },
      { ...issued, assetId: 'AST-OTHER' },
      { ...issued, beneficiaryUserId: 'PRIVATE' },
      { ...issued, organizationId: 'ORG_2' },
      { source: 'SIMULATED', status: 'CONFIRMED', receiptId: 'PRIVATE' },
    ])(
      'treats unrelated or unconfirmed evidence as unavailable on display and refresh %#',
      async (issuance) => {
        jest.mocked(currentSession).mockResolvedValue(manager);
        const { impl } = answering([{ ...match, issuance }]);
        const list = await withFetch(impl, () => fetchInsurancePolicies(manager, ASSET));
        if (list?.kind !== 'OK') throw new Error('expected policy list');
        const first = list.data[0];
        const token = first?.verificationRefresh?.token;
        if (!token) throw new Error('expected issuance refresh');
        expect(first.issuance).toBe('UNAVAILABLE');
        expect(JSON.stringify(first)).not.toContain('PRIVATE');
        const checked = await withFetch(impl, () =>
          submitPolicyVerification(ASSET, row.id, token, csrf()),
        );
        expect(checked).toMatchObject({
          kind: 'CHECKED',
          issuance: 'UNAVAILABLE',
          result: 'MATCH',
        });
        expect(JSON.stringify(checked)).not.toContain('PRIVATE');
      },
    );

    it('withholds issuance and refresh controls without an authorized comparison', async () => {
      for (const [session, policy] of [
        [SESSION, match],
        [manager, POLICY],
      ] as const) {
        const { impl } = answering([{ ...policy, id: row.id, issuance: issued }]);
        const list = await withFetch(impl, () => fetchInsurancePolicies(session, ASSET));
        if (list?.kind !== 'OK') throw new Error('expected policy list');
        expect(list.data[0]).not.toHaveProperty('issuance');
        expect(list.data[0]).not.toHaveProperty('verificationRefresh');
      }
    });

    it('binds each batch verdict to the selected policy even when the response is reordered', async () => {
      const targets = await batchSelection();
      const { impl } = answering([
        { ...second, issuance: issued },
        { ...row, issuance: issued },
        { ...third, issuance: { ...issued, status: 'REVOKED', policyId: third.id } },
      ]);
      expect(
        await withFetch(impl, () => submitPolicyVerifications(ASSET, targets, csrf())),
      ).toMatchObject({
        kind: 'RESULTS',
        checks: [
          { policyId: second.id, state: { issuance: 'UNAVAILABLE' } },
          { policyId: row.id, state: { issuance: 'ISSUED' } },
          { policyId: third.id, state: { issuance: 'REVOKED' } },
        ],
      });
    });

    it.each([{ organizationId: 'ORG_2' }, { assetId: 'AST-OTHER' }])(
      'rejects conflicting scope before exposing the list or issuing a selection %#',
      async (scope) => {
        const { impl } = answering([{ ...row, ...scope }]);
        expect(await withFetch(impl, () => fetchInsurancePolicies(manager, ASSET))).toMatchObject({
          kind: 'MALFORMED',
        });
      },
    );

    it.each([
      [match.verification, 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.'],
      [
        { ...outage, result: 'MISMATCH', mismatchedFields: ['coverage'] },
        'مغایرت با نمونه در نوع پوشش',
      ],
      [outage, 'اطلاعات نمونه در دسترس نیست.'],
    ] as const)(
      'reads only the selected fixture status after outage (%j)',
      async (verification, message) => {
        const token = await selection();
        const { impl, urls } = answering([
          { ...row, id: 'INS-TWO' },
          { ...row, verification },
        ]);
        const get = jest.fn(impl);
        await withFetch(get, async () => {
          for (const attempt of [1, 2]) {
            expect(await submitPolicyVerification(ASSET, row.id, token, csrf())).toEqual({
              kind: 'CHECKED',
              result: verification.result,
              message,
            });
            expect(get).toHaveBeenCalledTimes(attempt);
          }
        });
        for (const [url, init] of get.mock.calls) {
          expectVerificationUrl(String(url), manager, [row]);
          expect(init?.method ?? 'GET').toBe('GET');
          expect(init?.body).toBeUndefined();
          const headers = new Headers(init?.headers);
          expect(headers.get('Authorization')).toBe(`Bearer ${manager.accessToken}`);
          expect(headers.has('Idempotency-Key')).toBe(false);
        }
        expect(urls).toHaveLength(2);
        expect(
          new Set(urls.map((url) => new URL(url).searchParams.get('verificationChecks'))).size,
        ).toBe(2);
      },
    );

    it.each([
      [
        'IDENTITY_ONLY',
        'MATCH',
        undefined,
        'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند. تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.',
      ],
      [
        'IDENTITY_AND_PERIOD',
        'MATCH',
        undefined,
        'شمارهٔ بیمه‌نامه، بیمه‌گر، نوع پوشش و تاریخ‌های شروع و پایان اعتبار با نمونه مطابقت دارند.',
      ],
      [
        'IDENTITY_ONLY',
        'MISMATCH',
        ['coverage'],
        'مغایرت با نمونه در نوع پوشش. تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.',
      ],
      [
        'IDENTITY_AND_PERIOD',
        'MISMATCH',
        ['validTo'],
        'مغایرت با نمونه در تاریخ پایان اعتبار. تاریخ‌های شروع و پایان اعتبار نیز بررسی شده‌اند.',
      ],
    ] as const)(
      'returns only the selected %s %s comparison on refresh',
      async (scope, result, mismatchedFields, message) => {
        const token = await selection();
        const verification = { ...outage, scope, result, mismatchedFields };
        const { impl } = answering([{ ...row, verification }]);
        expect(
          await withFetch(impl, () => submitPolicyVerification(ASSET, row.id, token, csrf())),
        ).toStrictEqual({
          kind: 'CHECKED',
          result,
          scope,
          message,
        });
      },
    );

    it('reads a changed fixture after a match but withholds a now-expired signed policy', async () => {
      const token = await selection();
      const check = () => submitPolicyVerification(ASSET, row.id, token, csrf());
      expect(await withFetch(answering([match]).impl, check)).toMatchObject({
        kind: 'CHECKED',
        result: 'MATCH',
      });

      const changed = {
        ...row,
        verification: { ...outage, result: 'MISMATCH', mismatchedFields: ['validTo'] },
        issuance: { ...issued, simulated: true },
      };
      expect(await withFetch(answering([changed]).impl, check)).toEqual({
        kind: 'CHECKED',
        result: 'MISMATCH',
        message: 'مغایرت با نمونه در تاریخ پایان اعتبار',
        issuance: 'UNAVAILABLE',
      });
      const expired = { ...match, status: 'EXPIRED', issuance: issued };
      expect(await withFetch(answering([expired]).impl, check)).toEqual({ kind: 'UNAVAILABLE' });
      for (const terms of [{ premiumMinor: '120000001' }, { insuredValueMinor: '0' }]) {
        expect(
          await withFetch(answering([{ ...match, ...terms, issuance: issued }]).impl, check),
        ).toEqual({
          kind: 'UNAVAILABLE',
        });
      }
    });

    it('rejects stale targets, write fields, invalid CSRF and lost role or tenant before reading', async () => {
      const token = await selection();
      const { impl, urls } = answering([match]);
      await withFetch(impl, async () => {
        const check = (form = csrf()) => submitPolicyVerification(ASSET, row.id, token, form);
        const unavailable = { kind: 'UNAVAILABLE' };
        expect(
          await submitPolicyVerification('AST_01J00000000000000000000001', row.id, token, csrf()),
        ).toEqual(unavailable);
        expect(await submitPolicyVerification(ASSET, 'INS-TWO', token, csrf())).toEqual(
          unavailable,
        );
        expect(await submitPolicyVerification(ASSET, row.id, token + 'x', csrf())).toEqual(
          unavailable,
        );
        const mixed = csrf();
        mixed.set(SUBMISSION_FIELD, 'confirmation');
        expect(await check(mixed)).toEqual(unavailable);
        const duplicate = csrf();
        duplicate.append(CSRF_FIELD, SESSION.csrfToken);
        const wrong = csrf();
        wrong.set(CSRF_FIELD, 'wrong');
        for (const form of [new FormData(), duplicate, wrong])
          expect(await check(form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
        for (const session of [
          SESSION,
          { ...manager, subject: 'USR_2' },
          {
            ...manager,
            organizationId: 'ORG_2',
            accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValue(session);
          expect(await check()).toEqual(unavailable);
        }
      });
      expect(urls).toEqual([]);
    });

    it.each([
      [403, [match]],
      [200, []],
      [200, [match, match]],
      [200, [{ ...POLICY, id: row.id }]],
      [200, [{ ...match, organizationId: 'ORG_2' }]],
      [200, [{ ...match, assetId: 'AST_OTHER' }]],
      [200, [{ ...match, policyNumber: 'different' }]],
      [200, [{ ...match, validTo: '2027-10-30T20:30:00.000Z' }]],
      [200, [{ ...match, premiumMinor: '12.3' }]],
      [200, [{ ...match, verification: { ...match.verification, live: 'CONFIRMED' } }]],
      [200, [{ ...match, verification: { ...match.verification, reference: 'private' } }]],
    ] as const)('withholds status on denial or inconsistent history %#', async (status, body) => {
      const token = await selection();
      expect(
        await withFetch(answering(body, status).impl, () =>
          submitPolicyVerification(ASSET, row.id, token, csrf()),
        ),
      ).toEqual({ kind: 'UNAVAILABLE' });
    });
  });

  const INSPECTION = {
    id: 'INSP_1',
    certificateNo: 'INSP-1',
    centerName: null,
    inspectedAt: '2026-09-19T20:30:00.000Z',
    validTo: '2027-09-19T20:30:00.000Z',
    result: 'PASSED',
    notes: null,
    daysUntilExpiry: 351,
  };

  it('reads the policies of this asset and keeps only what a screen renders', async () => {
    const verification = { source: 'FIXTURE', result: 'MATCH', live: 'UNCONFIRMED' };
    const { impl, urls } = answering([{ ...POLICY, renewalEligible: true, verification }]);
    const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));

    expect(urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/insurance-policies`]);
    expect(result?.kind).toBe('OK');
    if (result?.kind !== 'OK') return;
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.renewalEligible).toBe(true);
    expect(result.data[0]?.verification).toEqual(verification);
    expect(JSON.stringify(result.data)).not.toMatch(/DOC_SECRET|organizationId|assetId/);
  });

  it('scopes history destinations to the organization, login and asset', () => {
    const anchor = policyHistoryAnchor(SESSION, ASSET, POLICY.id);
    for (const session of [
      { ...SESSION, organizationId: 'ORG_OTHER', accessToken: actingAccessToken('ORG_OTHER') },
      { ...SESSION, subject: 'another-user' },
      { ...SESSION, csrfToken: 'another-login' },
    ]) {
      expect(policyHistoryAnchor(session, ASSET, POLICY.id)).not.toBe(anchor);
    }
    expect(policyHistoryAnchor(SESSION, 'AST_OTHER', POLICY.id)).not.toBe(anchor);
  });

  it('rejects ambiguous history ids even without renewal blockers', async () => {
    const { impl } = answering([POLICY, { ...POLICY, policyNumber: 'OTHER' }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('keeps mixed policy history and renewal decisions when fixture dates differ', async () => {
    const fixture = { source: 'FIXTURE', live: 'UNCONFIRMED' };
    const rows = [
      { ...POLICY, renewalEligible: true, verification: { ...fixture, result: 'MATCH' } },
      {
        ...POLICY,
        id: 'INS_2',
        policyNumber: 'POL-2',
        renewalEligible: false,
        verification: { ...fixture, result: 'MISMATCH', mismatchedFields: ['validTo'] },
      },
      {
        ...POLICY,
        id: 'INS_3',
        policyNumber: 'POL-3',
        renewalEligible: true,
        verification: { ...fixture, result: 'MISMATCH', mismatchedFields: ['validFrom'] },
      },
    ];
    const { impl } = answering(rows);
    const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));
    expect(result).toMatchObject({
      kind: 'OK',
      data: rows.map(({ id, renewalEligible, verification }) => ({
        id,
        renewalEligible,
        verification,
      })),
    });
  });

  it('preserves only allowed comparison fields on a fixture mismatch', async () => {
    const verification = {
      source: 'FIXTURE',
      result: 'MISMATCH',
      live: 'UNCONFIRMED',
      mismatchedFields: ['policyNumber', 'insurerName', 'coverage', 'validFrom', 'validTo'],
    };
    const { impl } = answering([{ ...POLICY, verification }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'OK',
      data: [{ verification }],
    });
  });

  it.each([
    { validFrom: POLICY.validTo },
    { validTo: '2025-09-30T20:30:00Z' },
    { validFrom: undefined },
    { validTo: '2027-09-30T20:30:00.000001Z' },
  ])('rejects a period match without two ordered, precise policy instants #%#', async (period) => {
    const verification = {
      source: 'FIXTURE',
      result: 'MATCH',
      scope: 'IDENTITY_AND_PERIOD',
      live: 'UNCONFIRMED',
    };
    const { impl } = answering([{ ...POLICY, ...period, verification }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'MALFORMED',
    });
  });

  it.each([
    { source: 'LIVE' },
    { live: 'CONFIRMED' },
    { result: 'VALID' },
    { scope: 'ISSUED' },
    { scope: 'IDENTITY_AND_PERIOD', premiumMinor: '1010' },
    { result: 'UNAVAILABLE', scope: 'IDENTITY_AND_PERIOD' },
    { result: 'MISMATCH', scope: 'IDENTITY_AND_PERIOD' },
    { result: 'MISMATCH', scope: 'IDENTITY_ONLY', mismatchedFields: ['validFrom'] },
    { result: 'MISMATCH', scope: 'IDENTITY_ONLY', mismatchedFields: ['coverage', 'validTo'] },
    { raw: 'private-test-marker' },
    { mismatchedFields: ['coverage'] },
    { result: 'UNAVAILABLE', mismatchedFields: ['policyNumber'] },
    { result: 'MISMATCH', mismatchedFields: [] },
    { result: 'MISMATCH', mismatchedFields: ['coverage', 'coverage'] },
    { result: 'MISMATCH', mismatchedFields: ['validFrom', 'validFrom'] },
    { result: 'MISMATCH', mismatchedFields: ['validTo', 'referenceValidTo'] },
    { result: 'MISMATCH', mismatchedFields: ['policyNumber', 'premiumMinor'] },
    { result: 'MISMATCH', mismatchedFields: ['private-test-marker'] },
    { result: 'MISMATCH', mismatchedFields: ['coverage'], reference: { organizationId: 'ORG_B' } },
  ])('rejects unsupported or over-disclosing verification #%#', async (override) => {
    const verification = { source: 'FIXTURE', result: 'MATCH', live: 'UNCONFIRMED', ...override };
    const { impl } = answering([{ ...POLICY, verification }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('keeps the service opening and the closed reason code for a blocked renewal', async () => {
    const decision = {
      renewalEligible: false,
      renewalOpensAt: '2027-09-23T20:30:00.000Z',
      renewalUnavailableReason: 'TOO_EARLY',
    };
    const { impl } = answering([{ ...POLICY, ...decision }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'OK',
      data: [decision],
    });
  });

  const overlap = {
    renewalEligible: false,
    renewalOpensAt: '2027-09-23T20:30:00.000Z',
    renewalUnavailableReason: 'OVERLAP',
    renewalBlockingPolicyIds: ['INS-BLOCK'],
  };
  const blocker = {
    ...POLICY,
    id: 'INS-BLOCK',
    policyNumber: 'BLOCK',
    validFrom: '2027-10-01T00:00:00Z',
    validTo: '2028-10-01T00:00:00Z',
  };
  it('keeps only references to blockers in the returned list', async () => {
    const { impl } = answering([{ ...POLICY, ...overlap }, blocker]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'OK',
      data: [overlap, { id: blocker.id, policyNumber: blocker.policyNumber }],
    });
  });

  it.each([
    { ...overlap, renewalUnavailableReason: 'TOO_EARLY' },
    { ...overlap, renewalBlockingPolicyIds: [] },
    { ...overlap, renewalBlockingPolicyIds: [blocker.id, blocker.id] },
    { ...overlap, renewalBlockingPolicyIds: ['INS-SOURCE'] },
    { ...overlap, renewalBlockingPolicyIds: ['INS-MISSING'] },
    { ...overlap, renewalBlockingPolicyIds: [blocker] },
  ])('rejects invalid blocker references #%#', async (decision) => {
    const { impl } = answering([{ ...POLICY, id: 'INS-SOURCE', ...decision }, blocker]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    { renewalEligible: 'false' },
    { renewalEligible: false, renewalUnavailableReason: 'private-test-marker' },
    { renewalEligible: true, renewalUnavailableReason: 'EXPIRED' },
    { renewalEligible: false, renewalUnavailableReason: 'TOO_EARLY' },
    { renewalEligible: true, renewalOpensAt: '2027-09-23T20:30:00' },
    { renewalEligible: true, renewalOpensAt: POLICY.validTo },
    { renewalEligible: true, renewalOpensAt: '2026-09-29T20:30:00Z' },
  ])('rejects a malformed renewal decision #%#', async (decision) => {
    const { impl } = answering([{ ...POLICY, ...decision }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'MALFORMED',
    });
  });

  describe.each(['premiumMinor', 'insuredValueMinor'] as const)('policy %s', (field) => {
    it.each([
      '-1',
      '-0',
      '1.5',
      'private-test-marker',
      '',
      ' 1',
      '1\n',
      '01',
      '+1',
      '1e3',
      '0x10',
      '۱۲',
      '9223372036854775808',
      '9'.repeat(1000),
      1,
    ])('rejects malformed amount #%# without disclosing any policy data', async (amount) => {
      const { impl } = answering([POLICY, { ...POLICY, id: 'INS_2', [field]: amount }]);
      const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));
      expect(result).toStrictEqual({
        kind: 'MALFORMED',
        correlationId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      });
    });

    it.each([null, undefined, '0', '9007199254740993', '9223372036854775807'])(
      'preserves %p exactly and treats an omitted amount as null',
      async (amount) => {
        const { impl } = answering([{ ...POLICY, [field]: amount }]);
        const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));
        expect(result).toMatchObject({ kind: 'OK', data: [{ [field]: amount ?? null }] });
      },
    );
  });

  it.each(['ACTIVE', 'EXPIRED', 'CANCELLED'])('preserves the policy status %s', async (status) => {
    const { impl } = answering([{ ...POLICY, status }]);
    expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toMatchObject({
      kind: 'OK',
      data: [{ status }],
    });
  });

  it.each(['SUSPENDED', 'active', 'ACTIVE ', null, undefined])(
    'rejects the whole policy list for an unrecognised status %p',
    async (status) => {
      const { impl } = answering([POLICY, { ...POLICY, id: 'INS_2', status }]);
      const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));
      expect(result?.kind).toBe('MALFORMED');
      expect(result).not.toHaveProperty('data');
    },
  );

  it('reads the inspections of this asset', async () => {
    const { impl, urls } = answering([INSPECTION]);
    const result = await withFetch(impl, () => fetchInspections(SESSION, ASSET));
    expect(urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/inspections`]);
    expect(result).toMatchObject({ kind: 'OK', data: [{ certificateNo: 'INSP-1' }] });
  });

  it('forbids decoded dot segments before requesting inspections', async () => {
    const { impl, urls } = answering([]);
    const result = await withFetch(impl, () => fetchInspections(SESSION, '../x'));
    expect(result.kind).toBe('FORBIDDEN');
    expect(urls).toHaveLength(0);
  });

  it('encodes a slash in the asset id when requesting inspections', async () => {
    const { impl, urls } = answering([]);
    await withFetch(impl, () => fetchInspections(SESSION, 'A/B'));
    expect(urls).toEqual(['http://gateway.test:3000/v1/assets/A%2FB/inspections']);
  });

  it('an empty list is an answer, not a failure', async () => {
    expect(
      await withFetch(answering([]).impl, () => fetchInsurancePolicies(SESSION, ASSET)),
    ).toEqual({
      kind: 'OK',
      data: [],
    });
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ])('says %s as %s', async (status, kind) => {
    expect(
      await withFetch(answering({ code: 'X', message: 'y' }, status).impl, () =>
        fetchInsurancePolicies(SESSION, ASSET),
      ),
    ).toMatchObject({ kind });
  });

  it('says an answer that is not a list is malformed rather than rendering it', async () => {
    expect(
      await withFetch(answering({ items: [] }).impl, () => fetchInspections(SESSION, ASSET)),
    ).toMatchObject({ kind: 'MALFORMED' });
  });
});
