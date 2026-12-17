/**
 * @jest-environment node
 */
import { insurancePolicyReceiptProof } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import {
  END_NOT_AFTER_START_MESSAGE,
  POLICY_ALREADY_RECORDED_MESSAGE,
  POLICY_EXPIRED_MESSAGE,
  RECORD_KEY_REUSED_MESSAGE,
  canRecordAssetCompliance,
  fetchInspections,
  fetchInsurancePolicies,
  fetchInsuranceQuotes,
  parseRecordInspectionForm,
  parseRecordPolicyForm,
  recordInspection,
  recordInspectionFormValues,
  recordInsurancePolicy,
  recordPolicyFormValues,
  validityWindowOf,
} from './asset-records';
import { GENERIC_REFUSAL_MESSAGE } from './write';
import type { WebSession } from './session';
import { localDateFromIso } from './drivers';
import { EMPTY_RECORD_INSPECTION_FORM, EMPTY_RECORD_POLICY_FORM } from '@/lib/asset-record-fields';
import { actingAccessToken } from '@/test/session-token';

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
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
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
  policyNumber: 'POL-1',
  insurerName: 'بیمه ایران',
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

  const INSPECTION_BODY = {
    certificateNo: 'INSP-1',
    inspectedAt: '2026-09-19T20:30:00.000Z',
    validTo: '2027-09-19T20:30:00.000Z',
    result: 'PASSED' as const,
  };
  const POLICY_VIEW = {
    ...POLICY_BODY,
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
  const INSPECTION_RECEIPT = { id: 'INSP_01J' };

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
      INSPECTION_RECEIPT,
    ],
  ])(
    '%s: a POST to its own path, under the submission id as the key, with the token',
    async (_what, path, call, body, receipt) => {
      const { impl, calls } = recording(201, receipt);

      expect(await call(impl)).toEqual({
        kind: 'CREATED',
        data: { id: receipt.id },
        correlationId: expect.any(String),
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
    ['inspection', INSPECTION_RECEIPT],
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
    const view = { ...POLICY_VIEW, ...body };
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

  it('encodes the asset id into the path, so an id with a slash cannot address another endpoint', async () => {
    const { impl, calls } = recording(201, POLICY_RECEIPT);
    await recordInsurancePolicy(SESSION, '../../drivers/x', POLICY_BODY, 's', impl);
    expect(calls[0]!.url).toBe(
      'http://gateway.test:3000/v1/assets/..%2F..%2Fdrivers%2Fx/insurance-policies',
    );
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
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toBeUndefined();
      expect(await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET))).toBeUndefined();
      expect(
        await recordInsurancePolicy(SESSION, ASSET, POLICY_BODY, 'sub_abcd', impl),
      ).toMatchObject({ kind: 'FORBIDDEN' });
      expect(urls).toEqual([]);
    });

    it('reads only the asset comparison through the session gateway', async () => {
      const { impl, urls } = answering(comparison);
      expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
        kind: 'OK',
        data: comparison,
      });
      expect(urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/insurance-quotes`]);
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

    it.each([{ source: 'LIVE' }, { policyNumber: 'private' }])(
      'refuses a response outside the fixture contract',
      async (extra) => {
        const { impl } = answering({ ...comparison, ...extra });
        expect(await withFetch(impl, () => fetchInsuranceQuotes(SESSION, ASSET))).toMatchObject({
          kind: 'MALFORMED',
        });
      },
    );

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
    const { impl, urls } = answering([POLICY]);
    const result = await withFetch(impl, () => fetchInsurancePolicies(SESSION, ASSET));

    expect(urls).toEqual([`http://gateway.test:3000/v1/assets/${ASSET}/insurance-policies`]);
    expect(result?.kind).toBe('OK');
    if (result?.kind !== 'OK') return;
    expect(result.data).toHaveLength(1);
    expect(JSON.stringify(result.data)).not.toMatch(/DOC_SECRET|organizationId|assetId/);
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

  it('encodes the asset id into the path', async () => {
    const { impl, urls } = answering([]);
    await withFetch(impl, () => fetchInspections(SESSION, '../x'));
    expect(urls[0]).toBe('http://gateway.test:3000/v1/assets/..%2Fx/inspections');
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
