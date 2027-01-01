import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { redirect } from 'next/navigation';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';
import type * as AssetRecordsModule from '@/server/asset-records';
import {
  claimHistoryAnchor,
  confirmInsuranceSimulation,
  fetchInsuranceClaims,
  fetchInsurancePolicies,
  freshInsuranceComparisonHref,
  insuranceComparisonTarget,
  recoverInsuranceRenewal,
  reviewInsuranceClaim,
  reviewInsuranceQuote,
  type InsuranceQuoteRead,
} from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { AssetRecords } from './AssetRecords';
import { ClaimReviewForm } from './ClaimReviewForm';
import { HistoryReceipt, InsuranceReview } from './InsuranceReview';
import { VerificationProvider } from './InsuranceVerification';
import { submitClaimReview } from './claim-review-actions';
import type * as InsuranceActions from './insurance-actions';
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
} from './insurance-actions';
import {
  MAX_VERIFICATION_SELECTIONS,
  NEW_SALE_STATUS_FIELD,
  RENEWAL_STATUS_FIELD,
} from './insurance-form-fields';

jest.mock('./insurance-actions', () => ({
  refreshInsuranceComparison: jest.fn(),
  submitInsuranceReview: jest.fn(),
  submitNewSaleRecovery: jest.fn(),
  submitNewSaleChoice: jest.fn(),
  submitPolicyVerification: jest.fn(),
  submitPolicyVerifications: jest.fn(),
  submitReceiptPolicies: jest.fn(),
  submitReceiptPolicyRecovery: jest.fn(),
  submitRenewalRecovery: jest.fn(),
  submitReviewedNewSaleRecovery: jest.fn(),
  submitReviewedRenewalRecovery: jest.fn(),
}));
jest.mock('@/server/asset-records', () => {
  const actual = jest.requireActual<typeof AssetRecordsModule>('@/server/asset-records');
  return {
    ...actual,
    confirmInsuranceSimulation: jest.fn(),
    recoverInsuranceRenewal: jest.fn(),
    reviewInsuranceClaim: jest.fn(actual.reviewInsuranceClaim),
    reviewInsuranceQuote: jest.fn(),
  };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  redirect: jest.fn(() => {
    throw new Error('test redirect');
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/province', () => ({ moduleEnabled: (name: string) => name === 'insurance' }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only'.repeat(5),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(async () => ({})),
  missingSessionReason: jest.fn(async () => 'NO_SESSION'),
}));
jest.mock('@/server/csrf', () => ({ verifyCsrf: jest.fn() }));
jest.mock('@/server/page-context', () => ({
  ...jest.requireActual('@/server/page-context'),
  pageContext: jest.fn(),
}));

const action = jest.mocked(submitInsuranceReview);
const readPolicies = jest.mocked(submitReceiptPolicies);
const recoverPolicy = jest.mocked(submitReceiptPolicyRecovery);
const policyLookup = { name: 'بررسی سوابق و مدرک صدور' };
const policyHistory = { name: 'مشاهدهٔ همهٔ سوابق بیمهٔ این دارایی' };
const firstPeriod = { name: 'سوابق بیمه برای دورهٔ رسید شمارهٔ ۱' };
const secondPeriod = { name: 'سوابق بیمه برای دورهٔ رسید شمارهٔ ۲' };
const foundPolicy = {
  insurerName: 'بیمهٔ نمونه',
  policyNumber: 'POL-15',
  href: '/assets/current?ctx=buyer&policyFocus=policy-abc#policy-abc',
  period: { kind: 'EXACT' },
  status: 'ACTIVE',
  issuance: 'ISSUED',
} as const;
const foundPolicies = {
  kind: 'POLICIES',
  historyHref: '/assets/current?ctx=buyer#policies',
  policies: [foundPolicy],
} satisfies InsuranceActions.ReceiptPoliciesState;
const refreshOffers = jest.mocked(refreshInsuranceComparison);
const refreshComparison = { name: 'دریافت پیشنهادهای تازه برای مقایسه' };
function reviewCall(index: number): Parameters<typeof submitInsuranceReview> {
  const call = action.mock.calls[index];
  if (!call) throw new Error(`Missing insurance review call at index ${index}`);
  return call;
}

const samples = { sampleA: 'بیمه‌گر نمونهٔ الف', sampleB: 'بیمه‌گر نمونهٔ ب' };
const coverageWindow = {
  coverage: 'THIRD_PARTY',
  validFrom: '2027-01-11T00:00:00Z',
  validTo: '2028-01-11T00:00:00Z',
} as const;
const shiftedWindow = {
  ...coverageWindow,
  validFrom: '2027-01-12T00:00:00Z',
  validTo: '2028-01-12T00:00:00Z',
};
// @ts-expect-error Only third-party coverage is available today. Exercise the guard in isolation.
const otherCoverage: typeof coverageWindow.coverage = 'COMPREHENSIVE';
const offer = {
  status: 'AVAILABLE',
  currency: 'IRR',
  premiumMinor: '500000',
  deductibleMinor: '35000',
} as const;
const preview = {
  current: {
    ...coverageWindow,
    validFrom: '2026-01-11T00:00:00Z',
    validTo: coverageWindow.validFrom,
    premiumMinor: '420000',
    insuredValueMinor: null,
  },
  window: coverageWindow,
  offers: { sampleA: offer, sampleB: { ...offer, premiumMinor: '510000' } },
};
const choiceProps = { samples, newSale: { window: coverageWindow, offers: preview.offers } };
const receiptComparison = { name: /مقایسهٔ رسید شبیه‌سازی با پیشنهاد تازهٔ/ };
const alternativeComparison = { name: /با پیشنهاد جایگزین/ };
const proposedPeriods = { name: /دوره‌های پیشنهادی/ };
const savedComparison = { name: 'مقایسهٔ دو رسید شبیه‌سازی' };
const savedDifferences = { name: 'تفاوت مبالغ دو رسید' };
const renewalComparison = { name: 'مقایسهٔ رسید شبیه‌سازی با بیمه‌نامهٔ فعلی' };
const premiumLabel = 'سقف حق بیمه (ریال)';
const deductibleLabel = 'سقف فرانشیز (ریال)';
const usePremium = { name: 'استفاده از حق بیمهٔ فعلی به‌عنوان سقف' };
const clearPremium = { name: 'پاک کردن سقف حق بیمه' };

type CoverageWindow = Extract<InsuranceQuoteRead, { kind: 'OK' }>['data']['window'];

function expectShiftedPeriods(
  periods: HTMLElement,
  saved: CoverageWindow,
  proposed: CoverageWindow,
): void {
  const range = ({ validFrom, validTo }: CoverageWindow): string =>
    `از ${formatJalaliDateTime(validFrom)} تا ${formatJalaliDateTime(validTo)} به وقت تهران`;
  expect(periods).toHaveAccessibleName('دوره‌های پیشنهادی برای مقایسه با رسید ' + samples.sampleB);
  expect(periods).toHaveTextContent(`دورهٔ روی رسید ${range(saved)}`);
  expect(periods).toHaveTextContent(`دورهٔ پیشنهاد تازه ${range(proposed)}`);
  expect(periods).toHaveTextContent(/دوره‌های پوشش متفاوت‌اند.*حق بیمه.*فرانشیز.*مستقیم/);
  expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
}
function setCeiling(name: string, value: string): void {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
}
function expectNoReceipt(renewalPolicyId: string | null): void {
  expect(screen.queryByRole('button', policyLookup)).toBeNull();
  expect(screen.queryByRole('group', proposedPeriods)).toBeNull();
  expect(screen.queryByRole('group', renewalComparison)).toBeNull();
  expect(screen.queryByRole('table', receiptComparison)).toBeNull();
  expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
  expect(screen.queryByText(/^رسید شبیه‌سازی|هیچ پرداختی انجام نشد/)).toBeNull();
  // Only current new-sale choices may show amounts before a receipt is verified.
  expect(
    screen
      .queryAllByText(/ریال/)
      .map((node) => node.textContent)
      .filter((text) => text !== premiumLabel && text !== deductibleLabel),
  ).toEqual(
    renewalPolicyId === null
      ? [
          'حق بیمه ۵۰۰٬۰۰۰ ریال',
          'فرانشیز ۳۵٬۰۰۰ ریال',
          'حق بیمه ۵۱۰٬۰۰۰ ریال',
          'فرانشیز ۳۵٬۰۰۰ ریال',
        ]
      : [],
  );
}

const policyId = 'INS-TEST';
const renewalRecord = { name: 'مشاهدهٔ سابقهٔ بیمه‌نامهٔ فعلی' };
const renewalHref = '/assets/AST-TEST?policyFocus=policy-source&ctx=org-a#policy-source';
const overlapHref = '/assets/AST-TEST?policyFocus=policy-other&ctx=org-a#policy-other';
const recoveredOverlaps = { name: 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ رسید شبیه‌سازی' };
const existingSalePolicy = {
  ...preview.current,
  ...coverageWindow,
  id: 'INS_01J00000000000000000000001',
  status: 'ACTIVE' as const,
  daysUntilExpiry: 366,
  renewalEligible: false,
  insurerName: 'نمونه',
  policyNumber: 'test-overlap',
};
const receiptProps = {
  ...choiceProps,
  renewalHref,
  overlapCandidates: [
    {
      coverage: coverageWindow.coverage,
      start: Date.parse(coverageWindow.validFrom),
      end: Date.parse(coverageWindow.validTo),
      insurerName: existingSalePolicy.insurerName,
      policyNumber: existingSalePolicy.policyNumber,
      href: overlapHref,
    },
  ],
};

function expectReceiptRecord(renewalPolicyId: string | null): void {
  const link = screen.getByRole('link');
  expect(link).toHaveAccessibleName(renewalPolicyId ? renewalRecord.name : /test-overlap/);
  expect(link).toHaveAttribute('href', renewalPolicyId ? renewalHref : overlapHref);
  expect(link).not.toHaveAttribute('target');
}

const review = {
  assetId: 'AST-TEST',
  csrfToken: 'test-csrf',
  tokens: { sampleA: 'baseline-a', sampleB: 'baseline-b' },
};
const policyRefresh = {
  assetId: review.assetId,
  policyId,
  csrfToken: review.csrfToken,
  token: 'signed-policy-view',
};
const policyStatus = { name: 'بررسی بیمه‌نامهٔ فعلی' };
const checkPolicy = { name: 'بررسی دوبارهٔ نمونهٔ بیمه‌نامهٔ فعلی' };
const match = {
  kind: 'CHECKED',
  result: 'MATCH',
  message: 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
} as const;
const datedMatch = {
  ...match,
  scope: 'IDENTITY_AND_PERIOD',
  message:
    'شمارهٔ بیمه‌نامه، بیمه‌گر، نوع پوشش و تاریخ‌های شروع و پایان اعتبار با نمونه مطابقت دارند.',
} as const;
const verifyPolicy = jest.mocked(submitPolicyVerification);
const verifyPolicies = jest.mocked(submitPolicyVerifications);
const matchedPolicy = {
  ...foundPolicy,
  issuance: 'UNAVAILABLE',
  verificationRefresh: policyRefresh,
} as const;
const checkMatch = { name: 'بررسی دوبارهٔ صدور بیمه‌نامهٔ POL-15' };
const checkMatches = { name: /^بررسی گروهی مدرک صدور/ };

function receiptTarget(index: number): AssetRecordsModule.VerificationTarget {
  return { policyId: `INS-MATCH-${index}`, token: `signed-match-${index}` };
}

function receiptMatch(index: number, scope = policyRefresh): InsuranceActions.ReceiptPolicyMatch {
  return {
    ...matchedPolicy,
    href: `/assets/${scope.assetId}#match-${index}`,
    policyNumber: `MATCH-${index}`,
    verificationRefresh: { ...scope, ...receiptTarget(index) },
  };
}

const issued = 'مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند.';
const unavailableIssuance = 'مدرک معتبری برای بررسی صدور در دسترس نیست.';
const discard = { name: /کنار گذاشتن شرایط و بازگشت به انتخاب پیشنهاد/ };
const confirm = { name: /^تأیید شبیه‌سازی/ };
const adjust = { name: /^تنظیم سقف‌ها برای پیشنهاد/ };
const adjustA = { name: /^تنظیم سقف‌ها برای پیشنهاد بیمه‌گر نمونهٔ الف/ };
const adjustB = { name: /^تنظیم سقف‌ها برای پیشنهاد بیمه‌گر نمونهٔ ب/ };
const reopen = { name: 'نمایش آخرین رسید شبیه‌سازی در این زبانه' };

beforeEach(() => {
  action.mockReset();
  refreshOffers.mockReset();
  verifyPolicy.mockReset();
  verifyPolicies.mockReset();
  readPolicies.mockReset();
  recoverPolicy.mockReset();
  jest.mocked(submitNewSaleRecovery).mockReset();
  jest.mocked(submitNewSaleChoice).mockReset();
  jest.mocked(submitRenewalRecovery).mockReset();
  jest.mocked(submitReviewedNewSaleRecovery).mockReset();
  jest.mocked(submitReviewedRenewalRecovery).mockReset();
  sessionStorage.clear();
});

describe('claim review session at decision time', () => {
  const assetId = 'AST-TEST';
  const organizationId = 'ORG_1';
  const manager = {
    subject: 'USR_1',
    username: 'operator',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
  const coveragePeriod = {
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2027-01-01T00:00:00.000Z',
  };
  const policy = {
    ...coveragePeriod,
    assetId,
    organizationId,
    id: 'INS-OLD',
    policyNumber: 'POL-1',
    insurerName: 'بیمه نمونه',
    coverage: 'COMPREHENSIVE',
    status: 'ACTIVE',
    premiumMinor: '120000000',
    insuredValueMinor: '10000000000000000',
    daysUntilExpiry: 10,
  };
  const claim = {
    id: 'CLM-TWO',
    assetId,
    organizationId,
    policyId: policy.id,
    incidentAt: '2026-06-01T00:00:00.000Z',
    status: 'UNDER_REVIEW',
  };
  const file = { id: 'ADR-ONE', documentId: 'DOC-ONE', kind: 'OTHER', title: 'گزارش حادثه' };
  const evidence = {
    ...claim,
    coveragePeriod,
    documents: [
      {
        id: 'CLD-ONE',
        documentId: file.documentId,
        attachedBy: manager.subject,
        attachedAt: claim.incidentAt,
        state: 'ATTACHED',
        documentRemovedAt: null,
      },
    ],
    documentSetVersion: 'b'.repeat(43),
    canDecide: true,
    description: 'شرح محرمانهٔ حادثه',
    claimNumber: 'PRIV-CLAIM-TEST',
    claimedAmountMinor: '9007199254740993',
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
  const root = `/v1/assets/${assetId}`;
  const claimsPath = `${root}/insurance-claims`;
  const detailPath = `${claimsPath}/${claim.id}`;
  const focus = claimHistoryAnchor(manager, assetId, claim.id);
  const notes = 'مستندات بررسی شد';
  const decidedAt = '2026-06-02T00:00:00.000Z';
  const approved = {
    ...evidence,
    status: 'APPROVED',
    approvedAmountMinor: evidence.claimedAmountMinor,
    decidedBy: manager.subject,
    decidedAt,
    updatedAt: decidedAt,
    decisionNotes: notes,
  };
  const read = jest.mocked(callGateway);

  function serveClaim(detail: typeof evidence | typeof approved): void {
    const responses = new Map<string, unknown>([
      [
        `${root}/dossier`,
        { asset: { id: assetId, organizationId, status: 'ACTIVE' }, documents: [file] },
      ],
      [`${root}/insurance-policies`, [policy]],
      [claimsPath, [{ ...claim, status: detail.status }]],
      [detailPath, detail],
    ]);
    read.mockImplementation(async ({ path }) => {
      if (!responses.has(path)) throw new Error('Unexpected claim read');
      return { data: responses.get(path), correlationId: 'read' };
    });
  }

  async function focusedClaim(anchor: string | null): Promise<AssetRecordsModule.ClaimFollowUp> {
    const policies = await fetchInsurancePolicies(manager, assetId);
    if (policies?.kind !== 'OK') throw new Error('Expected the policy history');
    const claims = await fetchInsuranceClaims(
      manager,
      assetId,
      policies.data,
      anchor,
      undefined,
      mintSubmissionId(manager),
    );
    if (claims?.kind !== 'OK' || !claims.data[0]) throw new Error('Expected the insured claim');
    return claims.data[0];
  }

  async function decisionForm(): Promise<{ data: FormData; refreshHref: string }> {
    serveClaim(evidence);
    const form = (await focusedClaim(focus)).reviewForm;
    if (!form) throw new Error('Expected a signed claim decision form');
    render(<ClaimReviewForm form={form} />);
    const decision = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت تصمیم دربارهٔ خسارت' });
    expect(within(decision).getByText(evidence.description)).toBeVisible();
    const data = new FormData(decision);
    data.set('decision', 'APPROVED');
    data.set('approvedAmountMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
    data.set('notes', notes);
    read.mockClear();
    return { data, refreshHref: form.refreshHref };
  }

  afterEach(() => {
    read.mockReset();
  });

  it.each([
    ['NO_SESSION', /نشست شما پایان یافته است/],
    ['SESSION_UNAVAILABLE', /درخواست ارسال نشد\. چند لحظه بعد دوباره بفرستید/],
    ['NO_ORGANIZATION', /هیچ سازمانی انتخاب نشده است/],
  ] as const)('reports %s without dispatching the signed decision', async (reason, guidance) => {
    const { data } = await decisionForm();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce(reason);
    await expect(submitClaimReview(null, data)).resolves.toEqual({
      kind: 'REFUSED',
      reason,
      message: expect.stringMatching(guidance),
    });
    expect(missingSessionReason).toHaveBeenCalledTimes(1);
    expect(reviewInsuranceClaim).not.toHaveBeenCalled();
    expect(verifyCsrf).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('rechecks the incident and documents before a single authorized decision and refreshes the evidence', async () => {
    const { data, refreshHref } = await decisionForm();
    jest.mocked(currentSession).mockResolvedValueOnce(manager);
    jest
      .mocked(verifyCsrf)
      .mockImplementationOnce(
        jest.requireActual<typeof import('@/server/csrf')>('@/server/csrf').verifyCsrf,
      );
    const write = jest.mocked(callGatewayWrite);
    write.mockResolvedValueOnce({ correlationId: 'approved', data: approved });
    await expect(submitClaimReview(null, data)).rejects.toThrow('test redirect');
    expect(missingSessionReason).not.toHaveBeenCalled();
    expect(reviewInsuranceClaim).toHaveBeenCalledTimes(1);
    expect(verifyCsrf).toHaveBeenCalledWith(manager, data);
    const credential = { accessToken: manager.accessToken, organizationId };
    expect(read.mock.calls.map(([{ path }]) => path)).toEqual([
      `${root}/dossier`,
      `${root}/insurance-policies`,
      claimsPath,
      detailPath,
    ]);
    for (const [request] of read.mock.calls) expect(request.credential).toEqual(credential);
    expect(read.mock.invocationCallOrder.at(-1)).toBeLessThan(write.mock.invocationCallOrder[0]!);
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      path: `${detailPath}/decision`,
      method: 'POST',
      credential,
    });
    expect(write.mock.calls[0]?.[0].body).toEqual({
      decision: 'APPROVED',
      approvedAmountMinor: evidence.claimedAmountMinor,
      notes,
      documentSetVersion: evidence.documentSetVersion,
    });
    expect(redirect).toHaveBeenCalledTimes(1);
    const previous = new URL(refreshHref, 'https://portal.test');
    const target = new URL(jest.mocked(redirect).mock.calls[0]![0], previous.origin);
    expect(target.pathname).toBe(`/assets/${assetId}`);
    expect(target.searchParams.get('ctx')).toBeTruthy();
    expect(target.searchParams.get('ctx')).toBe(previous.searchParams.get('ctx'));
    expect(target.searchParams.get('claimFocus')).toBe(focus);
    expect(target.searchParams.get('claimRetry')).toBeTruthy();
    expect(target.searchParams.get('claimRetry')).not.toBe(previous.searchParams.get('claimRetry'));
    expect(target.hash).toBe(`#${focus}`);
    expect(target.href).not.toContain(claim.id);

    serveClaim(approved);
    const refreshed = await focusedClaim(target.searchParams.get('claimFocus'));
    expect(refreshed).toMatchObject({
      status: 'APPROVED',
      evidence: { kind: 'OK', data: { attached: 1, removed: 0 } },
    });
    expect(refreshed.reviewForm).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('new sale after losing the tab receipt', () => {
  const lookup = { name: 'پیگیری خرید بیمهٔ جدید بدون رسید' };
  const savedSales = { name: 'فقط رسیدهای ثبت‌شدهٔ خرید بیمه، بدون استعلام' };
  const unanswered = /یک درخواست خرید بیمه آزمایشی هنوز بی‌پاسخ است/;
  const sale = { ...review, recoveryKey: 'sale-scope', renewalPolicyId: null };
  const saleProps = { ...choiceProps, requireSelection: true };
  const recovery = jest.mocked(submitNewSaleRecovery);
  const receipt = {
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: { ...offer, premiumMinor: '9223372036854775806' },
  } as const;
  const heading = { name: 'رسید شبیه‌سازی ' + samples.sampleB };
  const compare = {
    name: `مقایسهٔ انتخاب رسید بازیابی‌شده (${samples.sampleB}) با پیشنهادهای تازه`,
  };
  const changedOffer = { ...offer, premiumMinor: '510001', deductibleMinor: '35001' };
  const inspectPending = { name: 'نمایش شرایط خرید بیمهٔ بی‌پاسخ، بدون استعلام' };
  const reconcilePending = { name: 'پیگیری خرید بیمهٔ بی‌پاسخ با همین شرایط ثبت‌شده' };
  const saleList = {
    kind: 'CHOICES' as const,
    choices: ['earlier-sale', 'later-sale'],
    unresolved: true,
  };
  const pendingReview = {
    kind: 'PENDING_REVIEW',
    reference: 'encrypted-sale-review',
    sample: receipt.sample,
    window: receipt.window,
    offer: changedOffer,
    coverageOverlap: true,
  } as const;
  const currentOffers = {
    kind: 'COMPARISON',
    quote: {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: offer, sampleB: changedOffer },
    },
    tokens: { sampleA: 'fresh-sale-a', sampleB: 'fresh-sale-b' },
  } as const;

  it('scopes both lookups to a valid UTC quote day and discards earlier choices on edit', async () => {
    recovery
      .mockResolvedValueOnce({ kind: 'CHOICES', choices: saleList.choices })
      .mockResolvedValueOnce(saleList)
      .mockResolvedValueOnce(pendingReview);
    render(<InsuranceReview {...saleProps} review={sale} />);
    const day = screen.getByRole('textbox', { name: /روز دریافت پیشنهاد اولیه/ });
    const setDay = (value: string): void => {
      fireEvent.change(day, { target: { value } });
    };
    expect(day).toHaveAttribute('dir', 'ltr');
    expect(day.closest('[dir="rtl"]')).toBeInTheDocument();
    setDay('۲۰۲۷-۰۲-۲۹');
    expect(day).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', lookup)).toBeDisabled();
    expect(screen.getByRole('button', savedSales)).toBeDisabled();
    expect(recovery).not.toHaveBeenCalled();

    const quoteDay = '2028-02-29';
    const choices = { name: 'انتخاب رسید خرید بیمه' };
    setDay('۲۰۲۸-۰۲-۲۹');
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('group', choices)).toBeVisible();
    setDay('2028-03-01');
    setDay(quoteDay);
    expect(screen.queryByRole('group', choices)).toBeNull();
    fireEvent.click(screen.getByRole('button', savedSales));
    fireEvent.click(await screen.findByRole('button', inspectPending));
    expect(await screen.findByRole('button', reconcilePending)).toBeVisible();
    setDay('');
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expect(screen.queryByRole('group', choices)).toBeNull();
    expect(recovery.mock.calls.map((call) => call.slice(3))).toEqual([
      ['PRICE_CHOICES', quoteDay],
      ['SAVED_CHOICES', quoteDay],
      [{ inspectPending: saleList.choices[0] }],
    ]);
    for (const [asset, slot, form] of recovery.mock.calls) {
      expect([asset, slot, ...form.entries()]).toEqual([
        sale.assetId,
        sale.recoveryKey,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
    expect(submitNewSaleChoice).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it('asks the owner to pick one saved purchase and keeps both choices out of markup and storage', async () => {
    const choices = ['sealed-older-choice', 'sealed-newer-choice'];
    const selected = { ...receipt, offer: { ...receipt.offer, deductibleMinor: '35001' } };
    const choose = jest.mocked(submitNewSaleChoice).mockResolvedValueOnce(selected);
    recovery.mockResolvedValueOnce({ kind: 'CHOICES', choices });
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('button', lookup));
    const group = await screen.findByRole('group', { name: 'انتخاب رسید خرید بیمه' });
    expect(group.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(group).toHaveTextContent('حق بیمه و فرانشیز هر خرید ممکن است متفاوت باشد');
    expect(group).toHaveTextContent('از قدیمی‌ترین به جدیدترین');
    expect(group).not.toHaveTextContent('مبالغ یکسان');
    expect(group).not.toHaveTextContent(formatMoney(selected.offer.premiumMinor));
    expect(group).not.toHaveTextContent(formatMoney(selected.offer.deductibleMinor));
    expect(screen.getByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۱' })).toBeVisible();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(choose).not.toHaveBeenCalled();
    for (const token of choices) expect(page.container.innerHTML).not.toContain(token);
    fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۲' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.getByText('رسید خرید آزمایشی شمارهٔ ۲')).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(selected.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(selected.offer.deductibleMinor)),
    ).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(group).not.toBeInTheDocument();
    expect(choose).toHaveBeenCalledTimes(1);
    const [asset, slot, choice, reference, form] = choose.mock.calls[0]!;
    expect([asset, slot, choice, reference, ...form.entries()]).toEqual([
      sale.assetId,
      sale.recoveryKey,
      choices[1],
      null,
      [CSRF_FIELD, review.csrfToken],
    ]);
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(submitReviewedNewSaleRecovery).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });

  it('opens only the selected saved sale and its policy evidence while a repriced purchase stays unanswered', async () => {
    const choice = 'sealed-saved-sale';
    const selected = {
      ...receipt,
      unresolved: true,
      offer: { ...receipt.offer, deductibleMinor: '37001' },
    } as const;
    const choose = jest.mocked(submitNewSaleChoice).mockResolvedValueOnce(selected);
    recovery.mockResolvedValueOnce({ kind: 'CHOICES', choices: [choice], unresolved: true });
    const page = render(salePage(preview.offers, false));
    fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
    fireEvent.click(await screen.findByRole('button', savedSales));
    const group = await screen.findByRole('group', { name: 'انتخاب رسید خرید بیمه' });
    expect(group.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(group).toHaveTextContent('یک رسید خرید آزمایشی برای همین دارایی و دوره ثبت شده است');
    expect(screen.getByText(unanswered)).toBeVisible();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByRole('button', policyLookup)).toBeNull();
    expect(screen.queryByRole('button', { name: /تمدید بی‌پاسخ/ })).toBeNull();
    expect(page.container).not.toHaveTextContent(formatMoney(selected.offer.premiumMinor));
    expect(page.container).not.toHaveTextContent(formatMoney(selected.offer.deductibleMinor));
    expect(page.container.innerHTML).not.toContain(choice);
    expect(choose).not.toHaveBeenCalled();
    expect(recovery).toHaveBeenCalledTimes(1);
    const [asset, slot, form, mode] = recovery.mock.calls[0]!;
    expect([asset, slot, ...form.entries(), mode]).toEqual([
      sale.assetId,
      sale.recoveryKey,
      [CSRF_FIELD, review.csrfToken],
      'SAVED_CHOICES',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۱' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.getByText('رسید خرید آزمایشی شمارهٔ ۱')).toBeVisible();
    expect(screen.getByText(unanswered)).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(selected.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(selected.offer.deductibleMinor)),
    ).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(choose).toHaveBeenCalledTimes(1);
    const [ownerAsset, key, token, reference, selection] = choose.mock.calls[0]!;
    expect([ownerAsset, key, token, reference, ...selection.entries()]).toEqual([
      sale.assetId,
      sale.recoveryKey,
      choice,
      null,
      [CSRF_FIELD, review.csrfToken],
    ]);
    expect(page.container.innerHTML).not.toContain(receipt.policyLookup);
    expect(readPolicies).not.toHaveBeenCalled();
    readPolicies.mockResolvedValueOnce(foundPolicies);
    fireEvent.click(screen.getByRole('button', policyLookup));
    expect(await screen.findByRole('link', { name: /POL-15/ })).toHaveAttribute(
      'href',
      foundPolicy.href,
    );
    expect(readPolicies).toHaveBeenCalledWith(
      sale.assetId,
      null,
      receipt.policyLookup,
      expect.any(FormData),
    );
    expect(screen.getByText(unanswered)).toBeVisible();
    expect(submitReviewedNewSaleRecovery).not.toHaveBeenCalled();
    expect(submitRenewalRecovery).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });

  it('compares the chosen sale with the original timeout and checks only the displayed receipt for issuance', async () => {
    const choose = jest.mocked(submitNewSaleChoice).mockResolvedValueOnce({
      ...receipt,
      unresolved: true,
    });
    const confirmed = { ...receipt, offer: changedOffer, policyLookup: 'confirmed-sale-lookup' };
    recovery
      .mockResolvedValueOnce(saleList)
      .mockResolvedValueOnce(pendingReview)
      .mockResolvedValueOnce(confirmed);
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('button', savedSales));
    fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۲' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    fireEvent.click(screen.getByRole('button', inspectPending));
    const reconcile = await screen.findByRole('button', reconcilePending);
    expect(reconcile.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText('رسید خرید آزمایشی شمارهٔ ۲')).toBeVisible();
    expect(screen.getByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByRole('heading', {
        name: 'شرایط ثبت‌شدهٔ خرید بیمهٔ بی‌پاسخ ' + samples.sampleB,
      }),
    ).toBeVisible();
    expect(screen.getByText(/نتیجهٔ این خرید بیمهٔ آزمایشی هنوز مشخص نیست/)).toBeVisible();
    expect(screen.getByText(/هنگام ثبت این درخواست.*هم‌پوشانی داشت/)).toBeVisible();
    for (const terms of [receipt.offer, changedOffer]) {
      expect(screen.getByText('حق بیمهٔ نمونه ' + formatMoney(terms.premiumMinor))).toBeVisible();
      expect(screen.getByText('فرانشیز نمونه ' + formatMoney(terms.deductibleMinor))).toBeVisible();
    }
    expect(recovery.mock.calls.map((call) => call[3])).toEqual([
      'SAVED_CHOICES',
      { inspectPending: saleList.choices[1] },
    ]);
    for (const token of [...saleList.choices, pendingReview.reference, receipt.policyLookup])
      expect(page.container.innerHTML).not.toContain(token);
    expect(readPolicies).not.toHaveBeenCalled();
    readPolicies.mockResolvedValueOnce(foundPolicies);
    fireEvent.click(screen.getByRole('button', policyLookup));
    expect(await screen.findByRole('link', { name: /POL-15/ })).toHaveAttribute(
      'href',
      foundPolicy.href,
    );
    expect(readPolicies).toHaveBeenCalledWith(
      sale.assetId,
      null,
      receipt.policyLookup,
      expect.any(FormData),
    );
    fireEvent.click(reconcile);
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.queryByRole('link', { name: /POL-15/ })).toBeNull();
    expect(screen.queryByText('رسید خرید آزمایشی شمارهٔ ۲')).toBeNull();
    expect(
      screen.queryByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeNull();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(changedOffer.premiumMinor)),
    ).toBeVisible();
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expect(screen.queryByText(unanswered)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(3);
    expect(recovery.mock.calls[2]![3]).toEqual({ reconcilePending: pendingReview.reference });
    for (const [asset, slot, form] of recovery.mock.calls)
      expect([asset, slot, ...form.entries()]).toEqual([
        sale.assetId,
        sale.recoveryKey,
        [CSRF_FIELD, review.csrfToken],
      ]);
    readPolicies.mockResolvedValueOnce({ ...foundPolicies, policies: [] });
    fireEvent.click(screen.getByRole('button', policyLookup));
    await waitFor(() =>
      expect(readPolicies).toHaveBeenLastCalledWith(
        sale.assetId,
        null,
        confirmed.policyLookup,
        expect.any(FormData),
      ),
    );
    expect(choose).toHaveBeenCalledTimes(1);
    expect(submitReviewedNewSaleRecovery).not.toHaveBeenCalled();
    expect(submitRenewalRecovery).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });

  it.each([
    ['UNVERIFIED', /نتیجهٔ خرید آزمایشی مشخص نیست. فهرست رسیدهای ذخیره‌شده/],
    ['EXPIRED', /مهلت بررسی شرایط خرید بیمهٔ بی‌پاسخ تمام شده است/],
    ['DENIED', /اجازهٔ پیگیری این درخواست خرید بیمه را ندارید/],
    ['TERMS_CHANGED', /شرایط یا مبالغ خرید بیمه تغییر کرده است/],
    ['UNAVAILABLE', /پیگیری فعلاً ممکن نیست. نتیجهٔ خرید آزمایشی مشخص نیست/],
  ] as const)(
    'withholds the unanswered sale and its policy evidence on %s',
    async (kind, message) => {
      recovery
        .mockResolvedValueOnce(saleList)
        .mockResolvedValueOnce(pendingReview)
        .mockResolvedValueOnce({ kind });
      render(<InsuranceReview {...saleProps} review={sale} />);
      fireEvent.click(screen.getByRole('button', savedSales));
      fireEvent.click(await screen.findByRole('button', inspectPending));
      const reconcile = await screen.findByRole('button', reconcilePending);
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', policyLookup)).toBeNull();
      expect(recovery.mock.calls[1]![3]).toEqual({ inspectPending: saleList.choices[0] });
      fireEvent.click(reconcile);
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole('button', reconcilePending)).toBeNull();
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', policyLookup)).toBeNull();
      expect(
        screen.queryByText('حق بیمهٔ نمونه ' + formatMoney(changedOffer.premiumMinor)),
      ).toBeNull();
      if (kind !== 'DENIED') expect(screen.getByRole('button', savedSales)).toBeVisible();
      expect(submitNewSaleChoice).not.toHaveBeenCalled();
      expect(readPolicies).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['UNVERIFIED', /رسید خرید انتخاب‌شده تأیید نشد/],
    ['EXPIRED', /مهلت انتخاب این رسید تمام شده است/],
    ['DENIED', /اجازهٔ پیگیری این درخواست خرید بیمه را ندارید/],
    ['TERMS_CHANGED', /شرایط یا مبالغ بیمه‌نامه تغییر کرده است/],
    ['UNAVAILABLE', /نتیجهٔ خرید آزمایشی مشخص نیست/],
  ] as const)(
    'drops a saved purchase on %s without opening another receipt',
    async (kind, message) => {
      recovery.mockResolvedValueOnce({
        kind: 'CHOICES',
        choices: ['sealed-saved-sale'],
        unresolved: true,
      });
      const choose = jest.mocked(submitNewSaleChoice).mockResolvedValueOnce({ kind });
      render(<InsuranceReview {...saleProps} review={sale} />);
      fireEvent.click(screen.getByRole('button', savedSales));
      fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۱' }));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('group', { name: 'انتخاب رسید خرید بیمه' })).toBeNull();
      expect(screen.queryByRole('button', policyLookup)).toBeNull();
      expect(screen.queryByText(unanswered)).toBeNull();
      if (kind === 'EXPIRED' || kind === 'UNVERIFIED')
        expect(screen.getByRole('button', savedSales)).toBeVisible();
      expect(choose).toHaveBeenCalledTimes(1);
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(readPolicies).not.toHaveBeenCalled();
      expect(submitReviewedNewSaleRecovery).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
    },
  );

  it('pins a choice to the reviewed terms and never falls back to confirmation on refusal', async () => {
    action.mockResolvedValueOnce(freshSecond);
    jest.mocked(submitReviewedNewSaleRecovery).mockResolvedValueOnce({
      kind: 'CHOICES',
      choices: ['first-sealed-choice', 'second-sealed-choice'],
    });
    const choose = jest.mocked(submitNewSaleChoice).mockResolvedValueOnce({ kind: 'UNVERIFIED' });
    render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', { name: /پیگیری خرید بیمه با همین شرایط/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید خرید شمارهٔ ۱' }));
    expect(await screen.findByLabelText('شناسهٔ پیگیری خرید موردنظر')).toBeVisible();
    expect(choose).toHaveBeenCalledWith(
      sale.assetId,
      sale.recoveryKey,
      'first-sealed-choice',
      freshSecond.recoveryReference,
      expect.any(FormData),
    );
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByText('رسید خرید آزمایشی شمارهٔ ۱')).toBeNull();
    expect(recovery).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('checks just the entered purchase after an ambiguous lookup without resubmitting the sale', async () => {
    const recoverReview = jest.mocked(submitReviewedNewSaleRecovery);
    recovery.mockResolvedValueOnce({ kind: 'UNVERIFIED' });
    recoverReview.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(receipt);
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('button', lookup));
    const field = await screen.findByLabelText('شناسهٔ پیگیری خرید موردنظر');
    const submit = screen.getByRole('button', { name: 'پیگیری فقط همین درخواست خرید' });
    expect(field).toHaveAttribute('type', 'password');
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: freshSecond.recoveryReference } });
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.queryByRole('heading', heading)).toBeNull();
    fireEvent.click(submit);
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(screen.queryByLabelText('شناسهٔ پیگیری خرید موردنظر')).toBeNull();
    expect(recoverReview).toHaveBeenCalledTimes(2);
    for (const [asset, key, reference, form, mode] of recoverReview.mock.calls) {
      expect([asset, key, reference, ...form.entries(), mode]).toEqual([
        sale.assetId,
        sale.recoveryKey,
        freshSecond.recoveryReference,
        [CSRF_FIELD, review.csrfToken],
        'ATTEMPT',
      ]);
    }
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
    expect(page.container.innerHTML).not.toContain(freshSecond.recoveryReference);
    expect(sessionStorage).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });

  it('narrows an inconclusive sale lookup to the reviewed offer without confirming or retrying', async () => {
    const specific = { name: /پیگیری خرید بیمه با همین شرایط/ };
    const recoverReview = jest.mocked(submitReviewedNewSaleRecovery);
    recovery.mockResolvedValueOnce({ kind: 'UNVERIFIED' });
    action.mockResolvedValueOnce(freshSecond);
    recoverReview
      .mockResolvedValueOnce({ ...receipt, offer: freshSecond.offer })
      .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    expect(screen.queryByRole('button', specific)).toBeNull();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByText(/پیشنهاد قبلی را با همان مبالغ و دوره/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const check = await screen.findByRole('button', specific);
    expect(screen.getByRole('button', confirm)).toBeEnabled();
    expect(page.container.innerHTML).not.toContain(freshSecond.recoveryReference);
    fireEvent.click(check);
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    const [asset, key, reference, form] = recoverReview.mock.calls[0]!;
    expect([asset, key, reference, ...form.entries()]).toEqual([
      sale.assetId,
      sale.recoveryKey,
      freshSecond.recoveryReference,
      [CSRF_FIELD, review.csrfToken],
    ]);
    fireEvent.click(screen.getByRole('button', specific));
    expect(await screen.findByText(/درخواست یکتایی با این شرایط پیدا نشد/)).toBeVisible();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(sessionStorage).toHaveLength(0);
  });

  async function recoverForComparison(): Promise<ReturnType<typeof render>> {
    recovery.mockResolvedValueOnce(receipt);
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('button', lookup));
    await screen.findByRole('button', compare);
    return page;
  }

  it('compares a recovered receipt even if its provider now only quotes, ignoring a stale token', async () => {
    await recoverForComparison();
    refreshOffers.mockResolvedValueOnce({
      ...currentOffers,
      quote: {
        ...currentOffers.quote,
        saleCapabilities: { sampleA: 'SIMULATION', sampleB: 'COMPARISON_ONLY' },
      },
    });
    fireEvent.click(screen.getByRole('button', compare));
    const label = await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب فقط برای مقایسه است/);
    expect(label).toHaveTextContent(formatMoney(changedOffer.premiumMinor));
    expect(label).toHaveTextContent(formatMoney(changedOffer.deductibleMinor));
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    setCeiling(premiumLabel, '1');
    expect(screen.queryByRole('button', adjustB)).toBeNull();
    expect(screen.getByRole('button', adjustA)).toBeVisible();
    expect(action).not.toHaveBeenCalled();
  });

  it('compares a lost simulated sale on demand and reviews only the explicitly selected fresh offer', async () => {
    recovery.mockResolvedValueOnce(receipt);
    refreshOffers.mockResolvedValueOnce(currentOffers);
    const { container } = render(salePage(preview.offers, false));
    fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
    fireEvent.click(await screen.findByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(screen.queryByText(issued)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', compare));
    const select = await screen.findByRole('button', selectFreshSecond);
    expect(
      refreshOffers.mock.calls.map(([asset, policy, key, form]) => [asset, policy, key, ...form]),
    ).toEqual([[sale.assetId, null, sale.recoveryKey, [CSRF_FIELD, sale.csrfToken]]]);
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveFocus();
    expect(prior).toHaveTextContent('انتخاب رسید بازیابی‌شده');
    expect(prior).toHaveTextContent('مبالغ پیشنهاد تازه با رسید تفاوت دارند');
    for (const terms of [receipt.offer, changedOffer]) {
      expect(prior).toHaveTextContent(formatMoney(terms.premiumMinor));
      expect(prior).toHaveTextContent(formatMoney(terms.deductibleMinor));
    }
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    fireEvent.click(select);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();

    action.mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(1);
    expect([...reviewCall(0)[3]]).toEqual([
      [CSRF_FIELD, sale.csrfToken],
      [BASELINE_FIELD, currentOffers.tokens.sampleB],
    ]);
    expect(readPolicies).not.toHaveBeenCalled();
    expect(container.innerHTML).not.toContain(receipt.policyLookup);
    expect(sessionStorage).toHaveLength(0);
  });

  it.each([
    { recoveryKey: 'other-owner' },
    { csrfToken: 'other-session' },
    { assetId: 'AST-OTHER' },
  ])('clears recovered terms and the fresh selection on a change to %o', async (change) => {
    refreshOffers.mockResolvedValueOnce(currentOffers);
    const page = await recoverForComparison();
    fireEvent.click(screen.getByRole('button', compare));
    fireEvent.click(await screen.findByRole('button', selectFreshSecond));
    expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
    expect(page.container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    page.rerender(<InsuranceReview {...saleProps} review={{ ...sale, ...change }} />);
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(page.container).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(page.container).not.toHaveTextContent(formatMoney(changedOffer.premiumMinor));
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('discards a late fresh comparison after the asset changes', async () => {
    let finish!: (value: typeof currentOffers) => void;
    refreshOffers.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const page = await recoverForComparison();
    fireEvent.click(screen.getByRole('button', compare));
    expect(refreshOffers).toHaveBeenCalledTimes(1);
    page.rerender(<InsuranceReview {...saleProps} review={{ ...sale, assetId: 'AST-OTHER' }} />);
    await act(async () => finish(currentOffers));
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(page.container).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(page.container).not.toHaveTextContent(formatMoney(changedOffer.premiumMinor));
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('does not replace a pending request that appeared since recovery', async () => {
    await recoverForComparison();
    const button = screen.getByRole('button', compare);
    const slot = 'rasta:insurance:sale-scope';
    sessionStorage.setItem(slot, 'new-pending');
    fireEvent.click(button);
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', compare)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe('new-pending');
    expect(action).not.toHaveBeenCalled();
  });

  async function openMatches(policies: InsuranceActions.ReceiptPolicyMatch[]): Promise<void> {
    recovery.mockResolvedValueOnce(receipt);
    readPolicies.mockResolvedValueOnce({ ...foundPolicies, policies });
    render(salePage(preview.offers, false));
    fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
    fireEvent.click(await screen.findByRole('button', lookup));
    fireEvent.click(await screen.findByRole('button', policyLookup));
    await screen.findByRole('link', policyHistory);
  }

  it('rechecks unresolved receipt matches together and retries only unavailable evidence', async () => {
    let finish!: (value: InsuranceActions.VerificationResults) => void;
    const retry = [3, 4, 6];
    verifyPolicies
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({
        kind: 'RESULTS',
        checks: retry.map((index) => ({
          policyId: receiptTarget(index).policyId,
          state: { ...match, issuance: 'ISSUED' },
        })),
      });
    const eligible = [1, 2, 3, 4, 5, 6];
    await openMatches([
      ...eligible.map((index) => receiptMatch(index)),
      { ...receiptMatch(7), issuance: 'ISSUED' },
      { ...receiptMatch(8), issuance: 'REVOKED' },
      { ...foundPolicy, issuance: 'UNAVAILABLE' },
    ]);
    const group = screen.getByRole('button', checkMatches);
    const row = (index: number) =>
      within(screen.getByRole('link', { name: new RegExp(`MATCH-${index}$`) }).closest('li')!);
    expect(group).toHaveTextContent('(۶)');
    fireEvent.click(group);
    expect(group).toBeDisabled();
    expect(group).toHaveAttribute('aria-busy', 'true');
    expect(group).toHaveTextContent('(۶) — در حال بررسی…');
    expect(screen.getAllByText('در حال بررسی مدرک صدور…')).toHaveLength(6);
    expect(row(1).getByRole('button')).toBeDisabled();
    fireEvent.click(group);
    expect(verifyPolicies).toHaveBeenCalledTimes(1);
    expect(verifyPolicies).toHaveBeenCalledWith(
      review.assetId,
      eligible.map(receiptTarget),
      expect.any(FormData),
    );
    expect([...verifyPolicies.mock.calls[0]![2].entries()]).toEqual([
      [CSRF_FIELD, review.csrfToken],
    ]);
    await act(async () =>
      finish({
        kind: 'RESULTS',
        checks: [
          { policyId: receiptTarget(5).policyId, state: { ...match, issuance: 'REVOKED' } },
          { policyId: receiptTarget(3).policyId, state: match },
          { policyId: receiptTarget(2).policyId, state: { kind: 'REFUSED', reason: 'CSRF' } },
          { policyId: receiptTarget(4).policyId, state: { kind: 'UNAVAILABLE' } },
          { policyId: receiptTarget(1).policyId, state: { ...match, issuance: 'ISSUED' } },
        ],
      }),
    );
    expect(row(1).getByText(issued)).toBeVisible();
    expect(row(2).getByRole('alert')).toHaveTextContent('صفحه را تازه کنید.');
    expect(row(2).queryByRole('button')).toBeNull();
    expect(row(5).getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
    for (const index of retry) expect(row(index).getByText(unavailableIssuance)).toBeVisible();
    expect(screen.queryByText(match.message)).toBeNull();
    expect(group).not.toHaveAttribute('aria-busy', 'true');
    expect(group).toHaveTextContent('(۳)');
    fireEvent.click(group);
    await waitFor(() => expect(screen.queryByRole('button', checkMatches)).toBeNull());
    expect(verifyPolicies).toHaveBeenNthCalledWith(
      2,
      review.assetId,
      retry.map(receiptTarget),
      expect.any(FormData),
    );
    for (const index of retry) expect(row(index).getByText(issued)).toBeVisible();
    expect(row(2).getByRole('alert')).toBeVisible();
    expect(screen.getByRole('heading', heading)).toBeVisible();
    expect(document.body.innerHTML).not.toContain('signed-match-');
    expect(sessionStorage.length).toBe(0);
    expect(readPolicies).toHaveBeenCalledTimes(1);
    expect(verifyPolicy).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps an explicit receipt selection within the limit and retries only its failed row', async () => {
    verifyPolicies.mockResolvedValueOnce({
      kind: 'RESULTS',
      checks: [{ policyId: receiptTarget(0).policyId, state: { ...match, issuance: 'ISSUED' } }],
    });
    verifyPolicy.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    await openMatches(
      Array.from({ length: MAX_VERIFICATION_SELECTIONS + 1 }, (_, index) => receiptMatch(index)),
    );
    const picker = within(
      screen.getByRole('group', { name: /انتخاب بیمه‌نامه برای بررسی مدرک صدور/ }),
    );
    const submit = picker.getByRole('button', checkMatches);
    const rows = picker.getAllByRole('checkbox');
    expect(submit).toBeDisabled();
    fireEvent.click(picker.getByRole('button', { name: /مورد اولِ آمادهٔ بررسی/ }));
    expect(rows[MAX_VERIFICATION_SELECTIONS]).toBeDisabled();
    fireEvent.click(picker.getByRole('button', { name: 'پاک کردن انتخاب‌ها' }));
    expect(rows[0]).toHaveAccessibleName(/MATCH-0/);
    fireEvent.click(rows[0]!);
    fireEvent.click(rows[MAX_VERIFICATION_SELECTIONS]!);
    fireEvent.click(submit);
    await screen.findByText(issued);
    const last = receiptTarget(MAX_VERIFICATION_SELECTIONS);
    expect(verifyPolicies).toHaveBeenCalledWith(
      review.assetId,
      [receiptTarget(0), last],
      expect.any(FormData),
    );
    expect(submit).toHaveTextContent('(۱)');
    fireEvent.click(submit);
    await screen.findByText('بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید.');
    expect(verifyPolicy).toHaveBeenCalledWith(
      review.assetId,
      last.policyId,
      last.token,
      expect.any(FormData),
    );
    expect(submit).toBeDisabled();
    expect(verifyPolicies).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('checks two receipt matches independently even when the second reply arrives first', async () => {
    const undated = `${match.message} تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.`;
    const mismatch =
      'مغایرت با نمونه در تاریخ پایان اعتبار. تاریخ‌های شروع و پایان اعتبار نیز بررسی شده‌اند.';
    let finish!: (value: InsuranceActions.VerificationState) => void;
    verifyPolicy
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({
        ...datedMatch,
        result: 'MISMATCH',
        message: mismatch,
        issuance: 'REVOKED',
      });
    const secondRefresh = { ...policyRefresh, policyId: 'INS-OTHER', token: 'signed-second-view' };
    await openMatches([
      { ...matchedPolicy, comparison: datedMatch.message },
      {
        ...matchedPolicy,
        comparison: undated,
        policyNumber: 'POL-16',
        href: '/assets/current#policy-def',
        period: {
          kind: 'FORM_DATES',
          validFrom: '2027-01-10T20:30:00Z',
          validTo: '2028-01-10T20:30:00Z',
        },
        verificationRefresh: secondRefresh,
      },
    ]);
    expect(screen.getAllByText(unavailableIssuance)).toHaveLength(2);
    expect(
      screen.getAllByText(/این بررسی پرداخت یا اعتبار فعلی پوشش را تأیید نمی‌کند/),
    ).toHaveLength(2);
    expect(verifyPolicy).not.toHaveBeenCalled();
    const first = screen.getByRole('button', checkMatch);
    const second = screen.getByRole('button', { name: 'بررسی دوبارهٔ صدور بیمه‌نامهٔ POL-16' });
    const revoked = 'طبق مدرک آفلاین، صدور این بیمه‌نامه لغو شده است.';
    expect(within(first.closest('li')!).getByText(datedMatch.message)).toBeVisible();
    expect(within(second.closest('li')!).getByText(undated)).toBeVisible();
    expect(
      screen.getAllByText(/این مقایسه صدور بیمه‌نامه یا ارتباط آن با رسید را تأیید نمی‌کند/),
    ).toHaveLength(2);
    fireEvent.click(first);
    expect(screen.queryByText(datedMatch.message)).toBeNull();
    expect(first).toBeDisabled();
    fireEvent.click(first);
    expect(verifyPolicy).toHaveBeenCalledTimes(1);
    fireEvent.click(second);
    expect(await within(second.closest('li')!).findByText(revoked)).toBeVisible();
    expect(first).toBeDisabled();
    await act(async () => finish({ ...match, issuance: 'ISSUED' }));
    expect(within(first.closest('li')!).getByText(issued)).toBeVisible();
    expect(within(second.closest('li')!).getByText(revoked)).toBeVisible();
    expect(within(second.closest('li')!).getByText(mismatch)).toBeVisible();
    expect(within(first.closest('li')!).queryByText(mismatch)).toBeNull();
    expect(screen.queryByText(undated)).toBeNull();
    expect(
      verifyPolicy.mock.calls.map(([asset, id, token, form]) => [
        asset,
        id,
        token,
        ...form.entries(),
      ]),
    ).toEqual(
      [policyRefresh, secondRefresh].map((binding) => [
        binding.assetId,
        binding.policyId,
        binding.token,
        [CSRF_FIELD, binding.csrfToken],
      ]),
    );
    expect(screen.queryByText(match.message)).toBeNull();
    expect(document.body.innerHTML).not.toContain(policyRefresh.token);
    expect(sessionStorage.length).toBe(0);
    expect(readPolicies).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('drops stale issuance, retries an outage and never infers issuance from a fixture match', async () => {
    verifyPolicy
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce({ ...match, issuance: 'ISSUED' })
      .mockResolvedValueOnce(datedMatch)
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    await openMatches([{ ...matchedPolicy, issuance: 'ISSUED' }]);
    const check = screen.getByRole('button', checkMatch);
    expect(screen.getByText(issued)).toBeVisible();
    fireEvent.click(check);
    expect(screen.queryByText(issued)).toBeNull();
    expect(await screen.findByText(unavailableIssuance)).toBeVisible();
    fireEvent.click(check);
    expect(await screen.findByText(issued)).toBeVisible();
    fireEvent.click(check);
    expect(await screen.findByText(unavailableIssuance)).toBeVisible();
    expect(screen.queryByText(issued)).toBeNull();
    expect(screen.getByText(datedMatch.message)).toBeVisible();
    fireEvent.click(check);
    expect(
      await screen.findByText('بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', checkMatch)).toBeNull();
    expect(screen.queryByText(datedMatch.message)).toBeNull();
    expect(screen.getByRole('heading', heading)).toBeVisible();
    expect(readPolicies).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('rechecks independent evidence from a recovered receipt without keeping stale links or dispatching', async () => {
    recovery.mockResolvedValueOnce(receipt);
    let finish!: (value: InsuranceActions.ReceiptPoliciesState) => void;
    readPolicies
      .mockResolvedValueOnce({
        kind: 'POLICIES',
        canResume: true,
        historyHref: '/assets/current?ctx=buyer#policies',
        policies: [
          {
            insurerName: 'بیمهٔ نمونه',
            policyNumber: 'HISTORY-17',
            period: { kind: 'EXACT' },
            status: 'EXPIRED',
            issuance: 'UNAVAILABLE',
            href: '/assets/current?ctx=buyer#policy-match',
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('private upstream details'));
    render(salePage(preview.offers, false));
    fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
    fireEvent.click(await screen.findByRole('button', lookup));
    const check = await screen.findByRole('button', policyLookup);
    expect(readPolicies).not.toHaveBeenCalled();
    fireEvent.click(check);
    const link = await screen.findByRole('link', { name: /HISTORY-17/ });
    expect(link).toHaveAccessibleName(/ادامهٔ بررسی در پرونده/);
    expect(link.closest('li')).toHaveTextContent('منقضی');
    expect(link.closest('li')).toHaveTextContent('مدرک معتبری برای بررسی صدور در دسترس نیست.');
    expect(screen.getByRole('link', policyHistory)).toBeVisible();
    expect(sessionStorage.length).toBe(0);
    fireEvent.click(check);
    expect(check).toBeDisabled();
    expect(check).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('link', policyHistory)).toBeNull();
    expect(screen.queryByText('HISTORY-17')).toBeNull();
    await act(async () => finish({ kind: 'REFUSED', reason: 'CSRF' }));
    expect(screen.getByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
    fireEvent.click(check);
    expect(await screen.findByText(/بررسی سوابق ممکن نشد/)).toBeVisible();
    expect(screen.queryByText(/private upstream details|HISTORY-17|verified-lookup/)).toBeNull();
    expect(screen.queryByRole('link', policyHistory)).toBeNull();
    expect(screen.getByRole('heading', heading)).toBeVisible();
    expect(readPolicies).toHaveBeenCalledTimes(3);
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps recovery separate from the direct offer and only looks up after explicit consent', async () => {
    recovery.mockResolvedValueOnce(receipt);
    render(salePage(preview.offers, false));
    const direct = { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' };
    expect(screen.getByRole('button', direct)).toBeVisible();
    expect(screen.queryByRole('button', lookup)).toBeNull();
    fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
    const button = await screen.findByRole('button', lookup);
    expect(recovery).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.queryByRole('button', direct)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'inspects an active policy for the recovered period without leaving the receipt (selection %s)',
    async (requireSelection) => {
      const earlier = { ...coverageWindow, validFrom: '2027-01-10T00:00:00Z' };
      const policy = {
        ...existingSalePolicy,
        validFrom: earlier.validFrom,
        validTo: coverageWindow.validFrom,
        historyAnchor: 'policy-other',
      };
      recovery.mockResolvedValueOnce({ ...receipt, window: earlier });
      const view = render(
        salePage(preview.offers, requireSelection, review.tokens, { kind: 'OK', data: [policy] }),
      );
      if (!requireSelection) fireEvent.click(screen.getByText('رسید خرید قبلی بیمه را ندارم'));
      fireEvent.click(await screen.findByRole('button', lookup));
      const link = within(await screen.findByRole('list', recoveredOverlaps)).getByRole('link', {
        name: /test-overlap.*برگهٔ جدید/,
      });
      expect(link).toHaveAttribute('href', overlapHref.replace('org-a', 'test-context'));
      expect(document.getElementById(policy.historyAnchor)).toHaveTextContent(policy.policyNumber);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      fireEvent.click(link);
      expect(screen.getByRole('heading', heading)).toBeVisible();
      expect(
        screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      expect(
        screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
      ).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();

      view.rerender(
        salePage(preview.offers, requireSelection, review.tokens, { kind: 'FORBIDDEN' }),
      );
      expect(screen.queryByRole('list', recoveredOverlaps)).toBeNull();
      expect(screen.queryByText(policy.policyNumber)).toBeNull();
      expect(screen.getByRole('heading', heading)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(readPolicies).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    },
  );

  it('rejects foreign, ambiguous and stale history on a recovered sale', async () => {
    const policy = receiptProps.overlapCandidates[0]!;
    function page(
      candidates: React.ComponentProps<typeof InsuranceReview>['overlapCandidates'],
      context = 'org-a',
    ): React.ReactElement {
      return (
        <VerificationProvider dossier={{ assetId: sale.assetId, context }}>
          <InsuranceReview {...saleProps} review={sale} overlapCandidates={candidates} />
        </VerificationProvider>
      );
    }

    recovery.mockResolvedValueOnce(receipt);
    const view = render(page([policy]));
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('list', recoveredOverlaps)).toBeVisible();
    for (const candidates of [
      [{ ...policy, href: overlapHref.replace('org-a', 'org-b') }],
      [{ ...policy, href: overlapHref.replace(sale.assetId, 'AST-OTHER') }],
      [{ ...policy, href: 'https://example.invalid' + overlapHref }],
      [{ ...policy, href: overlapHref.replace('#policy-other', '#policy-source') }],
      [{ ...policy, renewalReviewHref: renewalHref }],
      [policy, policy],
      [{ ...policy, coverage: otherCoverage }],
      [{ ...policy, start: policy.end, end: Date.parse(shiftedWindow.validTo) }],
      undefined,
    ]) {
      view.rerender(page(candidates));
      expect(screen.queryByRole('list', recoveredOverlaps)).toBeNull();
      expect(screen.queryByText(policy.policyNumber)).toBeNull();
      expect(screen.getByRole('heading', heading)).toBeVisible();
    }
    view.rerender(page([policy]));
    expect(screen.getByRole('list', recoveredOverlaps)).toBeVisible();
    view.rerender(page([{ ...policy, href: overlapHref.replace('org-a', 'org-b') }], 'org-b'));
    expect(screen.queryByRole('list', recoveredOverlaps)).toBeNull();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
  });

  it('finds a lost sale on demand after storage is cleared, without resubmitting an offer', async () => {
    sessionStorage.setItem('rasta:insurance:sale-scope', 'lost-reference');
    const first = render(salePage(preview.offers, true));
    expect(screen.queryByRole('button', lookup)).toBeNull();
    first.unmount();
    sessionStorage.clear();
    let finish!: (value: typeof receipt) => void;
    recovery.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(salePage(preview.offers, true));
    expect(recovery).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(screen.getByRole('button', lookup)).toBeDisabled();
    expect(screen.getByRole('button', lookup)).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    await act(async () => finish(receipt));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(receipt.offer.deductibleMinor)),
    ).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(recovery).toHaveBeenCalledWith(sale.assetId, sale.recoveryKey, expect.any(FormData));
    for (const [, , form] of recovery.mock.calls) {
      expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, sale.csrfToken]]);
    }
    expect(sessionStorage).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
    expect(screen.queryByRole('heading', heading)).toBeNull();
    for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(action).not.toHaveBeenCalled();
    expect(submitRenewalRecovery).not.toHaveBeenCalled();
  });

  it('retries during a quote outage and removes all receipt terms on an unverified result', async () => {
    recovery
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
    render(
      <AssetRecords
        now={new Date('2027-01-10T08:00:00Z')}
        inspections={{ kind: 'OK', data: [] }}
        policies={{ kind: 'OK', data: [] }}
        quoteLinks={{ assetId: sale.assetId, context: 'test-context', requireSelection: true }}
        renewal={undefined}
        quotes={{
          kind: 'UNAVAILABLE',
          status: 503,
          correlationId: 'test-outage',
          review: { ...sale, tokens: {} },
        }}
      />,
    );
    const history = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
    fireEvent.click(history.getByRole('button', lookup));
    expect(
      await screen.findByText(/پیگیری فعلاً ممکن نیست. نتیجهٔ خرید آزمایشی مشخص نیست/),
    ).toBeVisible();
    expect(screen.queryByText(/ریال/)).toBeNull();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(await screen.findByText(/درخواست یکتایی برای این دارایی تأیید نشد/)).toBeVisible();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(3);
    expect(action).not.toHaveBeenCalled();
    expect(refreshOffers).not.toHaveBeenCalled();
  });

  it('keeps current policy checks off recovered new sales', async () => {
    recovery.mockResolvedValueOnce(receipt);
    render(
      <VerificationProvider>
        <InsuranceReview
          {...saleProps}
          review={sale}
          refresh={policyRefresh}
          renewalHref={renewalHref}
        />
      </VerificationProvider>,
    );
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.queryByRole('group', policyStatus)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(screen.queryByRole('button', compare)).toBeNull();
    expect(verifyPolicy).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it('discards the prior owner’s terms when the scope changes and requires a recovery key', async () => {
    recovery.mockResolvedValueOnce(receipt);
    const page = render(<InsuranceReview {...saleProps} review={sale} />);
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    page.rerender(
      <InsuranceReview {...saleProps} review={{ ...sale, recoveryKey: 'other-owner' }} />,
    );
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(
      screen.queryByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeNull();
    page.rerender(<InsuranceReview {...saleProps} review={{ ...review, renewalPolicyId: null }} />);
    expect(screen.queryByRole('button', lookup)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });
});

describe('renewal after losing the tab receipt', () => {
  const lookup = { name: /پیگیری تمدید بدون رسید/ };
  const renewal = { ...review, renewalPolicyId: policyId, recoveryKey: 'scope', preview };
  const renewalProps = { samples, newSale: undefined, requireSelection: true };
  const receipt = {
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: { ...offer, premiumMinor: '9223372036854775806' },
  } as const;
  const heading = { name: 'رسید شبیه‌سازی ' + samples.sampleB };
  const recovery = jest.mocked(submitRenewalRecovery);
  const listRenewals = { name: /مشاهدهٔ رسیدهای ذخیره‌شدهٔ تمدید/ };
  const savedOnly = { name: /فقط رسیدهای ثبت‌شدهٔ تمدید/ };
  const unanswered = /یک درخواست تمدید آزمایشی هنوز بی‌پاسخ است/;
  const inspectPending = { name: /نمایش شرایط تمدید بی‌پاسخ، بدون استعلام/ };
  const reconcilePending = { name: /پیگیری تمدید بی‌پاسخ با همین شرایط ثبت‌شده/ };
  const pendingReview = {
    kind: 'PENDING_REVIEW',
    reference: 'encrypted-owner-review',
    sample: receipt.sample,
    window: receipt.window,
    offer: receipt.offer,
  } as const;

  it('requires separate owner actions to read the lost terms and reconcile exactly that attempt', async () => {
    const choices = ['sealed-earlier-price', 'sealed-later-price'];
    recovery
      .mockResolvedValueOnce({ kind: 'CHOICES', choices, unresolved: true })
      .mockResolvedValueOnce(pendingReview)
      .mockResolvedValueOnce(receipt);
    const page = render(
      <InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />,
    );
    fireEvent.click(screen.getByRole('button', savedOnly));
    const inspect = await screen.findByRole('button', inspectPending);
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expectNoReceipt(policyId);
    fireEvent.click(inspect);
    const reconcile = await screen.findByRole('button', reconcilePending);
    expect(reconcile.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(
      screen.getByRole('heading', { name: 'شرایط ثبت‌شدهٔ تمدید بی‌پاسخ ' + samples.sampleB }),
    ).toBeVisible();
    expect(screen.getByText(/نتیجهٔ این تمدید آزمایشی هنوز مشخص نیست/)).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(receipt.offer.deductibleMinor)),
    ).toBeVisible();
    expect(screen.queryByRole('button', policyLookup)).toBeNull();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByRole('group', { name: 'انتخاب رسید تمدید بیمه' })).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(2);
    for (const token of [...choices, pendingReview.reference]) {
      expect(page.container.innerHTML).not.toContain(token);
      expect(JSON.stringify(sessionStorage)).not.toContain(token);
    }
    fireEvent.click(reconcile);
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expect(screen.queryByText(unanswered)).toBeNull();
    expectReceiptRecord(policyId);
    expect(recovery.mock.calls.map((call) => call[3])).toEqual([
      'SAVED_CHOICES',
      { inspectPending: choices[0] },
      { reconcilePending: pendingReview.reference },
    ]);
    for (const [asset, prior, form] of recovery.mock.calls) {
      expect([asset, prior, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    ['EXPIRED', /مهلت بررسی شرایط تمدید بی‌پاسخ تمام شده است/],
    ['TERMS_CHANGED', /شرایط یا مبالغ بیمه‌نامه تغییر کرده است/],
    ['UNVERIFIED', /نتیجهٔ تمدید آزمایشی مشخص نیست. فهرست رسیدهای ذخیره‌شده/],
    ['DENIED', /اجازهٔ پیگیری این درخواست تمدید را ندارید/],
    ['UNAVAILABLE', /پیگیری فعلاً ممکن نیست. نتیجهٔ تمدید آزمایشی مشخص نیست/],
  ] as const)(
    'clears the recovered amounts and reconciliation action on %s',
    async (kind, message) => {
      recovery
        .mockResolvedValueOnce({ kind: 'CHOICES', choices: ['saved'], unresolved: true })
        .mockResolvedValueOnce(pendingReview)
        .mockResolvedValueOnce({ kind });
      render(<InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />);
      fireEvent.click(screen.getByRole('button', savedOnly));
      fireEvent.click(await screen.findByRole('button', inspectPending));
      fireEvent.click(await screen.findByRole('button', reconcilePending));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole('button', reconcilePending)).toBeNull();
      expect(screen.queryByRole('button', inspectPending)).toBeNull();
      if (kind === 'DENIED') expect(screen.queryByRole('button', savedOnly)).toBeNull();
      expectNoReceipt(policyId);
      expect(action).not.toHaveBeenCalled();
    },
  );

  it('shows the closed renewal window and still opens the selected saved receipt without reconciling', async () => {
    const choices = ['sealed-earlier-price', 'sealed-later-price'];
    const pendingOffer = { ...offer, premiumMinor: '9007199254740993' };
    const saved = { kind: 'CHOICES', choices, unresolved: true } as const;
    recovery
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce({
        kind: 'PENDING_REVIEW',
        renewalWindowClosed: true,
        sample: receipt.sample,
        window: receipt.window,
        offer: pendingOffer,
      })
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce({ ...receipt, unresolved: true });
    const page = render(
      <InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />,
    );
    fireEvent.click(screen.getByRole('button', savedOnly));
    const inspect = await screen.findByRole('button', inspectPending);
    expectNoReceipt(policyId);
    fireEvent.click(inspect);
    const message = await screen.findByText(/بازهٔ تمدید این بیمه‌نامه بسته است/);
    expect(message.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(message).toHaveTextContent(/نتیجهٔ تمدید آزمایشی هنوز مشخص نیست/);
    const pendingPrice = 'حق بیمهٔ نمونه ' + formatMoney(pendingOffer.premiumMinor);
    expect(screen.getByText(pendingPrice)).toBeVisible();
    expect(
      screen
        .queryAllByText(/ریال/)
        .map((node) => node.textContent)
        .filter((text) => text !== premiumLabel && text !== deductibleLabel),
    ).toEqual([pendingPrice, 'فرانشیز نمونه ' + formatMoney(pendingOffer.deductibleMinor)]);
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expect(screen.queryByRole('button', policyLookup)).toBeNull();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByText(/^رسید شبیه‌سازی|هیچ پرداختی انجام نشد/)).toBeNull();
    fireEvent.click(screen.getByRole('button', savedOnly));
    fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۲' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeVisible();
    expect(screen.queryByText(pendingPrice)).toBeNull();
    expect(screen.getByText(unanswered)).toBeVisible();
    expect(screen.queryByRole('button', reconcilePending)).toBeNull();
    expectReceiptRecord(policyId);
    expect(recovery.mock.calls.map((call) => call[3])).toEqual([
      'SAVED_CHOICES',
      { inspectPending: choices[0] },
      'SAVED_CHOICES',
      { choice: choices[1] },
    ]);
    for (const token of choices) {
      expect(page.container.innerHTML).not.toContain(token);
      expect(JSON.stringify(sessionStorage)).not.toContain(token);
    }
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps an unanswered attempt visible while choosing the only saved simulation', async () => {
    const choice = 'sealed-saved-renewal';
    recovery
      .mockResolvedValueOnce({ kind: 'CHOICES', choices: [choice], unresolved: true })
      .mockResolvedValueOnce({ ...receipt, unresolved: true });
    const page = render(
      <InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />,
    );
    fireEvent.click(screen.getByRole('button', savedOnly));
    const group = await screen.findByRole('group', { name: 'انتخاب رسید تمدید بیمه' });
    expect(group.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText(unanswered)).toHaveTextContent(/صدور بیمه‌نامه یا پرداخت نیستند/);
    expect(screen.queryByText(/ریال/)).toBeNull();
    expectNoReceipt(policyId);
    expect(page.container.innerHTML).not.toContain(choice);
    expect(screen.queryByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۲' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۱' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.getByText(unanswered)).toBeVisible();
    expectReceiptRecord(policyId);
    expect(recovery.mock.calls.map((call) => call[3])).toEqual(['SAVED_CHOICES', { choice }]);
    expect(action).not.toHaveBeenCalled();
    expect(page.container.innerHTML).not.toContain(choice);
    expect(JSON.stringify(sessionStorage)).not.toContain(choice);
  });

  it('discloses only the chosen original renewal after losing the reference and repricing', async () => {
    const choices = ['sealed-earlier-price', 'sealed-later-price'];
    recovery
      .mockResolvedValueOnce({ kind: 'UNVERIFIED' })
      .mockResolvedValueOnce({ kind: 'CHOICES', choices })
      .mockResolvedValueOnce(receipt);
    const page = render(
      <InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />,
    );
    fireEvent.click(screen.getByRole('button', lookup));
    const list = await screen.findByRole('button', listRenewals);
    expect(list.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(recovery).toHaveBeenCalledTimes(1);
    fireEvent.click(list);
    await screen.findByRole('group', { name: 'انتخاب رسید تمدید بیمه' });
    expect(screen.getByText(/حق بیمه و فرانشیز هر تمدید ممکن است متفاوت باشد/)).toBeVisible();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expectNoReceipt(policyId);
    expect(recovery).toHaveBeenCalledTimes(2);
    for (const token of choices) expect(page.container.innerHTML).not.toContain(token);
    fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۲' }));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expect(screen.getByText('رسید تمدید آزمایشی شمارهٔ ۲')).toBeVisible();
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(receipt.offer.deductibleMinor)),
    ).toBeVisible();
    expectReceiptRecord(policyId);
    expect(recovery.mock.calls.map((call) => call[3])).toEqual([
      undefined,
      'PRICE_CHOICES',
      { choice: choices[1] },
    ]);
    for (const [asset, prior, form] of recovery.mock.calls) {
      expect([asset, prior, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
    expect(sessionStorage).toHaveLength(0);
    expect(action).not.toHaveBeenCalled();
  });

  it('requires a new list after a choice expires and clears the list when access is denied', async () => {
    const choices = ['sealed-older-renewal', 'sealed-newer-renewal'];
    recovery
      .mockResolvedValueOnce({ kind: 'UNVERIFIED' })
      .mockResolvedValueOnce({ kind: 'CHOICES', choices })
      .mockResolvedValueOnce({ kind: 'EXPIRED' })
      .mockResolvedValueOnce({ kind: 'DENIED' });
    render(<InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />);
    fireEvent.click(screen.getByRole('button', lookup));
    fireEvent.click(await screen.findByRole('button', listRenewals));
    fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۱' }));
    expect(await screen.findByText(/مهلت انتخاب این رسید تمام شده است/)).toBeVisible();
    expect(screen.queryByRole('group', { name: 'انتخاب رسید تمدید بیمه' })).toBeNull();
    fireEvent.click(screen.getByRole('button', listRenewals));
    expect(await screen.findByText(/اجازهٔ پیگیری این درخواست تمدید را ندارید/)).toBeVisible();
    expect(screen.queryByRole('button', listRenewals)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expectNoReceipt(policyId);
    expect(recovery).toHaveBeenCalledTimes(4);
    expect(action).not.toHaveBeenCalled();
  });

  describe('lookup by the reviewed renewal', () => {
    const specific = { name: /پیگیری تمدید با همین شرایط/ };
    const recoverReview = jest.mocked(submitReviewedRenewalRecovery);

    function openReviewed(): ReturnType<typeof render> {
      action.mockResolvedValueOnce(freshSecond);
      const page = render(
        <InsuranceReview
          {...renewalProps}
          review={renewal}
          source={preview.current}
          renewalHref={renewalHref}
        />,
      );
      expect(screen.queryByRole('button', specific)).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      return page;
    }

    it('uses the reviewed terms for saved-only recovery and rejects a stale choice', async () => {
      const choices = ['sealed-saved-first', 'sealed-saved-second'];
      recoverReview
        .mockResolvedValueOnce({ kind: 'CHOICES', choices, unresolved: true })
        .mockResolvedValueOnce({ kind: 'TERMS_CHANGED' });
      const page = openReviewed();
      await screen.findByRole('button', specific);
      fireEvent.click(screen.getByRole('button', savedOnly));
      await screen.findByRole('group', { name: 'انتخاب رسید تمدید بیمه' });
      expect(screen.getByText(unanswered)).toBeVisible();
      const [asset, policy, reference, form, mode] = recoverReview.mock.calls[0]!;
      expect([asset, policy, reference, mode, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        freshSecond.recoveryReference,
        'SAVED_CHOICES',
        [CSRF_FIELD, review.csrfToken],
      ]);
      for (const token of [...choices, freshSecond.recoveryReference])
        expect(page.container.innerHTML).not.toContain(token);
      fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۲' }));
      expect(await screen.findByText(/شرایط یا مبالغ بیمه‌نامه تغییر کرده است/)).toBeVisible();
      expect(screen.queryByText(unanswered)).toBeNull();
      expect(screen.queryByRole('button', savedOnly)).toBeNull();
      expect(recoverReview.mock.calls[1]?.[4]).toEqual({ choice: choices[1] });
      expectNoReceipt(policyId);
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
    });

    it('explicitly checks an unanswered simulation before offering the complete receipt list', async () => {
      const choices = ['sealed-earlier-renewal', 'sealed-later-renewal'];
      recoverReview
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' })
        .mockResolvedValueOnce({ kind: 'CHOICES', choices })
        .mockResolvedValueOnce({ ...receipt, offer: freshSecond.offer });
      const page = openReviewed();
      const unresolved = { name: /پیگیری تمدید بی‌پاسخ/ };
      fireEvent.click(await screen.findByRole('button', specific));
      const reconcile = await screen.findByRole('button', unresolved);
      expect(reconcile.closest('[dir]')).toHaveAttribute('dir', 'rtl');
      expect(recoverReview).toHaveBeenCalledTimes(1);
      expect(recoverReview.mock.calls[0]?.[4]).toBe('REVIEW_WITH_CHOICES');
      expectNoReceipt(policyId);
      fireEvent.click(reconcile);
      await screen.findByRole('group', { name: 'انتخاب رسید تمدید بیمه' });
      expect(screen.queryByRole('button', unresolved)).toBeNull();
      expectNoReceipt(policyId);
      const [asset, policy, reference, form, mode] = recoverReview.mock.calls[1]!;
      expect([asset, policy, reference, mode, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        freshSecond.recoveryReference,
        'RECONCILE_WITH_CHOICES',
        [CSRF_FIELD, review.csrfToken],
      ]);
      for (const token of [...choices, freshSecond.recoveryReference])
        expect(page.container.innerHTML).not.toContain(token);
      fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۱' }));
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.getByText('رسید تمدید آزمایشی شمارهٔ ۱')).toBeVisible();
      expectReceiptRecord(policyId);
      expect(recoverReview.mock.calls[2]?.[4]).toEqual({ choice: choices[0] });
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('withholds choices and receipts when evidence for an unanswered renewal is unavailable', async () => {
      recoverReview
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' })
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      openReviewed();
      fireEvent.click(await screen.findByRole('button', specific));
      fireEvent.click(await screen.findByRole('button', { name: /پیگیری تمدید بی‌پاسخ/ }));
      expect(await screen.findByText(/نتیجهٔ درخواست بی‌پاسخ همچنان مشخص نیست/)).toBeVisible();
      expect(screen.queryByRole('group', { name: 'انتخاب رسید تمدید بیمه' })).toBeNull();
      expectNoReceipt(policyId);
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
      expect(recoverReview).toHaveBeenCalledTimes(2);
    });

    it('lets the owner choose one sealed renewal for this policy without exposing either choice', async () => {
      const choices = ['sealed-earlier-renewal', 'sealed-later-renewal'];
      recoverReview
        .mockResolvedValueOnce({ kind: 'CHOICES', choices })
        .mockResolvedValueOnce({ ...receipt, offer: freshSecond.offer });
      const page = openReviewed();
      fireEvent.click(await screen.findByRole('button', specific));
      const group = await screen.findByRole('group', { name: 'انتخاب رسید تمدید بیمه' });
      expect(group.closest('[dir]')).toHaveAttribute('dir', 'rtl');
      expect(group).toHaveTextContent('از قدیمی‌ترین به جدیدترین');
      expect(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۱' })).toBeVisible();
      expect(recoverReview).toHaveBeenCalledTimes(1);
      expect(recoverReview.mock.calls[0]?.[4]).toBe('REVIEW_WITH_CHOICES');
      expectNoReceipt(policyId);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      for (const token of [...choices, freshSecond.recoveryReference])
        expect(page.container.innerHTML).not.toContain(token);
      fireEvent.click(screen.getByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۲' }));
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.getByText('رسید تمدید آزمایشی شمارهٔ ۲')).toBeVisible();
      expectReceiptRecord(policyId);
      const [asset, policy, reference, form, mode] = recoverReview.mock.calls[1]!;
      expect([asset, policy, reference, mode, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        freshSecond.recoveryReference,
        { choice: choices[1] },
        [CSRF_FIELD, review.csrfToken],
      ]);
      readPolicies.mockResolvedValueOnce(foundPolicies);
      fireEvent.click(screen.getByRole('button', policyLookup));
      expect(await screen.findByText(foundPolicy.policyNumber, { exact: false })).toBeVisible();
      expect(readPolicies).toHaveBeenCalledWith(
        review.assetId,
        policyId,
        receipt.policyLookup,
        expect.any(FormData),
      );
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
      expect(submitNewSaleChoice).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('drops changed renewal choices and never guesses a replacement receipt', async () => {
      recoverReview
        .mockResolvedValueOnce({ kind: 'CHOICES', choices: ['earlier', 'later'] })
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      openReviewed();
      fireEvent.click(await screen.findByRole('button', specific));
      fireEvent.click(await screen.findByRole('button', { name: 'نمایش رسید تمدید شمارهٔ ۱' }));
      expect(await screen.findByText(/رسید تمدید انتخاب‌شده تأیید نشد/)).toBeVisible();
      expect(screen.queryByRole('group', { name: 'انتخاب رسید تمدید بیمه' })).toBeNull();
      expectNoReceipt(policyId);
      expect(screen.getByRole('button', specific)).toBeEnabled();
      expect(recoverReview).toHaveBeenCalledTimes(2);
      expect(recovery).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledTimes(1);
    });

    it('lets the user narrow an inconclusive automatic lookup without submitting a renewal', async () => {
      recovery.mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      action.mockResolvedValueOnce(freshSecond);
      recoverReview.mockResolvedValueOnce({ ...receipt, offer: freshSecond.offer });
      render(<InsuranceReview {...renewalProps} review={renewal} />);
      fireEvent.click(screen.getByRole('button', lookup));
      expect(await screen.findByText(/پیشنهاد قبلی را با همان مبالغ و دوره/)).toBeVisible();
      expect(recoverReview).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      fireEvent.click(await screen.findByRole('button', specific));
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(recoverReview).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(1);
      expect(sessionStorage).toHaveLength(0);
    });

    it('checks just the encrypted review and opens its policy evidence without confirming', async () => {
      recoverReview
        .mockResolvedValueOnce({ ...receipt, offer: freshSecond.offer })
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      const page = openReviewed();
      const check = await screen.findByRole('button', specific);
      expect(recoverReview).not.toHaveBeenCalled();
      expect(screen.getByRole('button', confirm)).toBeEnabled();
      expect(page.container.innerHTML).not.toContain(freshSecond.recoveryReference);
      fireEvent.click(check);
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      const [asset, prior, reference, form] = recoverReview.mock.calls[0]!;
      expect([asset, prior, reference, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        freshSecond.recoveryReference,
        [CSRF_FIELD, review.csrfToken],
      ]);
      expectReceiptRecord(policyId);
      readPolicies.mockResolvedValueOnce(foundPolicies);
      fireEvent.click(screen.getByRole('button', policyLookup));
      expect(await screen.findByText(foundPolicy.policyNumber, { exact: false })).toBeVisible();
      expect(readPolicies).toHaveBeenCalledWith(
        review.assetId,
        policyId,
        receipt.policyLookup,
        expect.any(FormData),
      );
      fireEvent.click(screen.getByRole('button', specific));
      expect(await screen.findByText(/درخواست یکتایی با این شرایط پیدا نشد/)).toBeVisible();
      expectNoReceipt(policyId);
      expect(screen.queryByText(foundPolicy.policyNumber, { exact: false })).toBeNull();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
      expect(submitNewSaleRecovery).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it.each([
      ['EXPIRED', /مهلت پیگیری با این بررسی/],
      ['DENIED', /اجازهٔ پیگیری این درخواست تمدید/],
      ['TERMS_CHANGED', /شرایط یا مبالغ بیمه‌نامه تغییر/],
      ['UNAVAILABLE', /پیگیری فعلاً ممکن نیست/],
    ] as const)(
      'explains %s without showing money or falling back to another attempt',
      async (kind, message) => {
        recoverReview.mockResolvedValueOnce({ kind });
        openReviewed();
        fireEvent.click(await screen.findByRole('button', specific));
        expect(await screen.findByText(message)).toBeVisible();
        expectNoReceipt(policyId);
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(screen.queryByRole('button', lookup)).toBeNull();
        expect(screen.queryByRole('link', renewalRecord)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
        expect(screen.queryByRole('button', specific)).toBeNull();
        expect(action).toHaveBeenCalledTimes(1);
        expect(recovery).not.toHaveBeenCalled();
        expect(readPolicies).not.toHaveBeenCalled();
      },
    );

    it('drops a delayed match after switching authenticated scope', async () => {
      let finish!: (value: typeof receipt) => void;
      recoverReview.mockImplementationOnce(
        () =>
          new Promise((done) => {
            finish = done;
          }),
      );
      const page = openReviewed();
      fireEvent.click(await screen.findByRole('button', specific));
      expect(screen.getByRole('button', specific)).toBeDisabled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      page.rerender(
        <InsuranceReview {...renewalProps} review={{ ...renewal, recoveryKey: 'other-scope' }} />,
      );
      await act(async () => finish(receipt));
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', specific)).toBeNull();
      expect(screen.queryByRole('button', policyLookup)).toBeNull();
      expect(screen.getByRole('button', lookup)).toBeEnabled();
      expect(action).toHaveBeenCalledTimes(1);
      expect(recovery).not.toHaveBeenCalled();
    });
  });

  it('rechecks the original policy after lost receipt recovery without replaying the sale', async () => {
    recovery.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(receipt);
    verifyPolicy
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce(match)
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    render(
      <VerificationProvider>
        <InsuranceReview {...renewalProps} review={renewal} refresh={policyRefresh} />
      </VerificationProvider>,
    );
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByText(/پیگیری فعلاً ممکن نیست/)).toBeVisible();
    expect(screen.queryByRole('group', policyStatus)).toBeNull();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    const status = within(screen.getByRole('group', policyStatus));
    expect(status.getByRole('status')).toHaveTextContent('اطلاعات نمونه در دسترس نیست.');
    expect(verifyPolicy).not.toHaveBeenCalled();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(match.message)).toBeVisible();
    expect(status.getByText(/پوشش فعلی را تغییر نمی‌دهد/)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
    ).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'بررسی دوبارهٔ وضعیت نمونهٔ بیمه‌نامهٔ فعلی' }),
    );
    expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
    expect(status.queryByText(match.message)).toBeNull();
    expect(status.queryByRole('button')).toBeNull();
    expect(verifyPolicy).toHaveBeenCalledTimes(3);
    for (const [asset, prior, token, form] of verifyPolicy.mock.calls) {
      expect([asset, prior, token, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        policyRefresh.token,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
    expect(recovery).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
    expect(submitNewSaleRecovery).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('isolates a late policy check when the owner of recovered history changes', async () => {
    const history = (recoveryKey: string, token: string): React.ReactElement => (
      <VerificationProvider>
        <HistoryReceipt
          review={renewal}
          recoveryKey={recoveryKey}
          samples={samples}
          allowPending
          refresh={{ ...policyRefresh, token }}
        />
      </VerificationProvider>
    );
    let finish!: (value: InsuranceActions.VerificationState) => void;
    verifyPolicy
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    recovery.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
    const page = render(history('owner-a', 'view-a'));
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    const check = screen.getByRole('button', checkPolicy);
    fireEvent.click(check);
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(verifyPolicy).toHaveBeenCalledTimes(1);
    page.rerender(history('owner-b', 'view-b'));
    expect(screen.queryByRole('group', policyStatus)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    await act(async () => finish(match));
    expect(screen.queryByText(match.message)).toBeNull();
    const status = within(screen.getByRole('group', policyStatus));
    expect(status.getByRole('status')).toHaveTextContent('اطلاعات نمونه در دسترس نیست.');
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
    expect(verifyPolicy.mock.calls.map(([, , token]) => token)).toEqual(['view-a', 'view-b']);
    expect(recovery).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it.each([{ assetId: 'AST-OTHER' }, { policyId: 'INS-OTHER' }, { csrfToken: 'stale' }])(
    'withholds a recovered policy check for a mismatched scope %o',
    async (mismatch) => {
      recovery.mockResolvedValueOnce(receipt);
      render(
        <VerificationProvider>
          <InsuranceReview
            {...renewalProps}
            review={renewal}
            refresh={{ ...policyRefresh, ...mismatch }}
          />
        </VerificationProvider>,
      );
      fireEvent.click(screen.getByRole('button', lookup));
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.queryByRole('group', policyStatus)).toBeNull();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
    },
  );

  it('only reads on demand, hides stale money on retry and never submits a selection', async () => {
    let resolve!: (value: typeof receipt) => void;
    let finishRetry!: (value: { kind: 'UNVERIFIED' }) => void;
    recovery
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            finishRetry = done;
          }),
      );
    render(<InsuranceReview {...renewalProps} review={renewal} renewalHref={renewalHref} />);
    expect(recovery).not.toHaveBeenCalled();
    expect(
      screen.getByText(/درخواست تازه‌ای برای شبیه‌سازی، صدور یا پرداخت ارسال نمی‌شود/),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(screen.getByRole('button', lookup)).toBeDisabled();
    expect(screen.getByRole('button', lookup)).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    await act(async () => resolve(receipt));
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expectReceiptRecord(policyId);
    expect(
      screen.getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
    ).toBeVisible();
    expect(
      screen.getByText('فرانشیز نمونه ' + formatMoney(receipt.offer.deductibleMinor)),
    ).toBeVisible();
    expect(screen.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', lookup));
    expect(screen.getByRole('button', lookup)).toBeDisabled();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    await act(async () => finishRetry({ kind: 'UNVERIFIED' }));
    expect(await screen.findByText(/درخواست یکتایی/)).toBeVisible();
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(2);
    for (const [asset, prior, form] of recovery.mock.calls) {
      expect([asset, prior, ...form.entries()]).toEqual([
        review.assetId,
        policyId,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
    expect(sessionStorage).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
    for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps expired policy history read-only and discards terms on scope change', async () => {
    const history = (key: string) => (
      <HistoryReceipt
        review={renewal}
        recoveryKey={key}
        renewalHref={renewalHref}
        samples={samples}
        allowPending
        policyNumber="test-policy"
      />
    );
    recovery.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('private-detail'));
    const page = render(history('scope'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', lookup));
    });
    expect(await screen.findByRole('heading', heading)).toBeVisible();
    expectReceiptRecord(policyId);
    page.rerender(history('another-scope'));
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', lookup));
    });
    expect(await screen.findByText(/پیگیری فعلاً ممکن نیست/)).toBeVisible();
    expect(screen.queryByText(/private-detail/)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('discards an outstanding receipt if the authenticated scope changes before the response', async () => {
    let resolve!: (value: typeof receipt) => void;
    recovery.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const page = render(<InsuranceReview {...renewalProps} review={renewal} />);
    fireEvent.click(screen.getByRole('button', lookup));
    page.rerender(
      <InsuranceReview {...renewalProps} review={{ ...renewal, recoveryKey: 'another-scope' }} />,
    );
    await act(async () => resolve(receipt));
    expect(screen.queryByRole('heading', heading)).toBeNull();
    expect(
      screen.queryByText(formatMoney(receipt.offer.premiumMinor), { exact: false }),
    ).toBeNull();
    expect(screen.getByRole('button', lookup)).toBeEnabled();
    expect(action).not.toHaveBeenCalled();
  });

  it('never offers policy discovery for new sales, unscoped reviews or a known pending reference', () => {
    const page = render(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...renewal, renewalPolicyId: null }}
      />,
    );
    expect(screen.queryByRole('button', lookup)).toBeNull();
    page.rerender(
      <InsuranceReview
        {...renewalProps}
        review={{ ...review, renewalPolicyId: policyId, preview }}
      />,
    );
    expect(screen.queryByRole('button', lookup)).toBeNull();
    sessionStorage.setItem('rasta:insurance:scope', 'existing-reference');
    page.rerender(<InsuranceReview {...renewalProps} review={renewal} />);
    expect(screen.queryByRole('button', lookup)).toBeNull();
    expect(recovery).not.toHaveBeenCalled();
  });

  it('requires a current session and exactly one valid CSRF field, never an issue payload', async () => {
    const { submitRenewalRecovery: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    const form = new FormData();
    const read = () => submit(review.assetId, policyId, form);
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    expect(await read()).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    form.set(CSRF_FIELD, review.csrfToken);
    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
    expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    form.append(CSRF_FIELD, review.csrfToken);
    expect(await read()).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    form.set(CSRF_FIELD, review.csrfToken);
    form.set(SUBMISSION_FIELD, 'forged');
    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
    expect(await read()).toEqual({ kind: 'UNAVAILABLE' });
    expect(recoverInsuranceRenewal).not.toHaveBeenCalled();
    form.delete(SUBMISSION_FIELD);
    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
    jest.mocked(recoverInsuranceRenewal).mockResolvedValueOnce(receipt);
    expect(await read()).toEqual(receipt);
    expect(recoverInsuranceRenewal).toHaveBeenCalledWith({}, review.assetId, policyId);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(reviewInsuranceQuote).not.toHaveBeenCalled();
  });
});

it.each([
  {
    scenario: 'contiguous dates',
    validFrom: '2027-01-11T00:00:00.000Z',
    message: 'شروع پیشنهاد با پایان بیمه‌نامهٔ فعلی هم‌زمان است.',
    available: true,
  },
  {
    scenario: 'a gap',
    validFrom: '2027-01-12T00:00:00Z',
    message: 'بین پایان بیمه‌نامهٔ فعلی و شروع پیشنهاد وقفه وجود دارد.',
    available: true,
  },
  {
    scenario: 'an unavailable offer date',
    validFrom: '',
    message: 'مقایسهٔ زمان پوشش در دسترس نیست.',
    available: false,
  },
])(
  'compares loaded renewal coverage before confirmation for $scenario',
  async ({ validFrom, message, available }) => {
    const period = { ...coverageWindow, validFrom };
    action.mockResolvedValueOnce({
      kind: 'REVIEWED',
      sample: 'sampleA',
      window: period,
      offer,
      confirmation: 'signed-renewal',
      recoveryReference: 'status-renewal',
    });
    render(
      <InsuranceReview
        requireSelection={false}
        samples={samples}
        newSale={undefined}
        review={{ ...review, recoveryKey: 'renewal-scope', renewalPolicyId: policyId, preview }}
        source={preview.current}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));

    const coverage = within(await screen.findByRole('group', { name: 'مقایسهٔ زمان پوشش تمدید' }));
    expect(coverage.getByText(/^پایان بیمه‌نامهٔ فعلی/)).toHaveTextContent(
      formatJalaliDateTime(preview.current.validTo),
    );
    const offerPeriod = coverage.getByText(/^دورهٔ پیشنهاد انتخاب‌شده/);
    if (available) {
      expect(offerPeriod).toHaveTextContent(formatJalaliDateTime(period.validFrom));
      expect(offerPeriod).toHaveTextContent(formatJalaliDateTime(period.validTo));
    } else {
      expect(offerPeriod).toHaveTextContent('در دسترس نیست.');
    }
    expect(coverage.getByText(message)).toBeVisible();
    expect(screen.getByRole('button', confirm)).toBeVisible();
    expect(action).toHaveBeenCalledTimes(1);
  },
);

it.each([null, policyId])(
  'holds the original request across refused retries without dispatch (policy %s)',
  async (renewalPolicyId) => {
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    const submissionId = 'sub_AAAAAAAAAAAAAAAAAAAA';
    const form = new FormData();
    form.set(SUBMISSION_FIELD, submissionId);
    form.set(CSRF_FIELD, review.csrfToken);
    for (const previous of [
      { kind: 'UNCONFIRMED', submissionId, correlationId: 'COR-FIRST' },
      {
        kind: 'IN_PROGRESS',
        submissionId,
        correlationId: 'COR-WAIT',
        values: {},
        retryAfterSeconds: 1,
      },
    ] as const) {
      const expected = {
        kind: 'UNCONFIRMED',
        submissionId,
        correlationId: previous.correlationId,
      };
      // @ts-expect-error A malformed action call can omit the form at runtime.
      expect(await submit(review.assetId, renewalPolicyId, previous)).toMatchObject(expected);
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      expect(await submit(review.assetId, renewalPolicyId, previous, form)).toMatchObject(expected);
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      const held = await submit(review.assetId, renewalPolicyId, previous, form);
      expect(held).toMatchObject(expected);
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      expect(await submit(review.assetId, renewalPolicyId, held, form)).toEqual(held);
    }
    expect(reviewInsuranceQuote).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
  },
);

type SaleOffers = Extract<InsuranceQuoteRead, { kind: 'OK' }>['data']['offers'];
function salePage(
  offers: SaleOffers,
  requireSelection: boolean,
  tokens: Partial<typeof review.tokens> = review.tokens,
  policies: React.ComponentProps<typeof AssetRecords>['policies'] = { kind: 'OK', data: [] },
  context = 'test-context',
): React.ReactElement {
  return (
    <AssetRecords
      now={new Date('2027-01-10T08:00:00Z')}
      inspections={{ kind: 'OK', data: [] }}
      policies={policies}
      quoteLinks={{ assetId: review.assetId, context, requireSelection }}
      renewal={undefined}
      quotes={{
        kind: 'OK',
        data: { source: 'FIXTURE', window: coverageWindow, offers },
        review: { ...review, recoveryKey: 'sale-scope', renewalPolicyId: null, tokens },
      }}
    />
  );
}

describe('recorded renewal premium ceiling', () => {
  const recorded = '9223372036854775806';
  const offers = {
    sampleA: { ...offer, premiumMinor: recorded },
    sampleB: { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '0' },
  };
  function page(premiumMinor: string | null, renewalPolicyId = policyId): React.ReactElement {
    return (
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{
          ...review,
          renewalPolicyId,
          preview: { ...preview, current: { ...preview.current, premiumMinor }, offers },
        }}
      />
    );
  }

  function expectNoChoice(): void {
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  }

  it('keeps the deductible, accepts equality and excludes a one-rial excess without rounding', () => {
    render(page(recorded));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    setCeiling(deductibleLabel, '۳۴٬۹۹۹');
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', usePremium));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(recorded);
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('۳۴٬۹۹۹');
    expect(screen.getByText(/هیچ‌یک از پیشنهادهای موجود/)).toBeVisible();
    expectNoChoice();
    setCeiling(deductibleLabel, '۳۵٬۰۰۰');
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
    expectNoChoice();
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    fireEvent.click(screen.getByRole('button', clearPremium));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('۳۵٬۰۰۰');
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expectNoChoice();
  });

  it('keeps the policy premium linked only when adjusting the deductible alone', () => {
    const { rerender } = render(page(recorded));
    fireEvent.click(screen.getByRole('button', usePremium));
    setCeiling(deductibleLabel, '۳۴٬۹۹۹');
    fireEvent.click(screen.getByRole('button', adjustA));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(recorded);
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
    expectNoChoice();
    rerender(page(null));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');

    rerender(page(recorded));
    fireEvent.click(screen.getByRole('button', usePremium));
    setCeiling(deductibleLabel, '۳۴٬۹۹۹');
    const raise = screen.getByRole('button', adjustB);
    expect(raise).toHaveTextContent('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال');
    fireEvent.click(raise);
    rerender(page(null));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('9223372036854775807');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('۳۴٬۹۹۹');
    expectNoChoice();
  });

  it('does not default to the first renewal when the last ceiling is cleared', () => {
    render(page(recorded));
    setCeiling(premiumLabel, recorded);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    setCeiling(premiumLabel, '');
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expectNoChoice();
  });

  it('resets on a policy switch and distinguishes zero from an absent or refreshed premium', () => {
    const { rerender } = render(page(recorded));
    fireEvent.click(screen.getByRole('button', usePremium));
    setCeiling(deductibleLabel, '0');
    rerender(page(recorded, 'INS-OTHER'));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('');
    rerender(page('0', 'INS-OTHER'));
    fireEvent.click(screen.getByRole('button', usePremium));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('0');
    expectNoChoice();
    setCeiling(deductibleLabel, '35000');
    rerender(page(null, 'INS-OTHER'));
    expect(screen.queryByRole('button', usePremium)).toBeNull();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
    setCeiling(premiumLabel, recorded);
    rerender(page('0', 'INS-OTHER'));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(recorded);
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expectNoChoice();
  });
});

describe('new-sale choices', () => {
  const second = { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '0' };
  const offers = { sampleA: offer, sampleB: second };
  const firstTerms = 'حق بیمه ۵۰۰٬۰۰۰ ریال فرانشیز ۳۵٬۰۰۰ ریال';
  const secondTerms = 'حق بیمه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال فرانشیز ۰ ریال';
  const reviewB = { name: 'بررسی پیشنهاد ' + samples.sampleB };
  const reviewA = { name: 'بررسی پیشنهاد ' + samples.sampleA };
  const noMatch = /هیچ‌یک از پیشنهادهای موجود با سقف‌های واردشده/;
  const excessTable = { name: 'مبلغ مازاد بر سقف‌ها برای هر پیشنهاد' };

  function excessRows(): string[][] {
    const table = within(screen.getByRole('table', excessTable));
    return table
      .getAllByRole('row')
      .map((row) => Array.from(row.children, (cell) => cell.textContent ?? ''));
  }

  it('shows exact excesses for conflicting ceilings without selecting or submitting an offer', () => {
    render(salePage(offers, true));
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    setCeiling(premiumLabel, '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶');
    expect(screen.queryByRole('table', excessTable)).toBeNull();
    setCeiling(deductibleLabel, '٣٤٩٩٧');
    expect(excessRows()).toEqual([
      ['بیمه‌گر', 'مازاد حق بیمه', 'مازاد فرانشیز'],
      [samples.sampleA, '۰ ریال', '۳ ریال'],
      [samples.sampleB, '۱ ریال', '۰ ریال'],
    ]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    setCeiling(premiumLabel, '0');
    expect(excessRows().slice(1)).toEqual([
      [samples.sampleA, '۵۰۰٬۰۰۰ ریال', '۳ ریال'],
      [samples.sampleB, '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال', '۰ ریال'],
    ]);
    setCeiling(premiumLabel, '500000');
    setCeiling(deductibleLabel, '35000');
    expect(screen.queryByRole('table', excessTable)).toBeNull();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('button', reviewA)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  describe('refreshing a new sale before review', () => {
    const updated = { ...offer, premiumMinor: '499999', deductibleMinor: '34999' };
    const fresh = {
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: { ...offer, premiumMinor: '500001' }, sampleB: updated },
      },
      tokens: { sampleA: 'fresh-a', sampleB: 'fresh-b' },
    } as const;
    const reviewed = {
      kind: 'REVIEWED',
      sample: 'sampleB',
      window: shiftedWindow,
      offer: updated,
      confirmation: 'fresh-confirmation',
      recoveryReference: 'fresh-reference',
    } as const;

    const offline = {
      sampleA: { status: 'UNAVAILABLE' },
      sampleB: { status: 'UNAVAILABLE' },
    } as const;

    it('retains the original window through an outage and requires selection of the sole recovered offer', async () => {
      refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce({
        ...fresh,
        quote: { ...fresh.quote, offers: { sampleA: offline.sampleA, sampleB: updated } },
        tokens: { sampleB: fresh.tokens.sampleB },
      });
      action.mockResolvedValueOnce(reviewed).mockResolvedValueOnce({
        kind: 'SIMULATED',
        sample: reviewed.sample,
        window: reviewed.window,
        offer: reviewed.offer,
        policyLookup: 'verified-lookup',
      });
      const { container } = render(salePage(offline, false, {}));
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      const choice = await screen.findByRole('radio', { name: samples.sampleB });
      expect(refreshOffers).toHaveBeenCalledTimes(2);
      for (const [asset, renewal, key, form] of refreshOffers.mock.calls) {
        expect([asset, renewal, key]).toEqual([review.assetId, null, 'sale-scope']);
        expect([...form]).toEqual([[CSRF_FIELD, review.csrfToken]]);
      }
      expect(screen.getByText(/تاریخ شروع و پایان پوشش تغییر کرده است/)).toBeVisible();
      expect(choice).toHaveAccessibleDescription('حق بیمه ۴۹۹٬۹۹۹ ریال فرانشیز ۳۴٬۹۹۹ ریال');
      expect(choice).not.toBeChecked();
      expect(screen.queryByRole('button', reviewB)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(choice);
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', reviewB));
      const confirmation = await screen.findByRole('button', confirm);
      expect([...reviewCall(0)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, fresh.tokens.sampleB],
      ]);
      expect(sessionStorage).toHaveLength(0);
      fireEvent.click(confirmation);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, reviewed.confirmation],
      ]);
      expect(action).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem('rasta:insurance:sale-scope')).toBeNull();
      expect(sessionStorage.getItem('rasta:insurance:sale-scope:receipt')).toBe(
        JSON.stringify([reviewed.recoveryReference]),
      );
    });

    it('retains the sale period with only a comparison-only survivor until a signed offer is chosen', async () => {
      const saleCapabilities = { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' } as const;
      const quote = {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { sampleA: offer, sampleB: offline.sampleB },
        saleCapabilities,
      } as const;
      refreshOffers
        .mockResolvedValueOnce({ kind: 'COMPARISON', quote, tokens: {} })
        .mockResolvedValueOnce({
          ...fresh,
          quote: { ...fresh.quote, saleCapabilities },
          tokens: { sampleB: fresh.tokens.sampleB },
        });
      action.mockResolvedValueOnce(reviewed);
      const { container } = render(
        <AssetRecords
          now={new Date('2027-01-10T08:00:00Z')}
          inspections={{ kind: 'OK', data: [] }}
          policies={{ kind: 'OK', data: [] }}
          quoteLinks={{ assetId: review.assetId, context: 'test-context', requireSelection: false }}
          renewal={undefined}
          quotes={{
            kind: 'OK',
            data: quote,
            review: { ...review, recoveryKey: 'sale-scope', renewalPolicyId: null, tokens: {} },
          }}
        />,
      );
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(screen.queryByRole('radio')).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/پیشنهاد تازهٔ .* فقط برای مقایسه است/)).toBeVisible();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      const choice = await screen.findByRole('radio', { name: samples.sampleB });
      expect(refreshOffers).toHaveBeenCalledTimes(2);
      for (const [asset, renewal, key, form] of refreshOffers.mock.calls) {
        expect([asset, renewal, key]).toEqual([review.assetId, null, 'sale-scope']);
        expect([...form]).toEqual([[CSRF_FIELD, review.csrfToken]]);
      }
      expect(screen.getByText(/تاریخ شروع و پایان پوشش تغییر کرده است/)).toBeVisible();
      const period = screen.getByText(/پوشش تازهٔ پیشنهادی/);
      expect(period).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
      expect(period).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validTo));
      expect(screen.getAllByRole('radio')).toHaveLength(1);
      expect(choice).not.toBeChecked();
      expect(choice).toHaveAccessibleDescription('حق بیمه ۴۹۹٬۹۹۹ ریال فرانشیز ۳۴٬۹۹۹ ریال');
      expect(screen.queryByRole('button', reviewB)).toBeNull();
      fireEvent.click(choice);
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', reviewB));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect([...reviewCall(0)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, fresh.tokens.sampleB],
      ]);
    });

    it('discards a late recovery after policy history access is lost', async () => {
      let finish!: (value: InsuranceActions.ComparisonState) => void;
      refreshOffers.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const forbidden = salePage(offline, false, {}, { kind: 'FORBIDDEN' });
      const { container, rerender } = render(forbidden);
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      rerender(salePage(offline, false, {}));
      fireEvent.click(screen.getByRole('button', refreshComparison));
      rerender(forbidden);
      expect(screen.getByText(/با دسترسی فعلی به سوابق بیمه/)).toBeVisible();
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      rerender(salePage(offline, false, {}));
      await act(async () => finish(fresh));
      expect(screen.queryByRole('radio')).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      expect(screen.getByRole('button', refreshComparison)).toBeEnabled();
      expect(action).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('requires both signed offers to refresh a complete sale', () => {
      render(salePage(offers, true, { sampleA: review.tokens.sampleA }));
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
    });

    it('can refresh with no matching offer and recalculates both excesses from fresh amounts', async () => {
      refreshOffers.mockResolvedValueOnce(fresh);
      render(salePage(offers, true));
      setCeiling(premiumLabel, '499998');
      setCeiling(deductibleLabel, '34998');
      expect(screen.queryByRole('radio')).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/تاریخ شروع و پایان پوشش تغییر کرده است/)).toBeVisible();
      expect(excessRows().slice(1)).toEqual([
        [samples.sampleA, '۳ ریال', '۲ ریال'],
        [samples.sampleB, '۱ ریال', '۱ ریال'],
      ]);
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(screen.getByRole('button', refreshComparison)).toBeEnabled();
      expect(action).not.toHaveBeenCalled();
    });

    it.each(['before', 'during'])(
      'prioritizes a pending sale discovered %s refresh',
      async (when) => {
        const pending = (): void =>
          sessionStorage.setItem('rasta:insurance:sale-scope', 'pending-status');
        refreshOffers.mockImplementationOnce(async () => {
          pending();
          return fresh;
        });
        const { container } = render(salePage(offers, false));
        if (when === 'before') pending();
        fireEvent.click(screen.getByRole('button', refreshComparison));
        expect(await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
        expect(refreshOffers).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
        expect(screen.queryByRole('button', refreshComparison)).toBeNull();
        expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
        expect(action).not.toHaveBeenCalled();
      },
    );

    it('reapplies local ceilings to changed terms and requires a new selection, review and confirmation', async () => {
      refreshOffers.mockResolvedValueOnce(fresh);
      action.mockResolvedValueOnce(reviewed);
      render(salePage(offers, false));
      setCeiling(premiumLabel, '۵۰۰٬۰۰۰');
      setCeiling(deductibleLabel, '٣٥٠٠٠');
      fireEvent.click(screen.getByRole('button', refreshComparison));

      const choice = await screen.findByRole('radio', { name: samples.sampleB });
      expect(refreshOffers).toHaveBeenCalledTimes(1);
      expect(refreshOffers).toHaveBeenCalledWith(
        review.assetId,
        null,
        'sale-scope',
        expect.any(FormData),
      );
      expect([...refreshOffers.mock.calls[0]![3]]).toEqual([[CSRF_FIELD, review.csrfToken]]);
      expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('۵۰۰٬۰۰۰');
      expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('٣٥٠٠٠');
      expect(screen.getByText(/تاریخ شروع و پایان پوشش تغییر کرده است/)).toBeVisible();
      expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
      expect(choice).toHaveAccessibleDescription('حق بیمه ۴۹۹٬۹۹۹ ریال فرانشیز ۳۴٬۹۹۹ ریال');
      expect(choice).not.toBeChecked();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(choice);
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', reviewB));
      const confirmation = await screen.findByRole('button', confirm);
      expect([...reviewCall(0)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, fresh.tokens.sampleB],
      ]);
      expect(confirmation.closest('form')).toHaveFormValues({
        [SUBMISSION_FIELD]: reviewed.confirmation,
      });
      expect(action).toHaveBeenCalledTimes(1);
      expect(sessionStorage).toHaveLength(0);
    });

    it('drops a selected provider on partial failure and clears the replacement selection on retry', async () => {
      refreshOffers
        .mockResolvedValueOnce({
          kind: 'COMPARISON',
          quote: { ...fresh.quote, offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } } },
          tokens: { sampleA: 'partial-a' },
        })
        .mockResolvedValueOnce(fresh);
      const { container } = render(salePage(offers, true));
      setCeiling(deductibleLabel, '35000');
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      expect(screen.getByRole('button', reviewB)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/)).toBeVisible();
      expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      const remaining = screen.getByRole('radio', { name: samples.sampleA });
      expect(remaining).not.toBeChecked();
      fireEvent.click(remaining);
      expect(screen.getByRole('button', reviewA)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
      expect(screen.getByRole('button', refreshComparison)).toBeEnabled();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });

    it('never restores old signed choices on transport failure or allows retry after refusal', async () => {
      refreshOffers
        .mockRejectedValueOnce(new Error('private refresh error'))
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      const { container } = render(salePage(offers, false));
      expect(screen.getByRole('button', reviewA)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      expect(screen.queryByText(/private refresh error/)).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });

    it.each(['context', 'authorization'] as const)(
      'discards late results and ceilings after a change of %s',
      async (change) => {
        let finish!: (value: InsuranceActions.ComparisonState) => void;
        refreshOffers.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const { container, rerender } = render(salePage(offers, true));
        setCeiling(premiumLabel, '500000');
        setCeiling(deductibleLabel, '35000');
        fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
        fireEvent.click(screen.getByRole('button', refreshComparison));
        expect(screen.getByText('در حال دریافت پیشنهادهای تازه…')).toBeVisible();
        expect(screen.queryByRole('button', refreshComparison)).toBeNull();
        expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
        rerender(
          change === 'context'
            ? salePage(offers, true, review.tokens, undefined, 'other-context')
            : salePage(offers, true, review.tokens, { kind: 'FORBIDDEN' }),
        );
        if (change === 'authorization') {
          expect(screen.getByText(/با دسترسی فعلی به سوابق بیمه/)).toBeVisible();
          expect(screen.queryByRole('button', refreshComparison)).toBeNull();
          expect(screen.queryByRole('radio')).toBeNull();
          expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
          rerender(salePage(offers, true));
          expect(screen.queryByRole('radio')).toBeNull();
          refreshOffers.mockResolvedValueOnce({
            ...fresh,
            quote: { ...fresh.quote, window: coverageWindow, offers },
            tokens: { sampleA: 'latest-a', sampleB: 'latest-b' },
          });
          fireEvent.click(screen.getByRole('button', refreshComparison));
          expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
        }
        await act(async () => finish(fresh));
        expect(screen.queryByText(/تاریخ شروع و پایان پوشش تغییر کرده است/)).toBeNull();
        const currentChoice = screen.getByRole('radio', { name: samples.sampleB });
        expect(currentChoice).toHaveAccessibleDescription(secondTerms);
        expect(currentChoice).not.toBeChecked();
        expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
        expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('');
        expect(screen.queryByRole('button', reviewA)).toBeNull();
        if (change === 'authorization') {
          fireEvent.click(currentChoice);
          expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toHaveValue(
            'latest-b',
          );
        }
        expect(action).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['complete', offers, review.tokens],
      ['outage', offline, {}],
    ] as const)(
      'withholds confirmation if the review no longer matches the refreshed deductible (%s)',
      async (_start, original, tokens) => {
        refreshOffers.mockResolvedValueOnce(fresh);
        action.mockResolvedValueOnce({
          ...reviewed,
          offer: { ...updated, deductibleMinor: '35000' },
        });
        const { container } = render(salePage(original, false, tokens));
        fireEvent.click(screen.getByRole('button', refreshComparison));
        fireEvent.click(await screen.findByRole('radio', { name: samples.sampleB }));
        fireEvent.click(screen.getByRole('button', reviewB));
        expect(await screen.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeVisible();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage).toHaveLength(0);
      },
    );
  });

  it('adjusts both exceeded ceilings locally and requires fresh selection, review and confirmation', async () => {
    const terms = { kind: 'REVIEWED', sample: 'sampleA', window: coverageWindow, offer } as const;
    action
      .mockResolvedValueOnce({
        ...terms,
        confirmation: 'prior-confirmation',
        recoveryReference: 'prior-status',
      })
      .mockResolvedValueOnce({
        ...terms,
        confirmation: 'fresh-confirmation',
        recoveryReference: 'fresh-status',
      });
    render(salePage(offers, true));
    const radioA = () => screen.getByRole('radio', { name: samples.sampleA });
    fireEvent.click(radioA());
    fireEvent.click(screen.getByRole('button', reviewA));
    fireEvent.click(await screen.findByRole('button', discard));
    fireEvent.click(radioA());
    setCeiling(premiumLabel, '۰');
    setCeiling(deductibleLabel, '۳۴٬۹۹۹');
    const button = screen.getByRole('button', adjustA);
    expect(button).toHaveTextContent(/۵۰۰٬۰۰۰ ریال.*۳۵٬۰۰۰ ریال/);
    fireEvent.click(button);
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(offer.premiumMinor);
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue(
      offer.deductibleMinor,
    );
    expect(screen.queryByRole('button', adjust)).toBeNull();
    expect(radioA()).toHaveFocus();
    expect(radioA()).not.toBeChecked();
    expect(screen.queryByRole('button', reviewA)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(radioA());
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewA));
    const confirmation = await screen.findByRole('button', confirm);
    expect(confirmation.closest('form')).toHaveFormValues({
      [SUBMISSION_FIELD]: 'fresh-confirmation',
    });
    expect(action).toHaveBeenCalledTimes(2);
    for (const [, , , form] of action.mock.calls) {
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleA],
      ]);
    }
    expect(sessionStorage.length).toBe(0);
  });

  it('adjusts only the requested excess and keeps the other input verbatim without dispatch', () => {
    render(salePage(offers, false));
    const premium = '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶';
    const deductible = '٣٤٩٩٧';
    setCeiling(premiumLabel, premium);
    setCeiling(deductibleLabel, deductible);
    fireEvent.click(screen.getByRole('button', adjustB));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(second.premiumMinor);
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue(deductible);
    expect(screen.getByRole('button', reviewB)).toBeVisible();
    expect(screen.queryByRole('button', adjust)).toBeNull();
    setCeiling(premiumLabel, premium);
    fireEvent.click(screen.getByRole('button', adjustA));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(premium);
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue(
      offer.deductibleMinor,
    );
    expect(screen.getByRole('button', reviewA)).toBeVisible();
    setCeiling(premiumLabel, '0');
    fireEvent.click(screen.getByRole('button', adjustB));
    expect(screen.getByRole('button', reviewA)).toBeVisible();
    expect(screen.getByRole('button', reviewB)).toHaveFocus();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('offers adjustments only for available signed samples and preserves an unbounded limit', () => {
    const { rerender } = render(salePage({ ...offers, sampleB: { status: 'UNAVAILABLE' } }, true));
    setCeiling(premiumLabel, '0');
    expect(screen.queryByRole('button', adjustB)).toBeNull();
    fireEvent.click(screen.getByRole('button', adjustA));
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('');
    rerender(salePage(offers, true, { sampleB: review.tokens.sampleB }));
    setCeiling(premiumLabel, '0');
    expect(screen.queryByRole('button', adjustA)).toBeNull();
    expect(screen.getByRole('button', adjustB)).toBeVisible();
    expect(action).not.toHaveBeenCalled();
  });

  it('applies both inclusive ceilings exactly, including zero and a one-rial difference above safe integer precision', () => {
    render(salePage(offers, false));
    expect(screen.queryByRole('button', usePremium)).toBeNull();
    setCeiling(premiumLabel, '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶');
    expect(screen.queryByRole('button', reviewB)).toBeNull();
    expect(screen.getByRole('button', reviewA)).toHaveAccessibleDescription(firstTerms);
    setCeiling(deductibleLabel, '٣٤٩٩٩');
    expect(screen.getByText(noMatch)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    setCeiling(deductibleLabel, '۳۵٬۰۰۰');
    setCeiling(premiumLabel, '500,000');
    expect(screen.getByRole('button', reviewA)).toHaveAccessibleDescription(firstTerms);
    setCeiling(premiumLabel, '499999');
    expect(screen.getByText(noMatch)).toBeVisible();
    setCeiling(deductibleLabel, '۰');
    setCeiling(premiumLabel, '9223372036854775807');
    expect(screen.getByRole('button', reviewB)).toHaveAccessibleDescription(secondTerms);
    expect(screen.queryByRole('button', reviewA)).toBeNull();
    setCeiling(premiumLabel, '');
    setCeiling(deductibleLabel, '');
    expect(screen.getAllByRole('button', { name: /^بررسی پیشنهاد/ })).toHaveLength(2);
    expect(action).not.toHaveBeenCalled();
  });

  it('blocks malformed, negative, fractional or overflowing limits without silently dropping the constraint', () => {
    render(salePage(offers, false));
    for (const invalid of ['-1', '1e6', '۲٫۵', '500,00', '9223372036854775808']) {
      setCeiling(premiumLabel, invalid);
      expect(screen.getByRole('textbox', { name: premiumLabel })).toBeInvalid();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(screen.queryByText(noMatch)).toBeNull();
      expect(screen.queryByRole('button', adjust)).toBeNull();
      expect(screen.queryByRole('table', excessTable)).toBeNull();
    }
    setCeiling(premiumLabel, '');
    setCeiling(deductibleLabel, '1.0');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toBeInvalid();
    expect(screen.queryByRole('button', reviewB)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('ignores a withdrawn sample and cannot submit the remaining unsigned match', () => {
    const { rerender } = render(salePage({ ...offers, sampleB: { status: 'UNAVAILABLE' } }, false));
    setCeiling(deductibleLabel, '0');
    expect(screen.getByText(noMatch)).toBeVisible();
    expect(excessRows().slice(1)).toEqual([[samples.sampleA, 'بدون سقف', '۳۵٬۰۰۰ ریال']]);
    rerender(salePage(offers, false, { sampleA: review.tokens.sampleA }));
    setCeiling(deductibleLabel, '0');
    expect(screen.getByText(/بررسی پیشنهادهای مطابق با سقف‌ها در دسترس نیست/)).toBeVisible();
    expect(screen.queryByRole('table', excessTable)).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('clears stale choices and sends only the explicitly reviewed matching baseline and CSRF', async () => {
    action.mockResolvedValueOnce({
      kind: 'REVIEWED',
      sample: 'sampleB',
      window: coverageWindow,
      offer: second,
      confirmation: 'signed-b',
      recoveryReference: 'status-b',
    });
    render(salePage(offers, true));
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    setCeiling(deductibleLabel, '0');
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    const radio = screen.getByRole('radio', { name: samples.sampleB });
    expect(radio).not.toBeChecked();
    expect(screen.queryByRole('button', reviewB)).toBeNull();
    fireEvent.click(radio);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', reviewB));
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    expect(screen.queryByRole('textbox', { name: deductibleLabel })).toBeNull();
    const [assetId, policy, , form] = reviewCall(0);
    expect([assetId, policy]).toEqual([review.assetId, null]);
    expect(Array.from(form.entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, review.tokens.sampleB],
    ]);
    fireEvent.click(screen.getByRole('button', discard));
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('0');
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.length).toBe(0);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit choice for a single matching renewal and resets ceilings across scopes', () => {
    const page = (recoveryKey: string) => (
      <InsuranceReview
        {...choiceProps}
        newSale={{ window: coverageWindow, offers }}
        requireSelection={false}
        review={{ ...review, recoveryKey, renewalPolicyId: policyId, preview }}
      />
    );
    const { rerender } = render(page('scope-a'));
    setCeiling(premiumLabel, '499999');
    setCeiling(deductibleLabel, '35000');
    expect(excessRows().slice(1)).toEqual([
      [samples.sampleA, '۱ ریال', '۰ ریال'],
      [samples.sampleB, '۱۰٬۰۰۱ ریال', '۰ ریال'],
    ]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', adjustA));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('500000');
    expect(screen.queryByRole('button', adjust)).toBeNull();
    expect(screen.queryByRole('table', excessTable)).toBeNull();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
    expect(screen.queryByRole('button', reviewA)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    expect(screen.getByRole('button', reviewA)).toBeVisible();
    rerender(page('scope-b'));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(action).not.toHaveBeenCalled();
  });

  it('can compare read-only offers without exposing any review or persisting ceilings across contexts', () => {
    const page = (context: string) => (
      <AssetRecords
        now={new Date('2027-01-10T08:00:00Z')}
        inspections={{ kind: 'OK', data: [] }}
        policies={{ kind: 'OK', data: [] }}
        quoteLinks={{ assetId: review.assetId, context }}
        renewal={undefined}
        quotes={{ kind: 'OK', data: { source: 'FIXTURE', window: coverageWindow, offers } }}
      />
    );
    const { rerender } = render(page('context-a'));
    expect(screen.queryByRole('button', usePremium)).toBeNull();
    setCeiling(deductibleLabel, '0');
    const matches = screen.getByText(/پیشنهادهای مطابق با سقف‌ها/);
    expect(matches).toHaveTextContent(samples.sampleB);
    expect(matches).not.toHaveTextContent(samples.sampleA);
    setCeiling(premiumLabel, '0');
    expect(screen.getByRole('table', excessTable)).toBeVisible();
    expect(screen.queryByRole('button', adjust)).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    rerender(page('context-b'));
    expect(screen.queryByRole('table', excessTable)).toBeNull();
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('');
    expect(action).not.toHaveBeenCalled();
  });

  it('describes each direct review button with its own exact amounts', () => {
    render(salePage(offers, false));
    expect(
      screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }),
    ).toHaveAccessibleDescription(firstTerms);
    expect(screen.getByRole('button', reviewB)).toHaveAccessibleDescription(secondTerms);
    expect(screen.queryByRole('button', confirm)).toBeNull();
  });

  it.each([true, false])('omits unavailable or unsigned offers (selection %s)', (select) => {
    const { rerender } = render(
      salePage({ ...offers, sampleA: { status: 'UNAVAILABLE' } }, select),
    );
    const choices = () =>
      select
        ? screen.queryAllByRole('radio')
        : screen.queryAllByRole('button', { name: /^بررسی پیشنهاد/ });
    expect(choices()).toHaveLength(1);
    expect(choices()[0]).toHaveAccessibleDescription(secondTerms);
    rerender(salePage(offers, select, { sampleA: review.tokens.sampleA }));
    expect(choices()).toHaveLength(1);
    expect(choices()[0]).toHaveAccessibleDescription(firstTerms);
    expect(action).not.toHaveBeenCalled();
  });

  it('binds the second choice through explicit review and confirmation and stops on repricing', async () => {
    const fresh = { premiumMinor: '9223372036854775806', deductibleMinor: '1' };
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        sample: 'sampleB',
        window: coverageWindow,
        offer: second,
        confirmation: 'signed-b',
        recoveryReference: 'status-b',
      })
      .mockResolvedValueOnce({
        kind: 'CHANGED',
        comparisonHref: '/assets/AST-TEST',
        repricing: { sample: 'sampleB', original: second, fresh },
      });
    const { rerender } = render(salePage(offers, true));
    const radioB = () => screen.getByRole('radio', { name: samples.sampleB });
    expect(screen.getByRole('radio', { name: samples.sampleA })).toHaveAccessibleDescription(
      firstTerms,
    );
    expect(radioB()).toHaveAccessibleDescription(secondTerms);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    fireEvent.click(radioB());
    expect(radioB()).toBeChecked();
    expect(action).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewB));
    const confirmation = await screen.findByRole('button', confirm);
    expect(screen.getByText('حق بیمهٔ نمونه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeVisible();
    expect(screen.getByText('فرانشیز نمونه ۰ ریال')).toBeVisible();
    expect(action).toHaveBeenCalledTimes(1);
    const [assetId, policy, , baseline] = reviewCall(0);
    expect([assetId, policy]).toEqual([review.assetId, null]);
    expect(Array.from(baseline.entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, review.tokens.sampleB],
    ]);
    fireEvent.click(confirmation);
    const change = await screen.findByRole('table', {
      name: /تغییر مبالغ پیشنهادی بیمه‌گر نمونهٔ ب/,
    });
    expect(
      within(change)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual([
      '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال',
      '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال',
      '۱ ریال کاهش',
      '۰ ریال',
      '۱ ریال',
      '۱ ریال افزایش',
    ]);
    expect(screen.getByText(/درخواستی برای شبیه‌سازی ارسال نشد/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ بیمه' })).toHaveAttribute(
      'href',
      '/assets/AST-TEST',
    );
    expect(Array.from(reviewCall(1)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, 'signed-b'],
    ]);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
    rerender(
      salePage({ ...offers, sampleB: { ...second, ...fresh } }, true, {
        ...review.tokens,
        sampleB: 'fresh-b',
      }),
    );
    expect(radioB()).toHaveAccessibleDescription(
      'حق بیمه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال فرانشیز ۱ ریال',
    );
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    fireEvent.click(radioB());
    expect(screen.getByRole('button', reviewB)).toBeEnabled();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });
});

it.each([
  [null, false],
  [null, true],
  [policyId, false],
  [policyId, true],
] as const)(
  'discards terms locally and requires fresh review (policy %s, explicit selection %s)',
  async (renewalPolicyId, requireSelection) => {
    const sample = requireSelection ? 'sampleB' : 'sampleA';
    const terms = {
      kind: 'REVIEWED',
      sample,
      window: coverageWindow,
      offer: preview.offers[sample],
    } as const;
    action
      .mockResolvedValueOnce({
        ...terms,
        confirmation: 'discarded',
        recoveryReference: 'old-status',
      })
      .mockResolvedValueOnce({ ...terms, confirmation: 'fresh', recoveryReference: 'new-status' });
    const { container } = render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={requireSelection}
        review={{
          ...review,
          recoveryKey: 'discard-scope',
          renewalPolicyId,
          ...(renewalPolicyId && { preview }),
        }}
      />,
    );
    const reviewOffer = (): void => {
      if (requireSelection) fireEvent.click(screen.getByRole('radio', { name: samples[sample] }));
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples[sample]}` }));
    };
    const submission = (): Element | null =>
      container.querySelector(`input[name="${SUBMISSION_FIELD}"]`);
    reviewOffer();
    const oldConfirm = await screen.findByRole('button', confirm);
    expect(submission()).toHaveValue('discarded');
    fireEvent.click(screen.getByRole('button', discard));

    expect(action).toHaveBeenCalledTimes(1);
    expect(oldConfirm).not.toBeInTheDocument();
    expect(submission()).toBeNull();
    expect(screen.queryByRole('heading', { name: /شرایط آزمایشی/ })).toBeNull();
    expect(screen.queryByRole('button', discard)).toBeNull();
    if (requireSelection || renewalPolicyId) {
      expect(screen.getByRole('radio', { name: samples.sampleA })).toHaveFocus();
    } else {
      expect(
        screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }),
      ).toHaveFocus();
    }
    if (requireSelection) {
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryAllByRole('button')).toEqual(
        renewalPolicyId
          ? [screen.getByRole('button', usePremium), screen.getByRole('button', clearPremium)]
          : [],
      );
    }

    reviewOffer();
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    expect(submission()).toHaveValue('fresh');
    if (renewalPolicyId) expect(screen.getByRole('table')).toHaveTextContent('۴۲۰٬۰۰۰ ریال');
    expect(action).toHaveBeenCalledTimes(2);
    for (const [asset, policy, previous, form] of action.mock.calls) {
      expect([asset, policy, previous]).toEqual([
        review.assetId,
        renewalPolicyId,
        { kind: 'IDLE' },
      ]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens[sample]],
      ]);
    }
  },
);

const reviewSecond = { name: `بررسی پیشنهاد ${samples.sampleB}` };
const retrySecond = { name: `بررسی دوبارهٔ پیشنهاد ${samples.sampleB}` };
const previousComparison = { name: 'مقایسه با انتخاب قبلی' };
const selectFreshSecond = { name: `انتخاب پیشنهاد تازهٔ ${samples.sampleB} برای بررسی` };
const freshSecond = {
  kind: 'REVIEWED',
  sample: 'sampleB',
  window: coverageWindow,
  offer: preview.offers.sampleB,
  confirmation: 'fresh-b',
  recoveryReference: 'status-b',
} as const;

const individualSale = {
  ...review,
  recoveryKey: 'sale-scope',
  renewalPolicyId: null,
  tokens: { sampleB: 'individual-b' },
  selections: { sampleB: 'b'.repeat(43) },
};

function individualPage(requireSelection = false): React.ReactElement {
  return (
    <InsuranceReview
      samples={samples}
      canRefreshSale
      requireSelection={requireSelection}
      newSale={{
        window: coverageWindow,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: freshSecond.offer },
      }}
      review={individualSale}
    />
  );
}

describe('resuming a renewal before confirmation', () => {
  const slot = 'rasta:insurance:renewal-scope';
  const selection = `${slot}:selection`;
  const radioB = { name: samples.sampleB };
  const renewalSelections = { sampleA: 'a'.repeat(43), sampleB: 'b'.repeat(43) };
  const renewal = {
    ...review,
    recoveryKey: 'renewal-scope',
    renewalPolicyId: policyId,
    preview,
    renewalSelections,
  };

  function page(changes: Partial<AssetRecordsModule.InsuranceReviewForm> = {}): React.ReactElement {
    return (
      <InsuranceReview
        samples={samples}
        newSale={undefined}
        requireSelection={false}
        review={{ ...renewal, ...changes }}
      />
    );
  }

  it('restores only a choice on the same policy and requires fresh review and explicit confirmation after reload', async () => {
    const first = render(page());
    fireEvent.click(screen.getByRole('radio', radioB));
    expect(sessionStorage.getItem(selection)).toBe(renewalSelections.sampleB);
    first.unmount();
    const other = render(page({ renewalPolicyId: 'INS-OTHER', recoveryKey: 'other-scope' }));
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
    other.unmount();

    const before = render(page());
    expect(screen.getByRole('radio', radioB)).toBeChecked();
    expect(screen.getByText(/انتخاب قبلی این زبانه بازیابی شد/)).toBeVisible();
    expect(action).not.toHaveBeenCalled();
    action.mockResolvedValueOnce({ ...freshSecond, confirmation: 'old-confirmation' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(screen.getByRole('button', confirm)).toBeEnabled();
    expect(sessionStorage).toHaveLength(1);
    expect(sessionStorage.getItem(selection)).toBe(renewalSelections.sampleB);
    before.unmount();

    const tokens = { ...review.tokens, sampleB: 'new-baseline' };
    render(page({ tokens }));
    expect(screen.getByRole('radio', radioB)).toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    action.mockResolvedValueOnce(freshSecond);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(Array.from(reviewCall(1)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, tokens.sampleB],
    ]);
    expect(action).toHaveBeenCalledTimes(2);
    action.mockRejectedValueOnce(new Error('interrupted'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', confirm));
    });
    expect(reviewCall(2).slice(0, 2)).toEqual([review.assetId, policyId]);
    expect(Array.from(reviewCall(2)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect(sessionStorage.getItem(selection)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
  });

  it.each([
    ['repriced', 'c'.repeat(43)],
    ['changed owner', 'd'.repeat(43)],
    ['unbound', undefined],
    ['sale suffix', renewalSelections.sampleB],
  ] as const)(
    'discards a stale renewal choice (%s) even if the original terms return',
    (reason, hint) => {
      sessionStorage.setItem(
        selection,
        renewalSelections.sampleB + (reason === 'sale suffix' ? ':header..iv.ciphertext.tag' : ''),
      );
      const current = render(
        page({
          renewalSelections: hint ? { ...renewalSelections, sampleB: hint } : {},
          preview:
            reason === 'repriced'
              ? {
                  ...preview,
                  offers: {
                    ...preview.offers,
                    sampleB: { ...freshSecond.offer, premiumMinor: '510001' },
                  },
                }
              : preview,
        }),
      );
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.getByText(/انتخاب قبلی این زبانه دیگر معتبر نیست/)).toBeVisible();
      expect(sessionStorage.getItem(selection)).toBeNull();
      current.unmount();
      render(page());
      expect(screen.getByRole('radio', radioB)).not.toBeChecked();
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([
    { ...freshSecond, window: shiftedWindow },
    { ...freshSecond, offer: { ...freshSecond.offer, premiumMinor: '510001' } },
    { ...freshSecond, offer: { ...freshSecond.offer, deductibleMinor: '35001' } },
    { kind: 'REFUSED' as const, reason: 'CSRF' as const },
    { kind: 'UNAVAILABLE' as const },
  ])('never confirms a restored choice when fresh evidence fails %#', async (result) => {
    sessionStorage.setItem(selection, renewalSelections.sampleB);
    action.mockResolvedValueOnce(result);
    render(page());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(Array.from(reviewCall(0)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, review.tokens.sampleB],
    ]);
    expect(sessionStorage.getItem(selection)).toBe(
      result.kind === 'UNAVAILABLE' ? renewalSelections.sampleB : null,
    );
    expect(sessionStorage.getItem(slot)).toBeNull();
  });

  it('prioritizes an interrupted confirmation and preserves the previous receipt', () => {
    sessionStorage.setItem(slot, 'pending-reference');
    sessionStorage.setItem(`${slot}:receipt`, 'prior-status');
    sessionStorage.setItem(selection, renewalSelections.sampleB);
    render(page());
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe('pending-reference');
    expect(sessionStorage.getItem(`${slot}:receipt`)).toBe('prior-status');
    expect(action).not.toHaveBeenCalled();
  });
});

describe('resuming a new sale before confirmation', () => {
  const slot = 'rasta:insurance:sale-scope';
  const draft = `${slot}:selection`;
  const selections = { sampleA: 'a'.repeat(43), sampleB: 'b'.repeat(43) };
  const sale = { ...review, recoveryKey: 'sale-scope', renewalPolicyId: null, selections };
  const radioB = { name: samples.sampleB };
  const reference = 'header..iv.ciphertext.tag';
  const compareDraft = { name: 'مقایسهٔ انتخاب قبلی با پیشنهادهای تازه' };

  it('retains only a sealed comparison through sibling outages and saves the new command before dispatch', async () => {
    const first = render(
      <InsuranceReview
        {...choiceProps}
        canRefreshSale
        requireSelection
        review={{ ...sale, saleDrafts: { sampleB: reference } }}
      />,
    );
    fireEvent.click(screen.getByRole('radio', radioB));
    first.unmount();
    const outage = render(individualPage());
    const retry = `compare:${reference}`;
    expect(sessionStorage.getItem(draft)).toBe(retry);
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    outage.unmount();

    const { container, unmount } = render(individualPage());
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: freshSecond.offer },
      },
      tokens: individualSale.tokens,
      selections: individualSale.selections,
      retrySaleComparison: true,
    });
    fireEvent.click(screen.getByRole('button', compareDraft));
    expect(await screen.findByRole('radio', radioB)).not.toBeChecked();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(sessionStorage.getItem(draft)).toBe(retry);
    const updated = { ...freshSecond.offer, premiumMinor: '510001', deductibleMinor: '35001' };
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { sampleA: offer, sampleB: updated },
      },
      selections: { ...selections, sampleB: 'c'.repeat(43) },
      previousSale: { sample: 'sampleB', window: coverageWindow, offer: freshSecond.offer },
      tokens: { ...sale.tokens, sampleB: 'restored-b' },
    });
    fireEvent.click(screen.getByRole('button', compareDraft));
    const previous = await screen.findByRole('region', previousComparison);
    for (const terms of [freshSecond.offer, updated]) {
      expect(previous).toHaveTextContent(formatMoney(terms.premiumMinor));
      expect(previous).toHaveTextContent(formatMoney(terms.deductibleMinor));
    }
    const read = [sale.assetId, null, sale.recoveryKey, [CSRF_FIELD, sale.csrfToken], retry];
    expect(
      refreshOffers.mock.calls.map(([asset, policy, key, form, ref]) => [
        asset,
        policy,
        key,
        ...form,
        ref,
      ]),
    ).toEqual([read, read]);
    expect(container.innerHTML).not.toContain(reference);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', selectFreshSecond));
    expect(sessionStorage.getItem(draft)).toBe('c'.repeat(43));
    action.mockResolvedValueOnce({ ...freshSecond, offer: updated });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const confirmation = await screen.findByRole('button', confirm);
    expect([...reviewCall(0)[3]]).toEqual([
      [CSRF_FIELD, sale.csrfToken],
      [BASELINE_FIELD, 'restored-b'],
    ]);
    const commands: (string | null)[] = [];
    action.mockImplementationOnce(async () => {
      commands.push(sessionStorage.getItem(slot));
      throw new Error('interrupted');
    });
    await act(async () => {
      fireEvent.click(confirmation);
      fireEvent.click(confirmation);
    });
    expect(commands).toEqual([freshSecond.recoveryReference]);
    expect(action).toHaveBeenCalledTimes(2);
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, sale.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();

    unmount();
    render(<InsuranceReview {...choiceProps} canRefreshSale requireSelection review={sale} />);
    expect(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
    expect(screen.queryByRole('button', compareDraft)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('never resumes the original hint even if both prices return before a comparison retry', async () => {
    sessionStorage.setItem(draft, `${selections.sampleB}:${reference}`);
    render(individualPage()).unmount();
    render(
      <InsuranceReview {...choiceProps} canRefreshSale requireSelection={false} review={sale} />,
    );
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: { ...choiceProps.newSale, source: 'FIXTURE' },
      selections,
      previousSale: { sample: 'sampleB', window: coverageWindow, offer: freshSecond.offer },
      tokens: sale.tokens,
    });
    fireEvent.click(screen.getByRole('button', compareDraft));
    await screen.findByRole('region', previousComparison);
    expect(screen.getByText(/مبالغ انتخاب قبلی تغییری نکرده‌اند/)).toBeVisible();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps the protected retry after an interruption and discards a rejected reference', async () => {
    sessionStorage.setItem(draft, `${selections.sampleB}:${reference}`);
    render(individualPage());
    refreshOffers.mockRejectedValueOnce(new Error('interrupted'));
    fireEvent.click(screen.getByRole('button', compareDraft));
    await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/);
    expect(sessionStorage.getItem(draft)).toBe(`compare:${reference}`);
    refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    fireEvent.click(screen.getByRole('button', compareDraft));
    await screen.findByRole('button', refreshComparison);
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(screen.queryByRole('button', compareDraft)).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('supersedes the protected retry when the user explicitly chooses the individual offer', () => {
    sessionStorage.setItem(draft, `${selections.sampleB}:${reference}`);
    render(individualPage());
    expect(screen.getByRole('button', compareDraft)).toBeEnabled();
    fireEvent.click(screen.getByRole('radio', radioB));
    expect(sessionStorage.getItem(draft)).toBe(individualSale.selections.sampleB);
    expect(screen.queryByRole('button', compareDraft)).toBeNull();
    expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it('reopens a repriced draft on demand and requires a fresh selection, review and confirmation', async () => {
    const first = render(
      <InsuranceReview
        {...choiceProps}
        canRefreshSale
        requireSelection
        review={{ ...sale, saleDrafts: { sampleB: reference } }}
      />,
    );
    fireEvent.click(screen.getByRole('radio', radioB));
    expect(sessionStorage.getItem(draft)).toBe(`${selections.sampleB}:${reference}`);
    first.unmount();
    const updated = { ...freshSecond.offer, premiumMinor: '510001', deductibleMinor: '35001' };
    const quote = {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: offer, sampleB: updated },
    } as const;
    const newSelections = { ...selections, sampleB: 'c'.repeat(43) };
    const { container } = render(
      <InsuranceReview
        samples={samples}
        newSale={quote}
        canRefreshSale
        requireSelection={false}
        review={{ ...sale, selections: newSelections }}
      />,
    );
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote,
      selections: newSelections,
      previousSale: { sample: 'sampleB', window: coverageWindow, offer: freshSecond.offer },
      tokens: { ...sale.tokens, sampleB: 'reopened-b' },
    });
    fireEvent.click(screen.getByRole('button', compareDraft));
    const previous = await screen.findByRole('region', previousComparison);
    expect(screen.getByRole('radio', { name: samples.sampleA })).toHaveFocus();
    for (const terms of [freshSecond.offer, updated]) {
      expect(previous).toHaveTextContent(formatMoney(terms.premiumMinor));
      expect(previous).toHaveTextContent(formatMoney(terms.deductibleMinor));
    }
    expect(
      refreshOffers.mock.calls.map(([asset, policy, key, form, ref]) => [
        asset,
        policy,
        key,
        ...form,
        ref,
      ]),
    ).toEqual([[sale.assetId, null, sale.recoveryKey, [CSRF_FIELD, sale.csrfToken], reference]]);
    expect(container.innerHTML).not.toContain(reference);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', selectFreshSecond));
    action.mockResolvedValueOnce({ ...freshSecond, offer: updated });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const confirmation = await screen.findByRole('button', confirm);
    expect(action).toHaveBeenCalledTimes(1);
    expect([...reviewCall(0)[3]]).toEqual([
      [CSRF_FIELD, sale.csrfToken],
      [BASELINE_FIELD, 'reopened-b'],
    ]);
    action.mockRejectedValueOnce(new Error('interrupted'));
    await act(async () => {
      fireEvent.click(confirmation);
    });
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, sale.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
  });

  it('drops an expired draft and retries without it or a selected offer', async () => {
    sessionStorage.setItem(draft, `${'c'.repeat(43)}:${reference}`);
    render(<InsuranceReview {...choiceProps} canRefreshSale requireSelection review={sale} />);
    refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    fireEvent.click(screen.getByRole('button', compareDraft));
    await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/);
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: { ...choiceProps.newSale, source: 'FIXTURE' },
      selections,
      tokens: sale.tokens,
    });
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', radioB)).not.toBeChecked();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(refreshOffers.mock.calls.map((call) => call[4])).toEqual([reference, undefined]);
    expect(screen.queryByRole('button', compareDraft)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'requires an explicit individual choice even with a matching draft (%s)',
    async (saved) => {
      if (saved) sessionStorage.setItem(draft, selections.sampleB);
      render(individualPage());
      expect(screen.getByText(/پیشنهاد موجود را برای بررسی جداگانه/)).toHaveTextContent(
        samples.sampleA,
      );
      expect(screen.getAllByRole('radio')).toHaveLength(1);
      const choice = screen.getByRole('radio', radioB);
      expect(choice).not.toBeChecked();
      expect(choice).toHaveAccessibleDescription(/۵۱۰٬۰۰۰ ریال.*۳۵٬۰۰۰ ریال/);
      expect(sessionStorage.getItem(draft)).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(choice);
      expect(action).not.toHaveBeenCalled();
      action.mockResolvedValueOnce(freshSecond);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', reviewSecond));
      });
      expect([...reviewCall(0)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, individualSale.tokens.sampleB],
      ]);
      expect(screen.getByRole('button', confirm)).toBeEnabled();
      expect(action).toHaveBeenCalledTimes(1);
    },
  );

  it('clears confirmation when a comparison-only sibling drops out without rotating the signed offer', async () => {
    action.mockResolvedValueOnce(freshSecond);
    const { rerender } = render(
      <InsuranceReview
        samples={samples}
        canRefreshSale
        requireSelection
        newSale={{
          window: coverageWindow,
          offers: preview.offers,
          saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
        }}
        review={{ ...individualSale, selections: { sampleB: 'p'.repeat(43) } }}
      />,
    );
    fireEvent.click(screen.getByRole('radio', radioB));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(screen.getByRole('button', confirm)).toBeEnabled();

    rerender(individualPage(true));
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...freshSecond, window: shiftedWindow },
    { ...freshSecond, offer: { ...freshSecond.offer, premiumMinor: '510001' } },
  ])(
    'refuses confirmation when the individual review silently changes terms %#',
    async (result) => {
      action.mockResolvedValueOnce(result);
      render(individualPage());
      fireEvent.click(screen.getByRole('radio', radioB));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', reviewSecond));
      });
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
    },
  );

  it('requires a new choice and token after refreshing an expired individual offer', async () => {
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: freshSecond.offer },
      },
      tokens: { sampleB: 'rotated' },
      selections: { sampleB: 'c'.repeat(43) },
    });
    render(individualPage());
    fireEvent.click(screen.getByRole('radio', radioB));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', refreshComparison));
    });
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    action.mockResolvedValueOnce({ ...freshSecond, window: shiftedWindow });
    fireEvent.click(screen.getByRole('radio', radioB));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(reviewCall(0)[3].getAll(BASELINE_FIELD)).toEqual(['rotated']);
    expect(screen.getByRole('button', confirm)).toBeEnabled();
  });

  it('restores a radio choice before review only within its scope and forgets a discarded choice', async () => {
    const first = render(<InsuranceReview {...choiceProps} requireSelection review={sale} />);
    fireEvent.click(screen.getByRole('radio', radioB));
    expect(sessionStorage.getItem(draft)).toBe(selections.sampleB);
    first.unmount();
    const next = render(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...sale, recoveryKey: 'another' }}
      />,
    );
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
    next.unmount();
    render(<InsuranceReview {...choiceProps} requireSelection review={sale} />);
    expect(screen.getByRole('radio', radioB)).toBeChecked();
    expect(screen.getByText(/انتخاب قبلی این زبانه بازیابی شد/)).toBeVisible();
    expect(action).not.toHaveBeenCalled();
    action.mockResolvedValueOnce(freshSecond);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    fireEvent.click(screen.getByRole('button', discard));
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(screen.getByRole('radio', radioB)).not.toBeChecked();
  });

  it('keeps only an opaque choice after review and requires a new baseline and explicit confirmation', async () => {
    const first = render(
      <InsuranceReview {...choiceProps} requireSelection={false} review={sale} />,
    );
    action.mockResolvedValueOnce({ ...freshSecond, confirmation: 'prior-confirmation' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect(screen.getByRole('button', confirm)).toBeEnabled();
    expect(sessionStorage).toHaveLength(1);
    expect(sessionStorage.getItem(draft)).toBe(selections.sampleB);
    first.unmount();
    const tokens = { ...sale.tokens, sampleB: 'new-baseline' };
    render(
      <InsuranceReview {...choiceProps} requireSelection={false} review={{ ...sale, tokens }} />,
    );
    expect(screen.getByRole('radio', radioB)).toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);

    action.mockResolvedValueOnce(freshSecond);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, tokens.sampleB],
    ]);
    expect(action).toHaveBeenCalledTimes(2);
    action.mockRejectedValueOnce(new Error('interrupted'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', confirm));
    });
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect(sessionStorage.getItem(draft)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
  });

  it.each(['c'.repeat(43), 'invalid!'])(
    'does not silently substitute another offer for stale or corrupt data (%#)',
    (value) => {
      sessionStorage.setItem(draft, value);
      render(<InsuranceReview {...choiceProps} requireSelection={false} review={sale} />);
      expect(screen.getByText(/انتخاب قبلی این زبانه دیگر معتبر نیست/)).toBeVisible();
      expect(screen.getByRole('radio', radioB)).not.toBeChecked();
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.getItem(draft)).toBeNull();
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([selections.sampleB, `${'c'.repeat(43)}:${reference}`])(
    'keeps a pending attempt ahead of a remembered choice %#',
    (remembered) => {
      sessionStorage.setItem(draft, remembered);
      sessionStorage.setItem(slot, freshSecond.recoveryReference);
      render(<InsuranceReview {...choiceProps} canRefreshSale requireSelection review={sale} />);
      expect(screen.queryByRole('radio', radioB)).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByRole('button', compareDraft)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
      expect(action).not.toHaveBeenCalled();
    },
  );
});

describe('coverage before confirmation', () => {
  const overlaps = { name: 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ پیشنهاد انتخاب‌شده' };
  const incomplete = /اطلاعات برای بررسی کامل هم‌پوشانی این پیشنهاد/;
  const policy = receiptProps.overlapCandidates[0]!;
  type Policies = React.ComponentProps<typeof InsuranceReview>['overlapCandidates'];

  function page(overlapCandidates: Policies, recoveryKey = 'buyer-org-a'): React.ReactElement {
    return (
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...review, renewalPolicyId: null, recoveryKey }}
        overlapCandidates={overlapCandidates}
      />
    );
  }

  async function reviewSecondOffer(window: CoverageWindow = coverageWindow): Promise<void> {
    action.mockResolvedValueOnce({ ...freshSecond, window });
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    // Flush the resolved quote and React's transition before checking the reviewed window.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    const confirmation = screen.getByRole('button', confirm);
    expect(confirmation).toBeVisible();
    expect(confirmation).toBeEnabled();
    expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
    expect(action).toHaveBeenCalledTimes(1);
    expect(reviewCall(0)[3].get(BASELINE_FIELD)).toBe(review.tokens.sampleB);
    expect(reviewCall(0)[3].has(SUBMISSION_FIELD)).toBe(false);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
  }

  function expectPeriods(policyNumber: string, recorded: string, clipped: string): void {
    const list = within(screen.getByRole('list', overlaps));
    const number = list.getByText(policyNumber);
    expect(number).toBeVisible();
    const row = within(number.closest('li')!);
    const fullPeriod = row.getByText(/^دورهٔ ثبت‌شدهٔ بیمه‌نامه از/);
    const overlap = row.getByText(/^بازهٔ هم‌پوشانی از/);
    expect(fullPeriod).toBeVisible();
    expect(fullPeriod).toHaveTextContent(recorded);
    expect(overlap).toBeVisible();
    expect(overlap).toHaveTextContent(clipped);
  }

  describe('new sale policy navigation', () => {
    const existing = existingSalePolicy;
    const linked = { ...existing, historyAnchor: `policy-${'A'.repeat(43)}` };
    const authorized = { kind: 'OK' as const, data: [linked] };
    const saleHref = `/assets/${review.assetId}?policyFocus=${linked.historyAnchor}&ctx=test-context#${linked.historyAnchor}`;

    it('opens the authorized record separately and keeps the selected comparison intact', async () => {
      const view = render(salePage(preview.offers, true, review.tokens, authorized));
      await reviewSecondOffer();
      fireEvent.click(screen.getByText(currentComparisonToggle));
      const table = await screen.findByRole('table', {
        name: 'حق بیمه و فرانشیز دو پیشنهاد در همین دورهٔ پوشش',
      });
      const link = within(screen.getByRole('list', overlaps)).getByRole('link', {
        name: /test-overlap.*برگهٔ جدید/,
      });
      expect(link).toHaveAttribute('href', saleHref);
      expect(document.getElementById(linked.historyAnchor)).toHaveTextContent(linked.policyNumber);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      fireEvent.click(link);
      expect(table).toBeVisible();
      expect(table).toHaveTextContent('۵۰۰٬۰۰۰ ریال');
      expect(table).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
      expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
      expect(screen.getByRole('button', confirm)).toBeEnabled();
      expect(sessionStorage).toHaveLength(0);

      view.rerender(
        salePage(preview.offers, true, review.tokens, { kind: 'OK', data: [existing] }),
      );
      const list = within(screen.getByRole('list', overlaps));
      expect(list.getByText(existing.policyNumber)).toBeVisible();
      expect(list.queryByRole('link')).toBeNull();
      view.rerender(salePage(preview.offers, true, review.tokens, { kind: 'FORBIDDEN' }));
      expect(screen.getByText(incomplete)).toBeVisible();
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.queryByText(existing.policyNumber)).toBeNull();
      expect(table).toBeVisible();
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });

    it('leaves ambiguous, out-of-scope and renewal-only destinations as plain text', async () => {
      function scopedPage(overlapCandidates: Policies): React.ReactElement {
        return (
          <InsuranceReview
            {...choiceProps}
            requireSelection
            review={{ ...review, recoveryKey: 'buyer-org-a', renewalPolicyId: null }}
            reopenedSale={{
              context: 'org-a',
              quote: { source: 'FIXTURE', ...choiceProps.newSale },
            }}
            overlapCandidates={overlapCandidates}
          />
        );
      }

      const view = render(scopedPage([policy]));
      await reviewSecondOffer();
      expect(within(screen.getByRole('list', overlaps)).getByRole('link')).toHaveAttribute(
        'href',
        overlapHref,
      );
      for (const candidates of [
        [policy, { ...policy, policyNumber: 'test-duplicate' }],
        [policy, { ...policy, policyNumber: 'test-mixed', renewalReviewHref: renewalHref }],
        [{ ...policy, href: overlapHref.replace('org-a', 'org-b') }],
        [{ ...policy, href: overlapHref.replace(review.assetId, 'AST-OTHER') }],
        [{ ...policy, href: 'https://example.invalid' + overlapHref }],
        [{ ...policy, href: overlapHref.replace('#policy-other', '#policy-source') }],
        [{ ...policy, renewalReviewHref: renewalHref }],
        [{ ...policy, href: undefined, renewalReviewHref: renewalHref }],
      ]) {
        view.rerender(scopedPage(candidates));
        const list = within(screen.getByRole('list', overlaps));
        expect(list.getByText(policy.policyNumber)).toBeVisible();
        expect(list.queryByRole('link')).toBeNull();
      }
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });

    it('retires the old confirmation if the selected offer is repriced during inspection', async () => {
      const view = render(salePage(preview.offers, true, review.tokens, authorized));
      await reviewSecondOffer();
      fireEvent.click(within(screen.getByRole('list', overlaps)).getByRole('link'));

      const offers = { ...preview.offers, sampleB: { ...offer, premiumMinor: '530000' } };
      const tokens = { ...review.tokens, sampleB: 'repriced-b' };
      view.rerender(salePage(offers, true, tokens, authorized));
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('rechecks direct sale terms on explicit confirmation after inspecting the record', async () => {
      render(salePage(preview.offers, false, review.tokens, authorized));
      await chooseFromComparison('sampleB');
      action.mockResolvedValueOnce(freshSecond);
      fireEvent.click(screen.getByRole('button', reviewSecond));
      const link = within(await screen.findByRole('list', overlaps)).getByRole('link');
      expect(link).toHaveAttribute('href', saleHref);
      fireEvent.click(link);
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      action.mockImplementationOnce(
        jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
      );
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      jest.mocked(confirmInsuranceSimulation).mockResolvedValueOnce({ kind: 'CHANGED' });
      fireEvent.click(screen.getByRole('button', confirm));
      expect(await screen.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeVisible();
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, freshSecond.confirmation],
      ]);
      expect(confirmInsuranceSimulation).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).toHaveBeenCalledWith(
        {},
        review.assetId,
        null,
        freshSecond.confirmation,
        'CONFIRM',
      );
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage).toHaveLength(0);
    });
  });

  describe('renewal', () => {
    const source = {
      ...preview.current,
      id: 'INS_01J00000000000000000000000',
      status: 'ACTIVE' as const,
      daysUntilExpiry: 1,
      renewalEligible: true,
      insurerName: 'بیمه‌گر فعلی',
      policyNumber: 'test-shared-number',
    };
    const competitor = {
      ...source,
      ...coverageWindow,
      id: 'INS_01J00000000000000000000001',
      insurerName: 'بیمه‌گر دیگر',
      renewalEligible: false,
    };
    type PoliciesRead = React.ComponentProps<typeof AssetRecords>['policies'];

    function renewalPage(policies: PoliciesRead): React.ReactElement {
      return (
        <AssetRecords
          now={new Date('2027-01-10T08:00:00Z')}
          inspections={{ kind: 'OK', data: [] }}
          policies={policies}
          renewal={source}
          quoteLinks={{ assetId: review.assetId, context: 'org-a', requireSelection: true }}
          quotes={{
            kind: 'OK',
            data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
            review: { ...review, renewalPolicyId: source.id, preview, recoveryKey: 'buyer-org-a' },
          }}
        />
      );
    }

    it('excludes the source by ID while showing a same-number competitor in the reviewed window', async () => {
      const period = { ...coverageWindow, validFrom: '2027-01-10T00:00:00Z' };
      const other = { ...competitor, validFrom: source.validFrom, validTo: source.validTo };
      render(renewalPage({ kind: 'OK', data: [{ ...source }, other] }));
      await reviewSecondOffer(period);
      expect(reviewCall(0)[1]).toBe(source.id);
      expect(screen.getByText('دورهٔ پیشنهاد با بیمه‌نامهٔ فعلی هم‌پوشانی دارد.')).toBeVisible();
      const list = within(screen.getByRole('list', overlaps));
      expect(list.getAllByRole('listitem')).toHaveLength(1);
      expect(list.getByText(other.insurerName)).toBeVisible();
      expectPeriods(
        other.policyNumber,
        `از ${formatJalaliDateTime(other.validFrom)} تا ${formatJalaliDateTime(other.validTo)} به وقت تهران`,
        'از ۱۴۰۵/۱۰/۲۰ ۰۳:۳۰ تا ۱۴۰۵/۱۰/۲۱ ۰۳:۳۰ به وقت تهران',
      );
      expect(list.queryByRole('link')).toBeNull();
      expect(screen.getByText(/پیش از تأیید شبیه‌سازی، تاریخ‌ها را بررسی کنید/)).toBeVisible();
      expect(screen.getByText(/صدور، تمدید و پرداخت انجام نمی‌شود/)).toBeVisible();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });

    it('ignores touching dates, unrelated coverage and inactive competitors', async () => {
      render(
        renewalPage({
          kind: 'OK',
          data: [
            source,
            { ...competitor, validFrom: source.validFrom, validTo: coverageWindow.validFrom },
            {
              ...competitor,
              id: 'INS-AFTER',
              validFrom: coverageWindow.validTo,
              validTo: '2029-01-11T00:00:00Z',
            },
            { ...competitor, id: 'INS-BODY', coverage: 'BODY' },
            { ...competitor, id: 'INS-CANCELLED', status: 'CANCELLED' },
            { ...competitor, id: 'INS-EXPIRED', status: 'EXPIRED' },
          ],
        }),
      );
      await reviewSecondOffer();
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.queryByText(incomplete)).toBeNull();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });

    it('keeps verified intervals alongside incomplete evidence and drops stale matches', async () => {
      const view = render(
        renewalPage({
          kind: 'OK',
          data: [
            source,
            competitor,
            { ...competitor, id: 'INS-EMPTY', validTo: competitor.validFrom },
          ],
        }),
      );
      await reviewSecondOffer();
      expect(screen.getByText(incomplete)).toBeVisible();
      expect(within(screen.getByRole('list', overlaps)).getAllByRole('listitem')).toHaveLength(1);
      view.rerender(renewalPage({ kind: 'FORBIDDEN' }));
      expect(screen.getByText(incomplete)).toBeVisible();
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.queryByText(competitor.insurerName)).toBeNull();
      view.rerender(renewalPage({ kind: 'OK', data: [source] }));
      expect(screen.queryByText(incomplete)).toBeNull();
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });
  });

  it('clips visible conflicts to the reviewed window and clears them on offer or scope changes', async () => {
    const validFrom = '2027-02-10T22:00:00Z';
    const validTo = '2027-03-11T00:00:00Z';
    const policies = [
      { ...policy, end: Date.parse(validTo) },
      {
        ...policy,
        href: undefined,
        policyNumber: 'test-later',
        start: Date.parse(validTo),
        end: Date.parse('2028-01-13T00:00:00Z'),
      },
      {
        ...policy,
        href: undefined,
        policyNumber: 'test-enclosing',
        end: Date.parse('2028-01-12T00:00:00Z'),
      },
      { ...policy, coverage: 'BODY', policyNumber: 'test-body' },
      { ...policy, end: Date.parse(validFrom), policyNumber: 'test-before' },
    ];
    const view = render(page(policies));
    await reviewSecondOffer({ ...coverageWindow, validFrom });
    const list = within(screen.getByRole('list', overlaps));
    expect(list.getAllByRole('listitem')).toHaveLength(3);
    expect(list.queryByRole('link')).toBeNull();
    expectPeriods(
      policy.policyNumber,
      'از ۱۴۰۵/۱۰/۲۱ ۰۳:۳۰ تا ۱۴۰۵/۱۲/۲۰ ۰۳:۳۰ به وقت تهران',
      'از ۱۴۰۵/۱۱/۲۲ ۰۱:۳۰ تا ۱۴۰۵/۱۲/۲۰ ۰۳:۳۰ به وقت تهران',
    );
    expectPeriods(
      'test-later',
      'از ۱۴۰۵/۱۲/۲۰ ۰۳:۳۰ تا ۱۴۰۶/۱۰/۲۳ ۰۳:۳۰ به وقت تهران',
      'از ۱۴۰۵/۱۲/۲۰ ۰۳:۳۰ تا ۱۴۰۶/۱۰/۲۱ ۰۳:۳۰ به وقت تهران',
    );
    expectPeriods(
      'test-enclosing',
      'از ۱۴۰۵/۱۰/۲۱ ۰۳:۳۰ تا ۱۴۰۶/۱۰/۲۲ ۰۳:۳۰ به وقت تهران',
      'از ۱۴۰۵/۱۱/۲۲ ۰۱:۳۰ تا ۱۴۰۶/۱۰/۲۱ ۰۳:۳۰ به وقت تهران',
    );
    expect(screen.getByText(/پیش از تأیید شبیه‌سازی، تاریخ‌ها را بررسی کنید/)).toBeVisible();
    expect(screen.queryByText(incomplete)).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    action.mockResolvedValueOnce({
      ...freshSecond,
      sample: 'sampleA',
      offer,
      window: preview.current,
    });
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    view.rerender(page([{ ...policy, start: Date.parse(preview.current.validFrom) }]));
    expect(screen.getByRole('list', overlaps)).toBeVisible();
    view.rerender(page([], 'buyer-org-b'));
    expect(screen.queryByText(policy.policyNumber)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
  });

  it('excludes periods touching either endpoint and other coverage', async () => {
    render(
      page([
        { ...policy, start: Date.parse(preview.current.validFrom), end: policy.start },
        { ...policy, start: policy.end, end: Date.parse('2029-01-11T00:00:00Z') },
        { ...policy, coverage: 'BODY' },
      ]),
    );
    await reviewSecondOffer();
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    expect(screen.queryByText(incomplete)).toBeNull();
  });

  it('keeps the selected overlap comparison complete when another coverage has an invalid period', async () => {
    const otherPolicy = { ...policy, coverage: 'BODY', policyNumber: 'test-body' } as const;
    const view = render(page([{ ...otherPolicy, start: NaN }, policy]));
    await reviewSecondOffer();
    expect(screen.queryByText(incomplete)).toBeNull();
    expect(within(screen.getByRole('list', overlaps)).getByText(policy.policyNumber)).toBeVisible();
    expect(screen.queryByText(otherPolicy.policyNumber)).toBeNull();

    view.rerender(page([policy, { ...otherPolicy, end: NaN }]));
    expect(screen.queryByText(incomplete)).toBeNull();
    expect(within(screen.getByRole('list', overlaps)).getByText(policy.policyNumber)).toBeVisible();
    expect(screen.queryByText(otherPolicy.policyNumber)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('distinguishes missing and partial records from an empty scoped list', async () => {
    const view = render(page(undefined));
    await reviewSecondOffer();
    expect(screen.getByText(incomplete)).toBeVisible();
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    view.rerender(page([policy, { ...policy, start: NaN, policyNumber: 'test-incomplete' }]));
    expect(screen.getByText(incomplete)).toBeVisible();
    expect(screen.getByRole('list', overlaps)).toHaveTextContent(policy.policyNumber);
    expect(screen.queryByText('test-incomplete')).toBeNull();
    view.rerender(page([]));
    expect(screen.queryByText(incomplete)).toBeNull();
    expect(screen.queryByRole('list', overlaps)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('does not infer a conflict when the reviewed period is incomplete', async () => {
    render(page([policy]));
    await reviewSecondOffer({ ...coverageWindow, validTo: '' });
    expect(screen.getByText(incomplete)).toBeVisible();
    expect(screen.queryByRole('list', overlaps)).toBeNull();
  });
});

const currentComparisonToggle = 'مقایسهٔ دو پیشنهاد موجود';

async function chooseFromComparison(id: keyof typeof samples): Promise<void> {
  fireEvent.click(screen.getByText(currentComparisonToggle));
  fireEvent.click(
    await screen.findByRole('button', { name: `انتخاب پیشنهاد ${samples[id]} برای بررسی` }),
  );
}

it.each([
  ['NO_SESSION', /نشست شما پایان یافته است/],
  ['CSRF', /فرم معتبر نیست/],
] as const)(
  'requires authorization after choosing a direct sale from the comparison (%s)',
  async (reason, message) => {
    action.mockImplementation(
      jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
    );
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{ ...review, recoveryKey: 'scope', renewalPolicyId: null }}
      />,
    );
    expect(screen.queryByRole('radio')).toBeNull();
    await chooseFromComparison('sampleB');
    expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
    expect(screen.queryByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` })).toBeNull();
    expect(action).not.toHaveBeenCalled();
    if (reason === 'NO_SESSION') jest.mocked(currentSession).mockResolvedValueOnce(null);
    else jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(reviewInsuranceQuote).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  },
);

describe.each([null, policyId])('current offer comparison (policy %s)', (renewalPolicyId) => {
  const toggle = currentComparisonToggle;
  const comparison = { name: 'حق بیمه و فرانشیز دو پیشنهاد در همین دورهٔ پوشش' };
  const stalePair = { name: 'حق بیمه و فرانشیز دو پیشنهاد در مقایسهٔ قبلی' };
  const high = '9223372036854775807';
  const lower = '9223372036854775806';
  const pair = {
    sampleA: { ...offer, premiumMinor: lower, deductibleMinor: high },
    sampleB: { ...offer, premiumMinor: high, deductibleMinor: lower },
  };
  function page(
    offers: SaleOffers,
    recoveryKey = 'buyer-org-a',
    tokens: Partial<typeof review.tokens> = review.tokens,
    window: CoverageWindow = coverageWindow,
  ): React.ReactElement {
    return (
      <InsuranceReview
        samples={samples}
        requireSelection
        newSale={renewalPolicyId ? undefined : { offers, window }}
        review={{
          ...review,
          renewalPolicyId,
          recoveryKey,
          tokens,
          ...(renewalPolicyId && { preview: { ...preview, offers, window } }),
        }}
      />
    );
  }

  it('keeps the cheaper comparison-only offer visible and adjusts limits only for the eligible one', async () => {
    const terms = {
      offers: pair,
      window: coverageWindow,
      saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
    } as const;
    render(
      <InsuranceReview
        samples={samples}
        requireSelection
        newSale={renewalPolicyId ? undefined : terms}
        review={{
          ...review,
          renewalPolicyId,
          tokens: { sampleB: review.tokens.sampleB },
          ...(renewalPolicyId && { preview: { ...preview, ...terms } }),
        }}
      />,
    );
    fireEvent.click(screen.getByText(toggle));
    const table = within(await screen.findByRole('table', comparison));
    expect(table.getAllByText(formatMoney(lower))).toHaveLength(2);
    expect(table.getAllByText(formatMoney(high))).toHaveLength(2);
    expect(screen.getByText(`پیشنهاد ${samples.sampleA} فقط برای مقایسه است.`)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: `انتخاب پیشنهاد ${samples.sampleA} برای بررسی` }),
    ).toBeNull();
    setCeiling(premiumLabel, lower);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', adjustA)).toBeNull();
    fireEvent.click(screen.getByRole('button', adjustB));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(high);
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['sampleA', 'sampleB'] as const)(
    'requires fresh review and explicit confirmation when choosing %s over reviewed B',
    async (id) => {
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockResolvedValueOnce(freshSecond).mockImplementation(submit);
      render(page(preview.offers));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();

      await chooseFromComparison(id);
      const selected = screen.getByRole('radio', { name: samples[id] });
      expect(selected).toBeChecked();
      expect(selected).toHaveFocus();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(sessionStorage).toHaveLength(0);

      const confirmation = `reviewed-${id}`;
      const recoveryReference = `pending-${id}`;
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
      jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
        ...freshSecond,
        sample: id,
        offer: preview.offers[id],
        confirmation,
        recoveryReference,
      });
      fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples[id]}` }));
      const button = await screen.findByRole('button', confirm);
      expect(reviewInsuranceQuote).toHaveBeenCalledWith(
        {},
        review.assetId,
        renewalPolicyId,
        review.tokens[id],
        'COMPARE',
      );
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens[id]],
      ]);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);

      jest
        .mocked(confirmInsuranceSimulation)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: recoveryReference });
      fireEvent.click(button);
      expect(await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
      expect([...reviewCall(2)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, confirmation],
      ]);
      expect(confirmInsuranceSimulation).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).toHaveBeenCalledWith(
        {},
        review.assetId,
        renewalPolicyId,
        confirmation,
        'CONFIRM',
      );
      expect(sessionStorage.getItem('rasta:insurance:buyer-org-a')).toBe(recoveryReference);
    },
  );

  it.each(['CHANGED', 'UNAVAILABLE'] as const)(
    'keeps only a stale comparison after %s and a failed refresh, then reviews only fresh terms',
    async (kind) => {
      action.mockResolvedValueOnce({ kind }).mockResolvedValueOnce(freshSecond);
      refreshOffers.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
        kind: 'COMPARISON',
        quote: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
        tokens: { sampleA: 'replacement-a', sampleB: 'replacement-b' },
        ...(renewalPolicyId && { current: preview.current }),
      });
      render(page(preview.offers));
      await chooseFromComparison('sampleA');
      fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }));
      const refresh = await screen.findByRole('button', refreshComparison);
      expect(screen.queryByText(toggle)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(refresh);
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      expect(screen.getByText(/این مقایسه به‌روز نیست/)).toBeVisible();
      const history = screen.getByRole('table', stalePair);
      expect(history).toHaveTextContent('۵۰۰٬۰۰۰ ریال');
      expect(history).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
      expect(history).toHaveTextContent('۱۰٬۰۰۰ ریال کمتر');
      expect(screen.queryByRole('button', { name: /^انتخاب پیشنهاد/ })).toBeNull();
      expect(screen.queryByText(toggle)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();

      fireEvent.click(screen.getByRole('button', refreshComparison));
      await screen.findByText(toggle);
      expect(screen.queryByRole('table', stalePair)).toBeNull();
      expect(screen.queryByText(/این مقایسه به‌روز نیست/)).toBeNull();
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      await chooseFromComparison('sampleB');
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, 'replacement-b'],
      ]);
      expect(action).toHaveBeenCalledTimes(2);
      expect(sessionStorage).toHaveLength(0);
    },
  );

  it('selects only the signed counterpart and discards a different reviewed offer before confirmation', async () => {
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    const first = { name: `بررسی پیشنهاد ${samples.sampleA}` };
    const updated = { ...offer, premiumMinor: '500001', deductibleMinor: '34999' };
    const refreshed = {
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { ...preview.offers, sampleA: updated },
      },
      ...(renewalPolicyId && { current: preview.current }),
    } as const;
    refreshOffers
      .mockResolvedValueOnce({ ...refreshed, tokens: { sampleB: 'only-b' } })
      .mockResolvedValueOnce({
        ...refreshed,
        tokens: { sampleA: 'fresh-a', sampleB: 'refreshed-b' },
      });
    action
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce(freshSecond)
      .mockImplementation(submit);
    const { container } = render(page(preview.offers));
    await chooseFromComparison('sampleA');
    fireEvent.click(screen.getByRole('button', first));
    fireEvent.click(await screen.findByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expect(within(screen.getByRole('region', previousComparison)).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', first)).toBeNull();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    fireEvent.click(await screen.findByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();

    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent('۱ ریال افزایش');
    expect(prior).toHaveTextContent('۱ ریال کاهش');
    fireEvent.click(
      within(prior).getByRole('button', {
        name: `انتخاب پیشنهاد تازهٔ ${samples.sampleA} برای بررسی`,
      }),
    );
    expect(screen.getByRole('radio', { name: samples.sampleA })).toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(sessionStorage).toHaveLength(0);

    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
    jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
      ...freshSecond,
      sample: 'sampleA',
      offer: updated,
      confirmation: 'confirm-a',
      recoveryReference: 'status-a',
    });
    fireEvent.click(screen.getByRole('button', first));
    const confirmation = await screen.findByRole('button', confirm);
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, 'fresh-a'],
    ]);
    expect(reviewInsuranceQuote).toHaveBeenCalledWith(
      {},
      review.assetId,
      renewalPolicyId,
      'fresh-a',
      'COMPARE',
    );
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
    jest.mocked(confirmInsuranceSimulation).mockResolvedValueOnce({
      kind: 'RETRY',
      confirmation: 'status-a',
    });
    fireEvent.click(confirmation);
    expect(await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, 'confirm-a'],
    ]);
    expect(confirmInsuranceSimulation).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('rasta:insurance:buyer-org-a')).toBe('status-a');
  });

  it.each([
    ['NO_SESSION', /نشست شما پایان یافته است/],
    ['CSRF', /فرم معتبر نیست/],
  ] as const)(
    'blocks a refreshed selection when review authorization fails (%s)',
    async (reason, message) => {
      action
        .mockResolvedValueOnce(freshSecond)
        .mockImplementation(
          jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
        );
      refreshOffers.mockResolvedValueOnce({
        kind: 'COMPARISON',
        quote: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
        tokens: { sampleB: 'refreshed-baseline-b' },
        ...(renewalPolicyId && { current: preview.current }),
      });
      render(page(preview.offers));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      fireEvent.click(await screen.findByRole('button', selectFreshSecond));
      expect(screen.queryByRole('button', confirm)).toBeNull();
      if (reason === 'NO_SESSION') jest.mocked(currentSession).mockResolvedValueOnce(null);
      else jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByText(message)).toBeVisible();
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, 'refreshed-baseline-b'],
      ]);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    },
  );

  describe('refreshed alternative after withdrawal', () => {
    const alternative = { name: 'پیشنهاد جایگزین برای بررسی' };
    const selectFirst = { name: `انتخاب پیشنهاد جایگزین ${samples.sampleA} برای بررسی` };
    const reviewFirst = { name: `بررسی پیشنهاد ${samples.sampleA}` };
    const updated = { ...offer, premiumMinor: '500001', deductibleMinor: '35001' };
    const unavailable = { status: 'UNAVAILABLE' } as const;
    const refreshed = {
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: updated, sampleB: unavailable },
      },
      tokens: { sampleA: 'fresh-baseline-a' },
      ...(renewalPolicyId && { current: preview.current }),
    } as const;
    const reviewedFirst = {
      ...freshSecond,
      sample: 'sampleA',
      window: shiftedWindow,
      offer: updated,
      confirmation: 'reviewed-alternative-a',
      recoveryReference: 'status-alternative-a',
    } as const;

    async function refreshAfterReview(): Promise<ReturnType<typeof render>> {
      action
        .mockResolvedValueOnce(freshSecond)
        .mockImplementation(
          jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
        );
      const view = render(page(preview.offers));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/);
      return view;
    }

    it('hands off only the explicitly selected alternative and its current signed terms', async () => {
      refreshOffers.mockResolvedValueOnce(refreshed);
      const { container } = await refreshAfterReview();
      const current = screen.getByRole('region', alternative);
      expect(
        within(screen.getByRole('region', previousComparison)).queryByRole('button'),
      ).toBeNull();
      expect(current).toHaveTextContent('حق بیمه ۵۰۰٬۰۰۱ ریال');
      expect(current).toHaveTextContent('فرانشیز ۳۵٬۰۰۱ ریال');
      expect(current).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
      expect(current).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validTo));
      expect(current).not.toHaveTextContent(/۵۱۰٬۰۰۰|۵۰۰٬۰۰۰|۳۵٬۰۰۰/);
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();

      const choose = within(current).getByRole('button', selectFirst);
      expect(choose).toHaveAccessibleDescription(/حق بیمه ۵۰۰٬۰۰۱ ریال، فرانشیز ۳۵٬۰۰۱ ریال/);
      fireEvent.click(choose);
      const selected = screen.getByRole('radio', { name: samples.sampleA });
      expect(selected).toBeChecked();
      expect(selected).toHaveFocus();
      expect(screen.queryByRole('button', selectFirst)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      expect(
        screen.getByText(/هیچ پرداختی انجام نمی‌شود، بیمه‌نامه‌ای صادر یا تمدید نمی‌شود/),
      ).toBeVisible();

      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce(reviewedFirst);
      fireEvent.click(screen.getByRole('button', reviewFirst));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect(reviewInsuranceQuote).toHaveBeenCalledWith(
        {},
        review.assetId,
        renewalPolicyId,
        refreshed.tokens.sampleA,
        'COMPARE',
      );
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, refreshed.tokens.sampleA],
      ]);
      expect(screen.getByText('شرایط آزمایشی ' + samples.sampleA)).toBeVisible();
      expect(screen.getByText('حق بیمهٔ نمونه ۵۰۰٬۰۰۱ ریال')).toBeVisible();
      expect(screen.getByText('فرانشیز نمونه ۳۵٬۰۰۱ ریال')).toBeVisible();
      expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(
        reviewedFirst.confirmation,
      );
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
      expect(sessionStorage).toHaveLength(0);
    });

    it.each([
      ['expired', undefined, /بررسی این پیشنهاد در دسترس نیست/],
      [
        'repriced',
        { ...reviewedFirst, offer: { ...updated, premiumMinor: offer.premiumMinor } },
        /اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/,
      ],
    ] as const)('blocks the alternative at review when %s', async (_reason, result, message) => {
      refreshOffers.mockResolvedValueOnce(refreshed);
      const { container } = await refreshAfterReview();
      fireEvent.click(screen.getByRole('button', selectFirst));
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce(result);
      fireEvent.click(screen.getByRole('button', reviewFirst));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole('region', alternative)).toBeNull();
      expect(screen.queryByRole('button', reviewFirst)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('requires a new choice when the other offer returns and clears it on a buyer switch', async () => {
      refreshOffers.mockResolvedValueOnce(refreshed).mockResolvedValueOnce({
        ...refreshed,
        quote: { ...refreshed.quote, offers: { sampleA: unavailable, sampleB: pair.sampleB } },
        tokens: { sampleB: 'returning-baseline-b' },
      });
      const { container, rerender } = await refreshAfterReview();
      fireEvent.click(screen.getByRole('button', selectFirst));
      action.mockResolvedValueOnce(reviewedFirst);
      fireEvent.click(screen.getByRole('button', reviewFirst));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      const choose = await screen.findByRole('button', {
        name: `انتخاب پیشنهاد جایگزین ${samples.sampleB} برای بررسی`,
      });
      const current = screen.getByRole('region', alternative);
      expect(current).toHaveTextContent(`حق بیمه ${formatMoney(high)}`);
      expect(current).toHaveTextContent(`فرانشیز ${formatMoney(lower)}`);
      expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      fireEvent.click(choose);
      expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toHaveValue(
        'returning-baseline-b',
      );
      expect(action).toHaveBeenCalledTimes(2);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();

      rerender(page(preview.offers, 'buyer-org-b'));
      expect(screen.queryByRole('region', alternative)).toBeNull();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(container).not.toHaveTextContent(formatMoney(high));
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    });

    it('excludes unsigned and unavailable offers and respects both buyer ceilings', async () => {
      refreshOffers
        .mockResolvedValueOnce({ ...refreshed, tokens: {} })
        .mockResolvedValueOnce({
          ...refreshed,
          quote: { ...refreshed.quote, offers: { sampleA: unavailable, sampleB: unavailable } },
        })
        .mockResolvedValueOnce(refreshed);
      await refreshAfterReview();
      expect(screen.queryByRole('region', alternative)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/);
      expect(screen.queryByRole('region', alternative)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByRole('button', selectFirst)).toBeEnabled();
      setCeiling(premiumLabel, offer.premiumMinor);
      expect(screen.queryByRole('region', alternative)).toBeNull();
      setCeiling(deductibleLabel, offer.deductibleMinor);
      setCeiling(premiumLabel, updated.premiumMinor);
      expect(screen.queryByRole('region', alternative)).toBeNull();
      setCeiling(deductibleLabel, updated.deductibleMinor);
      expect(screen.getByRole('button', selectFirst)).toBeEnabled();
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    });
  });

  it('keeps changed prices and buyer ceilings through refusal, then requires matching fresh terms', async () => {
    const changed = { ...offer, premiumMinor: '510001', deductibleMinor: '35001' };
    const latest = { ...offer, premiumMinor: '510002', deductibleMinor: '35002' };
    function comparisonFor(
      sampleB: typeof changed,
      token: string,
    ): InsuranceActions.ComparisonState {
      return {
        kind: 'COMPARISON',
        quote: {
          source: 'FIXTURE',
          window: coverageWindow,
          offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB },
        },
        tokens: { sampleB: token },
        ...(renewalPolicyId && { current: preview.current }),
      };
    }
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ ...freshSecond, offer: changed })
      .mockResolvedValueOnce({ ...freshSecond, offer: latest, confirmation: 'latest-confirm' });
    refreshOffers
      .mockResolvedValueOnce(comparisonFor(changed, 'changed-b'))
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' })
      .mockRejectedValueOnce(new Error('private refresh error'))
      .mockResolvedValueOnce(comparisonFor(latest, 'new-b'))
      .mockResolvedValueOnce(comparisonFor(latest, 'latest-b'));
    const { container } = render(page(preview.offers));
    const submission = (): Element | null =>
      container.querySelector(`input[name="${SUBMISSION_FIELD}"]`);
    const noMatch = /هیچ‌یک از پیشنهادهای موجود با سقف‌های واردشده/;
    setCeiling(premiumLabel, '510000');
    setCeiling(deductibleLabel, '35000');
    await chooseFromComparison('sampleB');
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(noMatch)).toBeVisible();
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(submission()).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();

    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(screen.getByText(/این مقایسه به‌روز نیست/)).toBeVisible();
    const history = { name: /تغییر مبالغ در مقایسهٔ قبلی/ };
    const stale = screen.getByRole('table', history);
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(
      within(stale)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual([
      '۵۱۰٬۰۰۰ ریال',
      '۵۱۰٬۰۰۱ ریال',
      '۱ ریال افزایش',
      '۳۵٬۰۰۰ ریال',
      '۳۵٬۰۰۱ ریال',
      '۱ ریال افزایش',
    ]);
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('510000');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
    expect(screen.queryByText(noMatch)).toBeNull();
    expect(screen.queryByRole('button', usePremium)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(submission()).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expect(screen.queryByText(/private refresh error/)).toBeNull();
    expect(screen.getByRole('table', history)).toHaveTextContent('۵۱۰٬۰۰۱ ریال');
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(submission()).toBeNull();

    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(noMatch)).toBeVisible();
    expect(screen.queryByRole('table', history)).toBeNull();
    expect(screen.queryByText(/این مقایسه به‌روز نیست/)).toBeNull();
    if (renewalPolicyId) expect(screen.getByRole('button', usePremium)).toBeEnabled();
    expect(screen.queryByText(/فرم معتبر نیست/)).toBeNull();
    setCeiling(premiumLabel, latest.premiumMinor);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    setCeiling(deductibleLabel, latest.deductibleMinor);
    async function selectAndReview(): Promise<void> {
      const radio = await screen.findByRole('radio', { name: samples.sampleB });
      expect(radio).not.toBeChecked();
      const prior = screen.getByRole('region', previousComparison);
      expect(prior).toHaveTextContent('۵۱۰٬۰۰۲ ریال');
      expect(prior).toHaveTextContent('۳۵٬۰۰۲ ریال');
      fireEvent.click(within(prior).getByRole('button', selectFreshSecond));
      const selected = screen.getByRole('radio', { name: samples.sampleB });
      expect(selected).toBeChecked();
      expect(selected).toHaveFocus();
      expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
      expect(screen.getByRole('region', previousComparison)).toHaveTextContent(
        `پیشنهاد تازهٔ ${samples.sampleB} انتخاب شده است`,
      );
      expect(submission()).toBeNull();
      fireEvent.click(screen.getByRole('button', reviewSecond));
    }
    await selectAndReview();
    expect(await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/)).toBeVisible();
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(submission()).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    await selectAndReview();
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(submission()).toHaveValue('latest-confirm');
    expect(action.mock.calls.slice(1).map((call) => [...call[3]])).toEqual(
      ['new-b', 'latest-b'].map((token) => [
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, token],
      ]),
    );
    expect(refreshOffers).toHaveBeenCalledTimes(5);
    for (const [asset, policy, scope, form] of refreshOffers.mock.calls) {
      expect([asset, policy, scope]).toEqual([review.assetId, renewalPolicyId, 'buyer-org-a']);
      expect([...form]).toEqual([[CSRF_FIELD, review.csrfToken]]);
    }
    expect(action).toHaveBeenCalledTimes(3);
    expect(sessionStorage).toHaveLength(0);
  });

  it('recovers a request that became pending while comparing instead of starting another review', async () => {
    render(page(preview.offers));
    fireEvent.click(screen.getByText(toggle));
    const choose = await screen.findByRole('button', {
      name: `انتخاب پیشنهاد ${samples.sampleA} برای بررسی`,
    });
    const slot = 'rasta:insurance:buyer-org-a';
    sessionStorage.setItem(slot, 'existing-reference');
    fireEvent.click(choose);
    const status = screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' });
    expect(screen.queryByText(toggle)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    action.mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'existing-reference' });
    await act(async () => {
      fireEvent.click(status);
    });
    expect(action).toHaveBeenCalledTimes(1);
    expect([...reviewCall(0)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [renewalPolicyId ? RENEWAL_STATUS_FIELD : NEW_SALE_STATUS_FIELD, 'existing-reference'],
    ]);
    expect(sessionStorage.getItem(slot)).toBe('existing-reference');
  });

  it('updates exact one-rial differences and ties without making a selection or crossing tenants', async () => {
    const { rerender } = render(page(pair));
    fireEvent.click(screen.getByText(toggle));
    const table = within(await screen.findByRole('table', comparison));
    expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'مورد',
      samples.sampleA,
      samples.sampleB,
      `تفاوت ${samples.sampleA} نسبت به ${samples.sampleB}`,
    ]);
    expect(table.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      formatMoney(lower),
      formatMoney(high),
      '۱ ریال کمتر',
      formatMoney(high),
      formatMoney(lower),
      '۱ ریال بیشتر',
    ]);
    const next = { ...coverageWindow, validTo: '2028-02-11T00:00:00Z' };
    rerender(page({ sampleA: offer, sampleB: offer }, 'buyer-org-a', review.tokens, next));
    expect(screen.getByText(formatJalaliDateTime(next.validTo))).toBeVisible();
    expect(table.getAllByText('برابر')).toHaveLength(2);
    expect(table.queryByText(formatMoney(high))).toBeNull();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    rerender(page(pair, 'buyer-org-b'));
    expect(screen.queryByRole('table', comparison)).toBeNull();
    expect(screen.getByText(toggle).closest('details')).not.toHaveAttribute('open');
    expect(action).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('keeps both prices visible as limits change and clears the previous choice without submitting', async () => {
    const { container } = render(page(pair));
    await chooseFromComparison('sampleB');
    expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
    fireEvent.click(screen.getByText(toggle));
    const table = await screen.findByRole('table', comparison);

    setCeiling(premiumLabel, lower);
    expect(table).toBeVisible();
    expect(
      within(table)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual([
      formatMoney(lower),
      formatMoney(high),
      '۱ ریال کمتر',
      formatMoney(high),
      formatMoney(lower),
      '۱ ریال بیشتر',
    ]);
    expect(screen.getByText(`پیشنهاد ${samples.sampleB} قابل انتخاب نیست.`)).toBeVisible();
    expect(screen.getByText(/^مازاد بر سقف/)).toHaveTextContent('مازاد بر سقف حق بیمه ۱ ریال');
    expect(screen.getByRole('radio')).not.toBeChecked();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    const choose = screen.getByRole('button', { name: /^انتخاب پیشنهاد/ });
    expect(choose).toHaveAccessibleName(`انتخاب پیشنهاد ${samples.sampleA} برای بررسی`);
    fireEvent.click(choose);
    expect(screen.getByRole('radio', { name: samples.sampleA })).toBeChecked();
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toHaveValue(
      review.tokens.sampleA,
    );

    setCeiling(premiumLabel, '');
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    setCeiling(deductibleLabel, lower);
    fireEvent.click(screen.getByText(toggle));
    expect(await screen.findByRole('table', comparison)).toBeVisible();
    expect(screen.getByText(`پیشنهاد ${samples.sampleA} قابل انتخاب نیست.`)).toBeVisible();
    expect(screen.getByText(/^مازاد بر سقف/)).toHaveTextContent('مازاد بر سقف فرانشیز ۱ ریال');
    expect(screen.getByRole('button', { name: /^انتخاب پیشنهاد/ })).toHaveAccessibleName(
      `انتخاب پیشنهاد ${samples.sampleB} برای بررسی`,
    );
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('explains both excesses and requires a fresh signed review when the only choice expires', async () => {
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockImplementation(submit);
    const over = { ...preview.offers.sampleB, deductibleMinor: '37500' };
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { sampleA: over, sampleB: offer },
      },
      tokens: { sampleA: 'replacement-a', sampleB: 'replacement-b' },
      ...(renewalPolicyId && { current: preview.current }),
    });
    render(page({ sampleA: offer, sampleB: over }));
    setCeiling(premiumLabel, '۵۰۰٬۰۰۰');
    setCeiling(deductibleLabel, '۳۵٬۰۰۰');
    fireEvent.click(screen.getByText(toggle));
    expect(await screen.findByRole('table', comparison)).toHaveTextContent('۳۷٬۵۰۰ ریال');
    expect(screen.getByText('مازاد بر سقف حق بیمه ۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(screen.getByText('مازاد بر سقف فرانشیز ۲٬۵۰۰ ریال')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^انتخاب پیشنهاد/ }));
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }));
    const refresh = await screen.findByRole('button', refreshComparison);
    expect([...reviewCall(0)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, review.tokens.sampleA],
    ]);
    expect(screen.queryByText(toggle)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();

    fireEvent.click(refresh);
    await screen.findByText(toggle);
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent(
      `پیشنهاد تازهٔ ${samples.sampleA} در حال حاضر قابل انتخاب نیست`,
    );
    expect(within(prior).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    await chooseFromComparison('sampleB');
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
    jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({ ...freshSecond, offer });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, 'replacement-b'],
    ]);
    expect(reviewInsuranceQuote).toHaveBeenCalledWith(
      {},
      review.assetId,
      renewalPolicyId,
      'replacement-b',
      'COMPARE',
    );
    expect(action).toHaveBeenCalledTimes(2);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });

  it('withdraws the comparison when an offer is unavailable, unsigned or neither fits the ceilings', async () => {
    const { rerender } = render(page(pair));
    fireEvent.click(screen.getByText(toggle));
    expect(await screen.findByRole('table', comparison)).toBeVisible();
    rerender(page({ ...pair, sampleA: { status: 'UNAVAILABLE' } }));
    expect(screen.queryByText(toggle)).toBeNull();
    expect(screen.queryByRole('table', comparison)).toBeNull();
    rerender(page(pair, 'buyer-org-a', { sampleA: review.tokens.sampleA }));
    expect(screen.queryByText(toggle)).toBeNull();
    setCeiling(premiumLabel, lower);
    expect(screen.queryByText(toggle)).toBeNull();
    rerender(page(pair, 'buyer-org-a', { sampleB: review.tokens.sampleB }));
    expect(screen.queryByText(toggle)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    rerender(page(pair));
    setCeiling(premiumLabel, 'invalid');
    expect(screen.queryByText(toggle)).toBeNull();
    setCeiling(premiumLabel, lower);
    setCeiling(deductibleLabel, lower);
    expect(screen.queryByText(toggle)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps confirmation untouched and withholds differences for stale reviewed terms', async () => {
    action.mockResolvedValueOnce({
      ...freshSecond,
      window: { ...coverageWindow, validFrom: '2027-01-11T00:00:00.000Z' },
    });
    const { rerender, container } = render(page(preview.offers));
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const confirmation = await screen.findByRole('button', confirm);
    fireEvent.click(screen.getByText(toggle));
    expect(await screen.findByRole('table', comparison)).toHaveTextContent('۱۰٬۰۰۰ ریال کمتر');
    fireEvent.click(screen.getByText(toggle));
    expect(confirmation).toBeEnabled();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue('fresh-b');
    rerender(page({ ...preview.offers, sampleB: { ...freshSecond.offer, deductibleMinor: '0' } }));
    expect(screen.queryByText(toggle)).toBeNull();
    rerender(
      page(preview.offers, 'buyer-org-a', review.tokens, {
        ...coverageWindow,
        validFrom: '2027-01-12T00:00:00Z',
      }),
    );
    expect(screen.queryByText(toggle)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(Array.from(reviewCall(0)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, review.tokens.sampleB],
    ]);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  });
});

it('adjusts renewal limits locally and drops confirmation when switching offers', async () => {
  action.mockResolvedValueOnce(freshSecond).mockResolvedValueOnce({
    kind: 'REVIEWED',
    window: coverageWindow,
    sample: 'sampleA',
    offer,
    confirmation: 'fresh-a',
    recoveryReference: 'status-a',
  });
  render(
    <InsuranceReview
      {...choiceProps}
      newSale={undefined}
      requireSelection={false}
      review={{ ...review, recoveryKey: 'scope', renewalPolicyId: policyId, preview }}
    />,
  );
  fireEvent.click(screen.getByRole('button', usePremium));
  setCeiling(deductibleLabel, '۳۴٬۹۹۹');
  fireEvent.click(screen.getByRole('button', adjustB));
  expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('510000');
  expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
  const second = screen.getByRole('radio', { name: samples.sampleB });
  expect(second).toHaveFocus();
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  expect(screen.queryByRole('button', reviewSecond)).toBeNull();
  fireEvent.click(second);
  const table = screen.getByRole('table', { name: /مقایسهٔ پیش از بررسی/ });
  expect(table).toHaveTextContent(samples.sampleB);
  expect(table).toHaveTextContent(/۴۲۰٬۰۰۰ ریال.*۵۱۰٬۰۰۰ ریال/);
  expect(table).toHaveTextContent(formatJalaliDateTime(preview.current.validFrom));
  expect(table).toHaveTextContent(formatJalaliDateTime(coverageWindow.validTo));
  expect(action).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', reviewSecond));
  expect((await screen.findByRole('button', confirm)).closest('form')).toHaveFormValues({
    [SUBMISSION_FIELD]: freshSecond.confirmation,
  });
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.getByRole('table', { name: /مقایسهٔ پیش از بررسی/ })).toHaveTextContent(
    /۴۲۰٬۰۰۰ ریال.*۵۰۰٬۰۰۰ ریال/,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
  expect((await screen.findByRole('button', confirm)).closest('form')).toHaveFormValues({
    [SUBMISSION_FIELD]: 'fresh-a',
  });
  expect(action).toHaveBeenCalledTimes(2);
  for (const [index, token] of [review.tokens.sampleB, review.tokens.sampleA].entries()) {
    const [asset, policy, previous, form] = reviewCall(index);
    expect([asset, policy, previous]).toEqual([review.assetId, policyId, { kind: 'IDLE' }]);
    expect(Array.from(form.entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, token],
    ]);
  }
  expect(sessionStorage.length).toBe(0);
});

it('stops at renewal review when eligibility expires after adjustment, even with sale offers', async () => {
  const comparisonHref = '/assets/AST-TEST?renewalPolicyId=INS-TEST#insurance-quotes';
  action.mockResolvedValueOnce({ kind: 'UNAVAILABLE', comparisonHref });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{
        ...review,
        renewalPolicyId: policyId,
        preview,
        tokens: { sampleB: review.tokens.sampleB },
      }}
    />,
  );
  setCeiling(premiumLabel, '0');
  expect(screen.queryByRole('button', adjustA)).toBeNull();
  fireEvent.click(screen.getByRole('button', adjustB));
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
  fireEvent.click(screen.getByRole('button', reviewSecond));
  expect(
    await screen.findByRole('link', { name: /بازگشت به مقایسهٔ تازهٔ تمدید/ }),
  ).toHaveAttribute('href', comparisonHref);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(action).toHaveBeenCalledTimes(1);
  const [asset, policy, , form] = reviewCall(0);
  expect([asset, policy]).toEqual([review.assetId, policyId]);
  expect(Array.from(form.entries())).toEqual([
    [CSRF_FIELD, review.csrfToken],
    [BASELINE_FIELD, review.tokens.sampleB],
  ]);
  expect(sessionStorage.length).toBe(0);
});

describe('selected new sale blocked by session storage before dispatch', () => {
  const slot = 'rasta:insurance:sale-scope';
  const sale = {
    ...review,
    recoveryKey: 'sale-scope',
    renewalPolicyId: null,
    selections: { sampleA: 'a'.repeat(43), sampleB: 'b'.repeat(43) },
  };
  const page = <InsuranceReview {...choiceProps} requireSelection review={sale} />;
  const renewed = {
    ...freshSecond,
    confirmation: 'reviewed-again',
    recoveryReference: 'new-status',
  };

  async function selectSale(): Promise<void> {
    action.mockResolvedValueOnce(freshSecond);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    await screen.findByRole('button', confirm);
  }

  async function blockSale(): Promise<void> {
    const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('full');
    });
    try {
      fireEvent.click(screen.getByRole('button', confirm));
      await screen.findByRole('button', retrySecond);
    } finally {
      storage.mockRestore();
    }
  }

  it.each(['throws', 'drops the write'])(
    'blocks persistent refusal (%s), then persists only the explicitly reconfirmed sale',
    async (failure) => {
      const view = render(page);
      await selectSale();
      const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        if (failure === 'throws') throw new Error('full');
      });
      try {
        fireEvent.click(screen.getByRole('button', confirm));
        expect(await screen.findByText(/ذخیرهٔ شناسهٔ پیگیری/)).toHaveTextContent(
          /درخواستی برای شبیه‌سازی ارسال نشد/,
        );
        await act(async () => {
          fireEvent.click(screen.getByRole('button', retrySecond));
        });
        expect(screen.getByRole('button', retrySecond)).toBeEnabled();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(slot)).toBeNull();
        expect(sessionStorage.getItem(slot + ':selection')).toBe(sale.selections.sampleB);
      } finally {
        storage.mockRestore();
      }
      action.mockResolvedValueOnce(renewed);
      fireEvent.click(screen.getByRole('button', retrySecond));
      const consent = await screen.findByRole('button', confirm);
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleB],
      ]);
      expect(reviewCall(1)[4]).toBe('REVIEW_SALE');
      expect(action).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage).toHaveLength(1);
      action.mockImplementationOnce(async () => {
        expect(sessionStorage.getItem(slot)).toBe(renewed.recoveryReference);
        return {
          kind: 'SIMULATED',
          sample: 'sampleB',
          window: coverageWindow,
          offer: renewed.offer,
          policyLookup: 'verified-lookup',
        };
      });
      fireEvent.click(consent);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect([...reviewCall(2)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, renewed.confirmation],
      ]);
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(slot + ':selection')).toBeNull();
      expect(JSON.parse(sessionStorage.getItem(slot + ':receipt')!)).toEqual([
        renewed.recoveryReference,
      ]);
      view.unmount();
      render(page);
      expect(screen.getByRole('button', reopen)).toBeEnabled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(3);
    },
  );

  it.each([false, true])(
    'recovers a direct sale when reading the write fails, preserving a different pending request (%s)',
    async (replaced) => {
      render(<InsuranceReview {...choiceProps} requireSelection={false} review={sale} />);
      action.mockResolvedValueOnce(freshSecond);
      fireEvent.click(screen.getByRole('button', reviewSecond));
      const consent = await screen.findByRole('button', confirm);
      const read = Storage.prototype.getItem;
      const denied = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
        this: Storage,
        key: string,
      ) {
        const value = read.call(this, key);
        if (key === slot && value) throw new Error('read refused');
        return value;
      });
      try {
        fireEvent.click(consent);
        await screen.findByRole('button', retrySecond);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', retrySecond));
        });
        expect(action).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', confirm)).toBeNull();
      } finally {
        denied.mockRestore();
      }
      expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
      if (replaced) sessionStorage.setItem(slot, 'another-request');
      else action.mockResolvedValueOnce(renewed);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', retrySecond));
      });
      expect(sessionStorage.getItem(slot)).toBe(replaced ? 'another-request' : null);
      expect(action).toHaveBeenCalledTimes(replaced ? 1 : 2);
      if (replaced) expect(screen.queryByRole('button', confirm)).toBeNull();
      else expect(screen.getByRole('button', confirm)).toBeEnabled();
    },
  );

  it('keeps a failed re-read retryable and yields to a pending sale arriving during the read', async () => {
    render(page);
    await selectSale();
    await blockSale();
    action.mockRejectedValueOnce(new Error('lost review')).mockImplementationOnce(async () => {
      sessionStorage.setItem(slot, 'newer-pending');
      return renewed;
    });
    fireEvent.click(screen.getByRole('button', retrySecond));
    expect(await screen.findByText(/پاسخ بررسی پیشنهاد دریافت نشد/)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', retrySecond));
    });
    expect(action).toHaveBeenCalledTimes(3);
    expect(action.mock.calls.every(([, , , form]) => !form.has(SUBMISSION_FIELD))).toBe(true);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('button', retrySecond)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe('newer-pending');
  });

  it.each([
    { ...renewed, sample: 'sampleA' as const },
    { ...renewed, window: shiftedWindow },
    { ...renewed, offer: { ...renewed.offer, premiumMinor: '510001' } },
    { ...renewed, offer: { ...renewed.offer, deductibleMinor: '35001' } },
  ])('does not accept a mismatched re-review %#', async (result) => {
    render(page);
    await selectSale();
    await blockSale();
    action.mockResolvedValueOnce(result);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', retrySecond));
    });
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('gives an intervening pending sale priority over the retry', async () => {
    render(page);
    await selectSale();
    await blockSale();
    sessionStorage.setItem(slot, 'other-pending');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', retrySecond));
    });
    expect(screen.queryByRole('button', retrySecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe('other-pending');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('requires explicit review of a changed price and retains that baseline on a second failure', async () => {
    render(page);
    await selectSale();
    await blockSale();
    const revised = { ...renewed, offer: { ...renewed.offer, premiumMinor: '510001' } };
    action.mockResolvedValueOnce({
      kind: 'CHANGED',
      restartToken: 'revised-b',
      restartSelection: 'c'.repeat(43),
      repricing: { sample: 'sampleB', original: freshSecond.offer, fresh: revised.offer },
    });
    fireEvent.click(screen.getByRole('button', retrySecond));
    const restart = await screen.findByRole('button', {
      name: `بررسی دوبارهٔ پیشنهاد ${samples.sampleB} با مبالغ تازه`,
    });
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.getByRole('table', { name: /تغییر مبالغ پیشنهادی/ })).toHaveTextContent(
      '۵۱۰٬۰۰۱',
    );
    action.mockResolvedValueOnce(revised);
    fireEvent.click(restart);
    await screen.findByRole('button', confirm);
    await blockSale();
    action.mockResolvedValueOnce({ ...revised, confirmation: 'consent-after-repricing' });
    fireEvent.click(screen.getByRole('button', retrySecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(reviewCall(2)[3].get(BASELINE_FIELD)).toBe('revised-b');
    expect(reviewCall(3)[3].get(BASELINE_FIELD)).toBe('revised-b');
    expect(action.mock.calls.every(([, , , form]) => !form.has(SUBMISSION_FIELD))).toBe(true);
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(sessionStorage.getItem(slot + ':selection')).toBe('c'.repeat(43));
  });
});

describe('same-offer repricing', () => {
  const restart = { name: `بررسی دوبارهٔ پیشنهاد ${samples.sampleB} با مبالغ تازه` };
  const changed = {
    kind: 'CHANGED',
    restartToken: 'review-repriced-b',
    comparisonHref: '/assets/AST-TEST#insurance-quotes',
    repricing: {
      sample: 'sampleB',
      original: freshSecond.offer,
      fresh: { premiumMinor: '510001', deductibleMinor: '35001' },
    },
  } as const;

  it('requires renewed consent for a repriced individual offer after confirmation', async () => {
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce(changed)
      .mockResolvedValueOnce({
        ...freshSecond,
        offer: { ...freshSecond.offer, ...changed.repricing.fresh },
        confirmation: 'consent-b',
      });
    render(individualPage());
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', reviewSecond));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', confirm));
    });
    expect(reviewCall(1)[3].getAll(SUBMISSION_FIELD)).toEqual([freshSecond.confirmation]);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', restart));
    });
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, individualSale.csrfToken],
      [BASELINE_FIELD, changed.restartToken],
    ]);
    const button = screen.getByRole('button', confirm);
    expect(button).toBeEnabled();
    expect(new FormData(button.closest('form')!).getAll(SUBMISSION_FIELD)).toEqual(['consent-b']);
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('only remembers revised terms after explicit review and never restores the confirmation', async () => {
    const key = 'rasta:insurance:sale-scope:selection';
    const sale = {
      ...review,
      recoveryKey: 'sale-scope',
      renewalPolicyId: null,
      selections: { sampleB: 'b'.repeat(43) },
    };
    const restartSelection = 'c'.repeat(43);
    const revised = { ...freshSecond.offer, ...changed.repricing.fresh };
    action
      .mockResolvedValueOnce({ ...changed, restartSelection })
      .mockResolvedValueOnce({ ...freshSecond, offer: revised });
    const first = render(
      <InsuranceReview {...choiceProps} requireSelection={false} review={sale} />,
    );
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const retry = await screen.findByRole('button', restart);
    expect(sessionStorage.getItem(key)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(sessionStorage.getItem(key)).toBe(restartSelection);
    first.unmount();
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        newSale={{ ...choiceProps.newSale, offers: { ...preview.offers, sampleB: revised } }}
        review={{ ...sale, selections: { sampleB: restartSelection } }}
      />,
    );
    expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });

  const requestFirst = { name: `دریافت شرایط تازهٔ پیشنهاد جایگزین ${samples.sampleA}` };
  describe('fresh alternative for a repriced offer', () => {
    const alternative = { name: 'پیشنهاد جایگزین برای بررسی' };
    const reviewFirst = { name: `بررسی پیشنهاد ${samples.sampleA}` };
    const updated = { ...offer, premiumMinor: '500007', deductibleMinor: '35004' };
    const refreshed = {
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: updated, sampleB: { ...offer, ...changed.repricing.fresh } },
      },
      tokens: { sampleA: 'fresh-terms-a', sampleB: 'fresh-terms-b' },
    } as const;

    describe('renewal', () => {
      const recoveryKey = 'renewal-scope';
      const comparisonHref = freshInsuranceComparisonHref('org-a', review.assetId, policyId);
      const repriced = { ...changed, comparisonHref };
      const renewal = {
        ...refreshed,
        current: preview.current,
        quote: { ...refreshed.quote, window: coverageWindow },
      };

      function startReview(refresh = policyRefresh): HTMLElement {
        const { container } = render(
          <InsuranceReview
            samples={samples}
            newSale={undefined}
            requireSelection
            review={{ ...review, recoveryKey, renewalPolicyId: policyId, preview }}
            source={preview.current}
            refresh={refresh}
            renewalHref={renewalHref}
          />,
        );
        fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
        fireEvent.click(screen.getByRole('button', reviewSecond));
        return container;
      }

      it('keeps the original policy and period through a separate fresh choice and review', async () => {
        const reviewed = {
          ...freshSecond,
          sample: 'sampleA',
          offer: updated,
          confirmation: 'renewal-confirm-a',
          recoveryReference: 'renewal-status-a',
        } as const;
        action
          .mockResolvedValueOnce(freshSecond)
          .mockResolvedValueOnce(repriced)
          .mockResolvedValueOnce(reviewed);
        refreshOffers.mockResolvedValueOnce(renewal);
        const container = startReview();
        fireEvent.click(await screen.findByRole('button', confirm));
        fireEvent.click(await screen.findByRole('button', requestFirst));
        const terms = await screen.findByRole('region', alternative);
        expect(terms).toHaveTextContent(formatJalaliDateTime(coverageWindow.validFrom));
        expect(terms).toHaveTextContent(formatJalaliDateTime(coverageWindow.validTo));
        expect(terms).not.toHaveTextContent(/۵۰۰٬۰۰۰|۳۵٬۰۰۰/);
        const choose = within(terms).getByRole('button');
        expect(choose).toHaveAccessibleDescription(/حق بیمه ۵۰۰٬۰۰۷ ریال، فرانشیز ۳۵٬۰۰۴ ریال/);
        expect(refreshOffers).toHaveBeenCalledTimes(1);
        const [asset, policy, scope, form] = refreshOffers.mock.calls[0]!;
        expect([asset, policy, scope, ...form]).toEqual([
          review.assetId,
          policyId,
          recoveryKey,
          [CSRF_FIELD, review.csrfToken],
        ]);
        expect(screen.getAllByRole('radio', { checked: false })).toHaveLength(2);
        expect(screen.queryByRole('button', reviewFirst)).toBeNull();
        expect(screen.queryByRole('button', restart)).toBeNull();
        fireEvent.click(choose);
        expect(screen.getByRole('radio', { name: samples.sampleA })).toBeChecked();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        expect(container).toHaveTextContent(
          /هیچ پرداختی انجام نمی‌شود، بیمه‌نامه‌ای صادر یا تمدید نمی‌شود/,
        );
        expect(action).toHaveBeenCalledTimes(2);
        fireEvent.click(screen.getByRole('button', reviewFirst));
        expect(await screen.findByRole('button', confirm)).toBeEnabled();
        const [reviewAsset, reviewPolicy, , baseline] = reviewCall(2);
        expect([reviewAsset, reviewPolicy, ...baseline]).toEqual([
          review.assetId,
          policyId,
          [CSRF_FIELD, review.csrfToken],
          [BASELINE_FIELD, renewal.tokens.sampleA],
        ]);
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(
          reviewed.confirmation,
        );
        expect(action).toHaveBeenCalledTimes(3);
        expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
        expect(sessionStorage).toHaveLength(0);
      });

      it.each([
        [
          'policy',
          freshInsuranceComparisonHref('org-a', review.assetId, 'INS-OTHER'),
          policyRefresh,
        ],
        ['asset', freshInsuranceComparisonHref('org-a', 'AST-OTHER', policyId), policyRefresh],
        [
          'organization',
          freshInsuranceComparisonHref('org-b', review.assetId, policyId),
          policyRefresh,
        ],
        ['source record', comparisonHref, { ...policyRefresh, policyId: 'INS-OTHER' }],
      ] as const)(
        'rejects a mismatched %s before requesting an alternative',
        async (_, href, refresh) => {
          action.mockResolvedValueOnce({ ...repriced, comparisonHref: href });
          startReview(refresh);
          expect(await screen.findByRole('button', restart)).toBeEnabled();
          expect(screen.queryByRole('button', requestFirst)).toBeNull();
          expect(screen.queryByRole('link', { name: /بازگشت به مقایسهٔ تازهٔ تمدید/ })).toBeNull();
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expect(refreshOffers).not.toHaveBeenCalled();
          expect(action).toHaveBeenCalledTimes(1);
          expect(sessionStorage).toHaveLength(0);
        },
      );

      it.each([
        ['missing source', { ...refreshed, quote: renewal.quote }],
        [
          'different source',
          { ...renewal, current: { ...preview.current, premiumMinor: '420001' } },
        ],
        ['shifted period', { ...renewal, quote: refreshed.quote }],
        ['coverage conflict', { ...renewal, quote: { ...renewal.quote, coverageOverlap: true } }],
        [
          'other coverage',
          {
            ...renewal,
            quote: { ...renewal.quote, window: { ...coverageWindow, coverage: otherCoverage } },
          },
        ],
      ] as const)('discards all terms and tokens on a %s', async (_, result) => {
        action.mockResolvedValueOnce(repriced);
        refreshOffers.mockResolvedValueOnce(result);
        const container = startReview();
        fireEvent.click(await screen.findByRole('button', requestFirst));
        expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
        expect(screen.queryByRole('region', alternative)).toBeNull();
        expect(screen.queryByRole('radio')).toBeNull();
        expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        expect(screen.getByRole('button', refreshComparison)).toBeEnabled();
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage).toHaveLength(0);
      });

      it('retries unavailable terms without selecting a fallback or submitting a renewal', async () => {
        action.mockResolvedValueOnce(repriced);
        refreshOffers
          .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
          .mockResolvedValueOnce({
            ...renewal,
            quote: {
              ...renewal.quote,
              offers: { ...renewal.quote.offers, sampleA: { status: 'UNAVAILABLE' } },
            },
            tokens: { sampleB: renewal.tokens.sampleB },
          })
          .mockResolvedValueOnce(renewal);
        const container = startReview();
        fireEvent.click(await screen.findByRole('button', requestFirst));
        await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/);
        expect(screen.queryByRole('radio')).toBeNull();
        fireEvent.click(screen.getByRole('button', refreshComparison));
        await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/);
        expect(screen.queryByRole('region', alternative)).toBeNull();
        expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
        expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
        expect(screen.queryByRole('button', reviewSecond)).toBeNull();
        fireEvent.click(screen.getByRole('button', refreshComparison));
        const terms = await screen.findByRole('region', alternative);
        expect(terms).toHaveTextContent('۵۰۰٬۰۰۷ ریال');
        expect(screen.getAllByRole('radio', { checked: false })).toHaveLength(2);
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        expect(refreshOffers).toHaveBeenCalledTimes(3);
        for (const [asset, policy, scope] of refreshOffers.mock.calls)
          expect([asset, policy, scope]).toEqual([review.assetId, policyId, recoveryKey]);
        expect(action).toHaveBeenCalledTimes(1);
        expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
        expect(sessionStorage).toHaveLength(0);
      });
    });

    it('reads both offers after repricing at confirmation and requires a separate choice and review', async () => {
      const reviewed = {
        ...freshSecond,
        sample: 'sampleA',
        window: shiftedWindow,
        offer: updated,
        confirmation: 'fresh-confirmation-a',
        recoveryReference: 'fresh-status-a',
      } as const;
      action
        .mockResolvedValueOnce(freshSecond)
        .mockResolvedValueOnce(changed)
        .mockResolvedValueOnce(reviewed);
      refreshOffers.mockResolvedValueOnce(refreshed);
      const { container } = render(salePage(preview.offers, true));
      setCeiling(premiumLabel, '520000');
      setCeiling(deductibleLabel, '36000');
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      fireEvent.click(await screen.findByRole('button', confirm));
      fireEvent.click(await screen.findByRole('button', requestFirst));

      const terms = await screen.findByRole('region', alternative);
      expect(terms).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
      expect(terms).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validTo));
      expect(terms).not.toHaveTextContent(/۵۰۰٬۰۰۰|۳۵٬۰۰۰/);
      const choose = within(terms).getByRole('button', {
        name: `انتخاب پیشنهاد جایگزین ${samples.sampleA} برای بررسی`,
      });
      expect(choose).toHaveAccessibleDescription(/حق بیمه ۵۰۰٬۰۰۷ ریال، فرانشیز ۳۵٬۰۰۴ ریال/);
      expect(screen.getByRole('region', previousComparison)).toHaveTextContent(samples.sampleB);
      expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('520000');
      expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('36000');
      expect(screen.getAllByRole('radio', { checked: false })).toHaveLength(2);
      expect(screen.queryByRole('button', reviewFirst)).toBeNull();
      expect(screen.queryByRole('button', restart)).toBeNull();
      expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
      expect(refreshOffers).toHaveBeenCalledTimes(1);
      const [asset, policy, scope, form] = refreshOffers.mock.calls[0]!;
      expect([asset, policy, scope, ...form]).toEqual([
        review.assetId,
        null,
        'sale-scope',
        [CSRF_FIELD, review.csrfToken],
      ]);

      fireEvent.click(choose);
      expect(screen.getByRole('radio', { name: samples.sampleA })).toBeChecked();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', reviewFirst));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect([...reviewCall(2)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, refreshed.tokens.sampleA],
      ]);
      expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(
        reviewed.confirmation,
      );
      expect(action).toHaveBeenCalledTimes(3);
      expect(sessionStorage).toHaveLength(0);
    });

    it.each([
      ['withdrawn', { status: 'UNAVAILABLE' }, /پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/],
      ['above premium', { ...offer, premiumMinor: '510001' }, /از سقف‌های انتخابی شما بیشتر است/],
      [
        'above deductible',
        { ...offer, deductibleMinor: '35001' },
        /از سقف‌های انتخابی شما بیشتر است/,
      ],
      ['unsigned', offer, /بررسی پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/],
    ] as const)(
      'leaves the remaining fresh offer unselected when the alternative is %s',
      async (reason, sampleA, message) => {
        action.mockResolvedValueOnce(changed);
        refreshOffers.mockResolvedValueOnce({
          ...refreshed,
          quote: { ...refreshed.quote, offers: { sampleA, sampleB: preview.offers.sampleB } },
          tokens:
            reason === 'unsigned' || sampleA.status === 'UNAVAILABLE'
              ? { sampleB: refreshed.tokens.sampleB }
              : refreshed.tokens,
        });
        render(salePage(preview.offers, false));
        setCeiling(premiumLabel, '510000');
        setCeiling(deductibleLabel, '35000');
        fireEvent.click(screen.getByRole('button', reviewSecond));
        fireEvent.click(await screen.findByRole('button', requestFirst));
        expect(await screen.findByText(message)).toBeVisible();
        expect(screen.queryByRole('region', alternative)).toBeNull();
        expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
        expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
        expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('510000');
        expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('35000');
        expect(screen.queryByRole('button', reviewFirst)).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage).toHaveLength(0);
      },
    );

    it('discards the picked alternative on a lost refresh and rejects old terms after retry', async () => {
      action
        .mockResolvedValueOnce({
          ...changed,
          repricing: { sample: 'sampleA', original: offer, fresh: updated },
        })
        .mockResolvedValueOnce({
          ...freshSecond,
          window: shiftedWindow,
          offer: refreshed.quote.offers.sampleB,
        });
      refreshOffers
        .mockResolvedValueOnce(refreshed)
        .mockRejectedValueOnce(new Error('private failure'))
        .mockResolvedValueOnce({
          ...refreshed,
          quote: {
            ...refreshed.quote,
            offers: { sampleA: updated, sampleB: { ...offer, premiumMinor: '510009' } },
          },
          tokens: { sampleA: 'latest-a', sampleB: 'latest-b' },
        });
      const { container } = render(salePage(preview.offers, false));
      fireEvent.click(screen.getByRole('button', reviewFirst));
      fireEvent.click(
        await screen.findByRole('button', {
          name: `دریافت شرایط تازهٔ پیشنهاد جایگزین ${samples.sampleB}`,
        }),
      );
      const first = await screen.findByRole('region', alternative);
      expect(screen.getByRole('radio', { name: samples.sampleB })).toHaveFocus();
      fireEvent.click(within(first).getByRole('button'));
      expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/);
      expect(container).not.toHaveTextContent('private failure');
      expect(screen.queryByRole('region', alternative)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      const latest = await screen.findByRole('region', alternative);
      expect(latest).toHaveTextContent('۵۱۰٬۰۰۹ ریال');
      expect(latest).not.toHaveTextContent('۵۱۰٬۰۰۱ ریال');
      expect(screen.getAllByRole('radio', { checked: false })).toHaveLength(2);
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(refreshOffers).toHaveBeenCalledTimes(3);
      fireEvent.click(within(latest).getByRole('button'));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/);
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, 'latest-b'],
      ]);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(2);
      expect(sessionStorage).toHaveLength(0);
    });
  });

  it.each([null, policyId])(
    'reviews only the fresh baseline before explicit reconfirmation (policy %s)',
    async (renewalPolicyId) => {
      const updated = {
        ...freshSecond,
        offer: { ...freshSecond.offer, ...changed.repricing.fresh },
        confirmation: 'confirm-repriced-b',
        recoveryReference: 'status-repriced-b',
      };
      action
        .mockResolvedValueOnce(freshSecond)
        .mockResolvedValueOnce(changed)
        .mockResolvedValueOnce(updated)
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      render(
        <InsuranceReview
          {...choiceProps}
          requireSelection
          review={{
            ...review,
            recoveryKey: 'scope',
            renewalPolicyId,
            ...(renewalPolicyId && { preview }),
          }}
        />,
      );
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      fireEvent.click(await screen.findByRole('button', confirm));
      const button = await screen.findByRole('button', restart);
      if (renewalPolicyId) expect(screen.queryByRole('button', requestFirst)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.length).toBe(0);
      expect(reviewCall(1)[3].get(SUBMISSION_FIELD)).toBe(freshSecond.confirmation);
      fireEvent.click(button);
      const reconfirm = await screen.findByRole('button', confirm);
      expect(action).toHaveBeenCalledTimes(3);
      const [asset, policy, previous, baseline] = reviewCall(2);
      expect([asset, policy, previous]).toEqual([
        review.assetId,
        renewalPolicyId,
        { kind: 'IDLE' },
      ]);
      expect([...baseline.entries()]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, changed.restartToken],
      ]);
      expect(sessionStorage.length).toBe(0);
      expect(screen.getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۱ ریال')).toBeVisible();
      expect(screen.getByText('فرانشیز نمونه ۳۵٬۰۰۱ ریال')).toBeVisible();
      expect(screen.queryByText(/۵۱۰٬۰۰۰ ریال|۳۵٬۰۰۰ ریال/)).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      fireEvent.click(reconfirm);
      await screen.findByText(/بررسی این پیشنهاد در دسترس نیست/);
      expect([...reviewCall(3)[3].entries()]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, updated.confirmation],
      ]);
      expect(action).toHaveBeenCalledTimes(4);
      expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
      refreshOffers.mockResolvedValueOnce({
        kind: 'COMPARISON',
        quote: {
          source: 'FIXTURE',
          window: coverageWindow,
          offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } },
        },
        tokens: { sampleA: 'remaining-a' },
        ...(renewalPolicyId && { current: preview.current }),
      });
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      const prior = screen.getByRole('region', { name: 'مقایسه با انتخاب قبلی' });
      expect(prior).toHaveTextContent('۵۱۰٬۰۰۱ ریال');
      expect(prior).toHaveTextContent('۳۵٬۰۰۱ ریال');
      expect(prior).not.toHaveTextContent('۵۱۰٬۰۰۰ ریال');
      expect(prior).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleB} در دسترس نیست`);
      expect(within(prior).queryByRole('button')).toBeNull();
      expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(4);
      expect(sessionStorage.length).toBe(0);
    },
  );

  it('retries the same read after a lost reply and returns to comparison on withdrawal', async () => {
    action
      .mockResolvedValueOnce(changed)
      .mockRejectedValueOnce(new Error('private error'))
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE', comparisonHref: changed.comparisonHref });
    render(salePage(preview.offers, false));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', restart));
    await screen.findByText(/پاسخ بررسی مبالغ تازه دریافت نشد/);
    fireEvent.click(screen.getByRole('button', restart));
    await screen.findByText(/بررسی این پیشنهاد در دسترس نیست/);
    expect(screen.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ بیمه' })).toHaveAttribute(
      'href',
      changed.comparisonHref,
    );
    for (const index of [1, 2]) {
      expect([...reviewCall(index)[3].entries()]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, changed.restartToken],
      ]);
    }
    expect(screen.queryByRole('button', restart)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it.each([
    [premiumLabel, '510000'],
    [deductibleLabel, '35000'],
  ] as const)('keeps the comparison escape when repricing exceeds %s', async (label, amount) => {
    action.mockResolvedValueOnce(changed);
    render(salePage(preview.offers, false));
    setCeiling(label, amount);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    await screen.findByText(/مبالغ تازه با سقف‌های انتخابی شما سازگار نیست/);
    expect(screen.queryByRole('button', restart)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ بیمه' })).toHaveAttribute(
      'href',
      changed.comparisonHref,
    );
    expect(action).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ['previous period', coverageWindow],
  ['different coverage', { ...shiftedWindow, coverage: otherCoverage }],
] as const)(
  'shows changed coverage separately and rejects a matching price for %s',
  async (_, reviewedWindow) => {
    const updated = { ...offer, premiumMinor: '510003', deductibleMinor: '35004' };
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ ...freshSecond, window: reviewedWindow, offer: updated });
    refreshOffers.mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { ...preview.offers, sampleB: updated },
      },
      tokens: { sampleB: 'shifted-b' },
    });
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{ ...review, recoveryKey: 'scope', renewalPolicyId: null }}
      />,
    );
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent('تاریخ شروع و پایان پوشش تغییر کرده است');
    expect(prior).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
    expect(prior).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validTo));
    expect(prior).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
    expect(prior).toHaveTextContent('۵۱۰٬۰۰۳ ریال');
    expect(prior).toHaveTextContent('۳۵٬۰۰۴ ریال');
    expect(within(prior).queryByRole('table')).toBeNull();
    fireEvent.click(within(prior).getByRole('button', selectFreshSecond));
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/)).toBeVisible();
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, 'shifted-b'],
    ]);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
  },
);

describe('renewal repriced by the owner before claiming', () => {
  const recoveryKey = 'renewal-repricing';
  const slot = 'rasta:insurance:' + recoveryKey;
  const page = (
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{ ...review, recoveryKey, renewalPolicyId: policyId, preview }}
    />
  );
  const next = {
    ...freshSecond,
    offer: { ...freshSecond.offer, premiumMinor: '510001', deductibleMinor: '35001' },
    confirmation: 'renewal-next-confirm',
    recoveryReference: 'renewal-next-status',
  };
  const replacement = {
    kind: 'COMPARISON',
    current: preview.current,
    quote: {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: next.offer },
    },
    tokens: { sampleB: 'renewal-next-token' },
  } as const;
  const lookup = { name: 'بررسی وضعیت شبیه‌سازی' };

  async function submitOriginal(): Promise<void> {
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const submit = await screen.findByRole('button', confirm);
    await act(async () => {
      fireEvent.click(submit);
    });
  }

  it('compares both amounts, requires new consent and restores only the second status after a lost reply', async () => {
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ kind: 'CHANGED', replacement })
      .mockResolvedValueOnce(next)
      .mockRejectedValueOnce(new Error('lost acknowledgement'))
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation: next.recoveryReference });
    const first = render(page);
    await submitOriginal();
    const only = await screen.findByRole('radio', { name: samples.sampleB });
    expect(only).not.toBeChecked();
    expect(screen.getByText(/مبلغ پیشنهاد تمدید پیش از ثبت درخواست تغییر کرد/)).toBeVisible();
    const previous = screen.getByRole('region', previousComparison);
    for (const value of ['۵۱۰٬۰۰۰', '۵۱۰٬۰۰۱', '۳۵٬۰۰۰', '۳۵٬۰۰۱'])
      expect(previous).toHaveTextContent(value + ' ریال');
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(2);
    fireEvent.click(only);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const reconfirm = await screen.findByRole('button', confirm);
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, replacement.tokens.sampleB],
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    fireEvent.click(reconfirm);
    expect(await screen.findByRole('button', lookup)).toBeEnabled();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, next.confirmation],
    ]);
    expect(sessionStorage.getItem(slot)).toBe(next.recoveryReference);
    first.unmount();
    render(page);
    const status = screen.getByRole('button', lookup);
    expect(screen.getAllByRole('button')).toEqual([status]);
    fireEvent.click(status);
    await waitFor(() => expect(screen.getByRole('button', lookup)).toBeEnabled());
    expect(action).toHaveBeenCalledTimes(5);
    expect([...reviewCall(4)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [RENEWAL_STATUS_FIELD, next.recoveryReference],
    ]);
    expect(sessionStorage.getItem(slot)).toBe(next.recoveryReference);
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it.each([
    ['current policy', { ...replacement, current: { ...preview.current, premiumMinor: '420001' } }],
    ['period', { ...replacement, quote: { ...replacement.quote, window: shiftedWindow } }],
    [
      'unchanged price',
      { ...replacement, quote: { ...replacement.quote, offers: preview.offers } },
    ],
    ['unsigned offer', { ...replacement, tokens: {} }],
  ] as const)('rejects a mismatched replacement (%s)', async (_reason, invalid) => {
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ kind: 'CHANGED', replacement: invalid });
    render(page);
    await submitOriginal();
    expect(await screen.findByRole('button', refreshComparison)).toBeEnabled();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByText(/۵۱۰٬۰۰۱/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(refreshOffers).not.toHaveBeenCalled();
  });
});

describe('new sale refusal at review or confirmation', () => {
  const slot = 'rasta:insurance:sale-scope';
  const next = {
    ...freshSecond,
    window: shiftedWindow,
    offer: { ...freshSecond.offer, premiumMinor: '510001', deductibleMinor: '35001' },
    confirmation: 'next-b',
    recoveryReference: 'next-status',
  };
  const refusal = {
    kind: 'CHANGED',
    replacement: {
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: next.offer },
      },
      tokens: { sampleB: 'next-token' },
    },
  } as const;
  const lookup = { name: 'بررسی وضعیت شبیه‌سازی' };

  it('discards the refused selection and requires a fresh review and explicit confirmation', async () => {
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: next.confirmation });
    const { container } = render(salePage(preview.offers, false));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', confirm));
    const only = await screen.findByRole('radio', { name: samples.sampleB });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(only).not.toBeChecked();
    expect(screen.getByText(/پیشنهاد هنگام تأیید تغییر کرد/)).toBeVisible();
    const previous = screen.getByRole('region', previousComparison);
    expect(previous).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
    expect(previous).toHaveTextContent('۵۱۰٬۰۰۱ ریال');
    expect(previous).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);

    fireEvent.click(only);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const reconfirm = await screen.findByRole('button', confirm);
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, 'next-token'],
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    const token = container.querySelector<HTMLInputElement>(`input[name="${SUBMISSION_FIELD}"]`)!;
    token.value = freshSecond.confirmation;
    await act(async () => {
      fireEvent.click(reconfirm);
    });
    expect(action).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem(slot)).toBeNull();
    const restored = screen.getByRole('button', confirm);
    expect(new FormData(restored.closest('form')!).get(SUBMISSION_FIELD)).toBe(next.confirmation);
    fireEvent.click(restored);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(4));
    expect(await screen.findByRole('button', lookup)).toBeEnabled();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, next.confirmation],
    ]);
    expect(sessionStorage.getItem(slot)).toBe(next.recoveryReference);
  });

  const secondOnly = { sampleA: { status: 'UNAVAILABLE' }, sampleB: freshSecond.offer } as const;
  const alternative = {
    kind: 'COMPARISON',
    quote: {
      source: 'FIXTURE',
      window: shiftedWindow,
      offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } },
    },
    tokens: { sampleA: 'fresh-a' },
  } as const;
  const reviewFirst = { name: `بررسی پیشنهاد ${samples.sampleA}` };

  it.each(['review', 'confirmation'] as const)(
    'requires a fresh choice and consent when the selected offer becomes comparison-only at %s',
    async (stage) => {
      const first = {
        ...freshSecond,
        sample: 'sampleA',
        offer,
        confirmation: 'new-a',
        recoveryReference: 'status-a',
      } as const;
      const offset = stage === 'confirmation' ? 1 : 0;
      if (stage === 'confirmation') action.mockResolvedValueOnce(freshSecond);
      action
        .mockResolvedValueOnce({
          kind: 'CHANGED',
          replacement: {
            kind: 'COMPARISON',
            quote: {
              source: 'FIXTURE',
              window: coverageWindow,
              offers: preview.offers,
              saleCapabilities: { sampleA: 'SIMULATION', sampleB: 'COMPARISON_ONLY' },
            },
            tokens: { sampleA: 'fresh-a' },
          },
        })
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: first.confirmation });
      const { container } = render(salePage(preview.offers, false));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      if (stage === 'confirmation') fireEvent.click(await screen.findByRole('button', confirm));
      const only = await screen.findByRole('radio', { name: samples.sampleA });
      expect(screen.getAllByRole('radio')).toHaveLength(1);
      expect(only).not.toBeChecked();
      expect(screen.getByText(/پیشنهاد انتخابی اکنون فقط برای مقایسه است/)).toBeVisible();
      const previous = screen.getByRole('region', previousComparison);
      expect(previous).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleB} فقط برای مقایسه است`);
      expect(previous).toHaveTextContent(formatMoney(freshSecond.offer.premiumMinor));
      expect(container).toHaveTextContent(formatMoney(offer.premiumMinor));
      expect(screen.queryByRole('button', reviewFirst)).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(slot)).toBeNull();

      fireEvent.click(only);
      expect(action).toHaveBeenCalledTimes(offset + 1);
      fireEvent.click(screen.getByRole('button', reviewFirst));
      const reconfirm = await screen.findByRole('button', confirm);
      expect([...reviewCall(offset + 1)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, 'fresh-a'],
      ]);
      expect(sessionStorage.getItem(slot)).toBeNull();
      fireEvent.click(reconfirm);
      expect(await screen.findByRole('button', lookup)).toBeEnabled();
      expect([...reviewCall(offset + 2)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, first.confirmation],
      ]);
      expect(sessionStorage.getItem(slot)).toBe(first.recoveryReference);
    },
  );

  const refusedTerms = {
    sample: freshSecond.sample,
    window: freshSecond.window,
    offer: freshSecond.offer,
  };
  it.each([
    {
      change: 'withdrawal',
      replacement: alternative,
      token: alternative.tokens.sampleA,
      reviewButton: reviewFirst,
      reviewed: {
        kind: 'REVIEWED',
        sample: 'sampleA',
        window: shiftedWindow,
        offer,
        confirmation: 'new-a',
        recoveryReference: 'status-a',
      },
    },
    {
      change: 'repricing',
      replacement: refusal.replacement,
      token: refusal.replacement.tokens.sampleB,
      reviewButton: reviewSecond,
      reviewed: next,
    },
  ] as const)(
    'restores status only after a lost reply and requires new consent after verified $change',
    async ({ replacement, token, reviewButton, reviewed }) => {
      action
        .mockResolvedValueOnce(freshSecond)
        .mockRejectedValueOnce(new Error('lost reply'))
        .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: freshSecond.recoveryReference })
        .mockResolvedValueOnce({
          kind: 'PRE_DISPATCH_REFUSED',
          previousTerms: refusedTerms,
          replacement,
        })
        .mockResolvedValueOnce(reviewed)
        .mockResolvedValueOnce({
          kind: 'SIMULATED',
          sample: reviewed.sample,
          window: reviewed.window,
          offer: reviewed.offer,
          policyLookup: 'verified-lookup',
        });
      const page = salePage(preview.offers, false);
      const original = render(page);
      fireEvent.click(screen.getByRole('button', reviewSecond));
      fireEvent.click(await screen.findByRole('button', confirm));
      expect(await screen.findByRole('button', lookup)).toBeEnabled();
      expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
      original.unmount();
      const { container } = render(page);
      fireEvent.click(screen.getByRole('button', lookup));
      expect(await screen.findByText(/پاسخ شبیه‌ساز تأیید نشد/)).toBeVisible();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
      fireEvent.click(screen.getByRole('button', lookup));
      const choice = await screen.findByRole('radio', { name: samples[reviewed.sample] });
      for (const index of [2, 3]) {
        expect(reviewCall(index)[4]).toBe('COMPARE');
        expect([...reviewCall(index)[3]]).toEqual([
          [CSRF_FIELD, review.csrfToken],
          [NEW_SALE_STATUS_FIELD, freshSecond.recoveryReference],
        ]);
      }
      expect(choice).not.toBeChecked();
      expect(screen.getByText(/درخواست قبلی پیش از ارسال به شبیه‌ساز رد شد/)).toBeVisible();
      expect(screen.getByRole('region', previousComparison)).toHaveTextContent(
        formatMoney(freshSecond.offer.premiumMinor),
      );
      expect(container).toHaveTextContent(formatMoney(reviewed.offer.premiumMinor));
      expect(container).toHaveTextContent(formatMoney(reviewed.offer.deductibleMinor));
      expect(screen.queryByRole('button', reviewButton)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(slot + ':receipt')).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      fireEvent.click(choice);
      expect(action).toHaveBeenCalledTimes(4);
      fireEvent.click(screen.getByRole('button', reviewButton));
      const reconfirm = await screen.findByRole('button', confirm);
      expect([...reviewCall(4)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, token],
      ]);
      expect(action).toHaveBeenCalledTimes(5);
      fireEvent.click(reconfirm);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples[reviewed.sample] }),
      ).toBeVisible();
      expect([...reviewCall(5)[3]]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [SUBMISSION_FIELD, reviewed.confirmation],
      ]);
      expect(action).toHaveBeenCalledTimes(6);
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(slot + ':receipt')).toBe(
        JSON.stringify([reviewed.recoveryReference]),
      );
    },
  );

  it('does not retire a newer pending sale when a verified refusal arrives late', async () => {
    sessionStorage.setItem(slot, freshSecond.recoveryReference);
    action
      .mockImplementationOnce(async () => {
        sessionStorage.setItem(slot, 'other-ref');
        return {
          kind: 'PRE_DISPATCH_REFUSED',
          previousTerms: refusedTerms,
          replacement: alternative,
        };
      })
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(salePage(preview.offers, false));
    fireEvent.click(screen.getByRole('button', lookup));
    await waitFor(() => expect(screen.getByRole('button', lookup)).toBeEnabled());
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe('other-ref');
    fireEvent.click(screen.getByRole('button', lookup));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [NEW_SALE_STATUS_FIELD, 'other-ref'],
    ]);
  });

  it('keeps the alternative after withdrawal at initial review without selecting or buying it', async () => {
    action
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: next.confirmation });
    const firstOnly = { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } } as const;
    const { container } = render(salePage(firstOnly, false, { sampleA: review.tokens.sampleA }));
    fireEvent.click(screen.getByRole('button', reviewFirst));
    const only = await screen.findByRole('radio', { name: samples.sampleB });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(only).not.toBeChecked();
    expect(screen.getByText(/پیشنهاد انتخابی هنگام بررسی دیگر در دسترس نبود/)).toBeVisible();
    const previous = screen.getByRole('region', previousComparison);
    expect(previous).toHaveTextContent(formatMoney(offer.premiumMinor));
    expect(previous).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleA} در دسترس نیست`);
    expect(container).toHaveTextContent(formatMoney(next.offer.premiumMinor));
    expect(container).toHaveTextContent(formatMoney(next.offer.deductibleMinor));
    expect(container).toHaveTextContent(formatJalaliDateTime(next.window.validFrom));
    expect(screen.queryByRole('button', reviewFirst)).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(slot)).toBeNull();

    fireEvent.click(only);
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const button = await screen.findByRole('button', confirm);
    expect([...reviewCall(1)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, refusal.replacement.tokens.sampleB],
    ]);
    expect(action).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem(slot)).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByRole('button', lookup)).toBeEnabled();
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, next.confirmation],
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem(slot)).toBe(next.recoveryReference);
  });

  it('keeps the previous terms when a bound individual offer is withdrawn during review', async () => {
    action.mockResolvedValueOnce({
      kind: 'CHANGED',
      replacement: { ...alternative, selections: { sampleA: 'a'.repeat(43) } },
    });
    const { container } = render(individualPage());
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));

    expect(await screen.findByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    const previous = screen.getByRole('region', previousComparison);
    expect(previous).toHaveTextContent(formatMoney(freshSecond.offer.premiumMinor));
    expect(previous).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleB} در دسترس نیست`);
    expect(container).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
    expect(screen.queryByRole('button', reviewFirst)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(slot)).toBeNull();
  });

  it('requires selection, review and confirmation of a newly available alternative after withdrawal', async () => {
    const first = {
      kind: 'REVIEWED',
      sample: 'sampleA',
      window: shiftedWindow,
      offer,
      confirmation: 'new-a',
      recoveryReference: 'status-a',
    } as const;
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ kind: 'CHANGED', replacement: alternative })
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: first.confirmation });
    const { container } = render(salePage(secondOnly, false, { sampleB: review.tokens.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', confirm));
    const only = await screen.findByRole('radio', { name: samples.sampleA });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(only).not.toBeChecked();
    const previous = screen.getByRole('region', previousComparison);
    expect(previous).toHaveTextContent(formatMoney(freshSecond.offer.premiumMinor));
    expect(previous).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleB} در دسترس نیست`);
    expect(container).toHaveTextContent(formatMoney(offer.premiumMinor));
    expect(container).toHaveTextContent(formatMoney(offer.deductibleMinor));
    expect(screen.queryByRole('button', reviewFirst)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(2);

    fireEvent.click(only);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', reviewFirst));
    const reconfirm = await screen.findByRole('button', confirm);
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, alternative.tokens.sampleA],
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem(slot)).toBeNull();
    fireEvent.click(reconfirm);
    expect(await screen.findByRole('button', lookup)).toBeEnabled();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, first.confirmation],
    ]);
    expect(action).toHaveBeenCalledTimes(4);
    expect(sessionStorage.getItem(slot)).toBe(first.recoveryReference);
  });

  it('shows a quote-only alternative after withdrawal with no sale controls until a fresh read', async () => {
    action.mockResolvedValueOnce(freshSecond).mockResolvedValueOnce({
      kind: 'CHANGED',
      replacement: {
        ...alternative,
        quote: {
          ...alternative.quote,
          saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
        },
        tokens: {},
      },
    });
    refreshOffers.mockResolvedValueOnce(alternative);
    const { container } = render(salePage(secondOnly, false, { sampleB: review.tokens.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', confirm));
    const label = await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف فقط برای مقایسه است/);
    expect(label).toHaveTextContent(formatMoney(offer.premiumMinor));
    expect(label).toHaveTextContent(formatMoney(offer.deductibleMinor));
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', reviewFirst)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('offers only a fresh read when every offer was withdrawn at confirmation', async () => {
    action.mockResolvedValueOnce(freshSecond).mockResolvedValueOnce({
      kind: 'CHANGED',
      replacement: {
        kind: 'COMPARISON',
        quote: {
          ...refusal.replacement.quote,
          offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: { status: 'UNAVAILABLE' } },
        },
        tokens: {},
      },
    });
    refreshOffers.mockResolvedValueOnce(refusal.replacement);
    const { container } = render(salePage(preview.offers, false));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', confirm));
    expect(await screen.findByText(/فعلاً پیشنهادی برای انتخاب نیست/)).toBeVisible();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBeNull();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer uncertain attempt when an earlier refusal arrives late', async () => {
    action
      .mockResolvedValueOnce(freshSecond)
      .mockImplementationOnce(async () => {
        expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
        sessionStorage.setItem(slot, 'other-ref');
        return refusal;
      })
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(salePage(preview.offers, false));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', confirm));
    const check = await screen.findByRole('button', lookup);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    fireEvent.click(check);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(3));
    expect([...reviewCall(2)[3]]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [NEW_SALE_STATUS_FIELD, 'other-ref'],
    ]);
    expect(sessionStorage.getItem(slot)).toBe('other-ref');
  });
});

it('keeps expired terms through a failed read and requires a new choice for a shifted, partial quote', async () => {
  action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  refreshOffers
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: {
        source: 'FIXTURE',
        window: shiftedWindow,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: freshSecond.offer },
      },
      tokens: { sampleB: 'partial-b' },
    })
    .mockResolvedValueOnce({
      kind: 'COMPARISON',
      quote: { source: 'FIXTURE', window: shiftedWindow, offers: preview.offers },
      tokens: { sampleA: 'restored-a', sampleB: 'restored-b' },
    });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, recoveryKey: 'scope', renewalPolicyId: null }}
    />,
  );
  fireEvent.click(screen.getByRole('button', reviewSecond));
  fireEvent.click(await screen.findByRole('button', refreshComparison));
  expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
  const previous = (): HTMLElement => screen.getByRole('region', { name: 'مقایسه با انتخاب قبلی' });
  expect(previous()).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
  expect(within(previous()).queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', reviewSecond)).toBeNull();
  fireEvent.click(screen.getByRole('button', refreshComparison));
  const only = await screen.findByRole('radio', { name: samples.sampleB });
  expect(only).not.toBeChecked();
  expect(screen.getAllByRole('radio')).toHaveLength(1);
  expect(previous()).toHaveTextContent(formatJalaliDateTime(coverageWindow.validFrom));
  expect(previous()).toHaveTextContent(formatJalaliDateTime(shiftedWindow.validFrom));
  expect(previous()).toHaveTextContent(/مبالغ این دو پوشش را نمی‌توان مستقیم مقایسه کرد/);
  expect(previous()).toHaveTextContent(`پیشنهاد تازهٔ ${samples.sampleA} در دسترس نیست`);
  expect(within(previous()).queryByRole('table')).toBeNull();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.queryByRole('button', reviewSecond)).toBeNull();
  fireEvent.click(within(previous()).getByRole('button', selectFreshSecond));
  expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
  expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
  fireEvent.click(screen.getByRole('button', refreshComparison));
  const restored = await screen.findByRole('radio', { name: samples.sampleA });
  for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
  expect(previous()).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
  expect(action).toHaveBeenCalledTimes(1);
  action.mockResolvedValueOnce({ ...freshSecond, sample: 'sampleA', window: shiftedWindow, offer });
  fireEvent.click(restored);
  fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }));
  expect(await screen.findByRole('button', confirm)).toBeEnabled();
  expect(Array.from(reviewCall(1)[3])).toEqual([
    [CSRF_FIELD, review.csrfToken],
    [BASELINE_FIELD, 'restored-a'],
  ]);
  expect(sessionStorage.length).toBe(0);
});

it('drops the previous selection and a late comparison when the buyer scope changes', async () => {
  let resolve!: (value: InsuranceActions.ComparisonState) => void;
  refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  action.mockResolvedValueOnce(freshSecond);
  const page = render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, recoveryKey: 'scope-a', renewalPolicyId: null }}
    />,
  );
  fireEvent.click(screen.getByRole('button', reviewSecond));
  fireEvent.click(await screen.findByRole('button', refreshComparison));
  expect(await screen.findByText(/این مقایسه به‌روز نیست/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', refreshComparison));
  expect(screen.getByRole('status')).toHaveTextContent(/در حال دریافت پیشنهادهای تازه/);
  expect(screen.getByRole('region', { name: 'مقایسه با انتخاب قبلی' })).toHaveTextContent(
    formatMoney(freshSecond.offer.premiumMinor),
  );
  expect(screen.queryByRole('button')).toBeNull();
  page.rerender(
    <InsuranceReview
      samples={samples}
      requireSelection
      newSale={{
        window: coverageWindow,
        offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } },
      }}
      review={{
        ...review,
        recoveryKey: 'scope-b',
        renewalPolicyId: null,
        tokens: { sampleA: 'other-a' },
      }}
    />,
  );
  await act(async () =>
    resolve({
      kind: 'COMPARISON',
      quote: { source: 'FIXTURE', ...choiceProps.newSale },
      tokens: { sampleB: 'late-b' },
    }),
  );
  expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
  expect(screen.queryByText(/۵۱۰٬۰۰۰/)).toBeNull();
  expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
  expect(screen.queryByRole('button', refreshComparison)).toBeNull();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(action).toHaveBeenCalledTimes(1);
  expect(sessionStorage.length).toBe(0);
});

it.each(['before', 'during'])(
  'only checks status for a sale pending %s a comparison refresh',
  async (when) => {
    const pending = (): void =>
      sessionStorage.setItem('rasta:insurance:scope', 'existing-reference');
    action
      .mockResolvedValueOnce(freshSecond)
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'existing-reference' });
    refreshOffers.mockImplementationOnce(async () => {
      pending();
      return {
        kind: 'COMPARISON',
        quote: { source: 'FIXTURE', ...choiceProps.newSale },
        tokens: { sampleA: 'new-a', sampleB: 'new-b' },
      };
    });
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{ ...review, recoveryKey: 'scope', renewalPolicyId: null }}
      />,
    );
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    if (when === 'before') pending();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    const status = await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' });
    expect(screen.getAllByRole('button')).toEqual([status]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(refreshOffers).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    await act(async () => {
      fireEvent.click(status);
    });
    expect(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(2);
    expect(Array.from(reviewCall(1)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [NEW_SALE_STATUS_FIELD, 'existing-reference'],
    ]);
    expect(sessionStorage.getItem('rasta:insurance:scope')).toBe('existing-reference');
  },
);

describe('renewal comparison with local limits', () => {
  const retry = { name: 'دریافت دوبارهٔ پیشنهادهای بیمه' };
  const originalId = 'INS_01J00000000000000000000001';
  const recoveryKey = 'renewal-retry';
  const unavailable = { status: 'UNAVAILABLE' } as const;
  const partial = { sampleA: offer, sampleB: unavailable };
  const fresh = {
    kind: 'COMPARISON',
    current: preview.current,
    quote: {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: { ...offer, premiumMinor: '510001' }, sampleB: freshSecond.offer },
    },
    tokens: { sampleA: 'updated-a', sampleB: 'updated-b' },
  } as const;

  const original = {
    ...preview.current,
    id: originalId,
    policyNumber: 'test-renewal',
    insurerName: 'نمونه',
    status: 'ACTIVE' as const,
    daysUntilExpiry: 1,
    renewalEligible: true,
    renewalRecoveryKey: recoveryKey,
  };

  function page({
    id = originalId,
    assetId = review.assetId,
    context = 'org-a',
    complete = false,
    ...overrides
  }: Partial<React.ComponentProps<typeof AssetRecords>> & {
    id?: string;
    assetId?: string;
    context?: string;
    complete?: boolean;
  } = {}): React.ReactElement {
    const policy = { ...original, id, ...(complete && { historyAnchor: 'policy-source' }) };
    const offers = complete ? preview.offers : partial;
    return (
      <AssetRecords
        now={new Date('2027-01-10T08:00:00Z')}
        inspections={{ kind: 'OK', data: [] }}
        policies={{ kind: 'OK', data: [policy] }}
        quoteLinks={{ assetId, context, requireSelection: true }}
        renewal={policy}
        quotes={{
          kind: 'OK',
          data: { source: 'FIXTURE', window: coverageWindow, offers },
          review: {
            ...review,
            assetId,
            renewalPolicyId: id,
            recoveryKey,
            preview: { ...preview, offers },
            tokens: complete ? review.tokens : { sampleA: review.tokens.sampleA },
          },
        }}
        {...overrides}
      />
    );
  }

  function setLimits(): void {
    setCeiling(premiumLabel, '۵۱۰٬۰۰۰');
    setCeiling(deductibleLabel, '۳۵٬۰۰۰');
  }

  function expectNoOfferChoices(): void {
    for (const name of Object.values(samples)) {
      expect(screen.queryByRole('radio', { name })).toBeNull();
    }
  }

  function expectLimitsWithoutSelection(): void {
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('۵۱۰٬۰۰۰');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('۳۵٬۰۰۰');
    for (const name of Object.values(samples)) {
      expect(screen.queryByRole('radio', { name, checked: true })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  }

  describe('fresh comparison from a reopened renewal receipt', () => {
    const slot = 'rasta:insurance:' + recoveryKey;
    const receiptSlot = slot + ':receipt';
    const reference = 'saved-renewal';
    const sibling = 'latest-renewal';
    const savedPair = JSON.stringify([sibling, reference]);
    const secondReceipt = { name: 'بررسی رسید تمدید شمارهٔ ۲' };
    const compare = { name: 'مقایسهٔ رسید تمدید با پیشنهادهای تازه' };
    const receipt = {
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample: 'sampleB',
      window: coverageWindow,
      offer: freshSecond.offer,
    } as const;

    function openSaved(
      result: InsuranceActions.InsuranceReviewState = receipt,
      saved = reference,
      element = page({ complete: true }),
      button = reopen,
    ): ReturnType<typeof render> {
      sessionStorage.setItem(receiptSlot, saved);
      action.mockResolvedValueOnce(result);
      const view = render(element);
      fireEvent.click(screen.getByRole('button', button));
      return view;
    }

    function expectStatusOnly(): void {
      expect(action).toHaveBeenCalledTimes(1);
      expect(Array.from(reviewCall(0)[3])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, reference],
      ]);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
    }

    it('compares the second saved receipt without promoting it or submitting a simulation', async () => {
      refreshOffers.mockResolvedValueOnce(fresh);
      const { container } = openSaved(receipt, savedPair, undefined, secondReceipt);
      const compareReceipt = await screen.findByRole('button', compare);
      expect(action).toHaveBeenCalledWith(
        review.assetId,
        originalId,
        { kind: 'IDLE' },
        expect.any(FormData),
      );
      expectStatusOnly();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(container.innerHTML).not.toContain(reference);
      expect(container.innerHTML).not.toContain(sibling);
      fireEvent.click(compareReceipt);
      expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      const previous = screen.getByRole('region', previousComparison);
      expect(previous).toHaveFocus();
      expect(previous).toHaveTextContent('رسید شبیه‌سازی تمدید شمارهٔ ۲ از ' + samples.sampleB);
      expect(previous).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(previous).toHaveTextContent(formatMoney(receipt.offer.deductibleMinor));
      expect(refreshOffers).toHaveBeenCalledWith(
        review.assetId,
        originalId,
        recoveryKey,
        expect.any(FormData),
      );
      expect(Array.from(refreshOffers.mock.calls[0]![3])).toEqual([[CSRF_FIELD, review.csrfToken]]);
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(receiptSlot)).toBe(savedPair);
      expectStatusOnly();
    });

    it('keeps a second receipt with a stale window out of fresh comparison', async () => {
      openSaved({ ...receipt, window: shiftedWindow }, savedPair, undefined, secondReceipt);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(receiptSlot)).toBe(savedPair);
      expectStatusOnly();
    });

    it('withholds receipt selection when the signed review belongs to a different policy', () => {
      const policy = {
        ...original,
        id: 'INS_01J00000000000000000000002',
        historyAnchor: 'policy-source',
      };
      sessionStorage.setItem(receiptSlot, savedPair);
      render(page({ complete: true, policies: { kind: 'OK', data: [policy] }, renewal: policy }));
      expect(screen.queryByRole('button', secondReceipt)).toBeNull();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(action).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(receiptSlot)).toBe(savedPair);
    });

    it.each([
      [
        'different policy terms',
        { ...fresh, current: { ...fresh.current, premiumMinor: '420001' } },
      ],
      ['a stale window', { ...fresh, quote: { ...fresh.quote, window: shiftedWindow } }],
    ] as const)('rejects fresh offers with %s for the chosen receipt', async (_, result) => {
      refreshOffers.mockResolvedValueOnce(result);
      openSaved(receipt, savedPair, undefined, secondReceipt);
      fireEvent.click(await screen.findByRole('button', compare));
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
      expectNoOfferChoices();
      expect(sessionStorage.getItem(receiptSlot)).toBe(savedPair);
      expectStatusOnly();
    });

    it('removes only the selected receipt when its status has expired', async () => {
      openSaved({ kind: 'UNAVAILABLE' }, savedPair, undefined, secondReceipt);
      expect(
        await screen.findByText(/رسید در دسترس نیست یا مهلت نمایش آن پایان یافته است/),
      ).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(receiptSlot)).toBe(JSON.stringify([sibling]));
      expectStatusOnly();
    });

    it.each(['organization', 'policy'])(
      'discards a chosen status after the %s changes',
      async (scope) => {
        let finish!: (value: InsuranceActions.InsuranceReviewState) => void;
        action.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        sessionStorage.setItem(receiptSlot, savedPair);
        const { rerender } = render(page({ complete: true }));
        fireEvent.click(screen.getByRole('button', secondReceipt));
        expect(screen.getByRole('button', secondReceipt)).toBeDisabled();
        const change =
          scope === 'organization'
            ? { context: 'org-b' }
            : { id: 'INS_01J00000000000000000000002' };
        rerender(page({ complete: true, ...change }));
        await act(async () => finish(receipt));
        expect(
          screen.queryByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
        ).toBeNull();
        expect(screen.queryByRole('button', compare)).toBeNull();
        expect(refreshOffers).not.toHaveBeenCalled();
        expect(sessionStorage.getItem(receiptSlot)).toBe(savedPair);
        expectStatusOnly();
      },
    );

    it('discards a late status when only the sibling receipt changed', async () => {
      const changed = JSON.stringify(['replacement', reference]);
      action.mockImplementationOnce(async () => {
        sessionStorage.setItem(receiptSlot, changed);
        return receipt;
      });
      sessionStorage.setItem(receiptSlot, savedPair);
      render(page({ complete: true }));
      fireEvent.click(screen.getByRole('button', secondReceipt));
      expect(await screen.findByText(/فهرست رسیدها یا شرایط تمدید تغییر کرده است/)).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(receiptSlot)).toBe(changed);
      expectStatusOnly();
    });

    it('carries signed receipt terms and requires explicit reselection and a new review', async () => {
      const updated = { ...receipt.offer, premiumMinor: '521000', deductibleMinor: '38000' };
      refreshOffers.mockResolvedValueOnce({
        ...fresh,
        quote: { ...fresh.quote, offers: { ...fresh.quote.offers, sampleB: updated } },
      });
      openSaved(receipt, JSON.stringify([reference]));
      fireEvent.click(await screen.findByRole('button', compare));
      const choice = await screen.findByRole('radio', { name: samples.sampleB });
      const previous = screen.getByRole('region', previousComparison);
      expect(previous).toHaveFocus();
      expect(previous).toHaveTextContent('رسید شبیه‌سازی تمدید از ' + samples.sampleB);
      expect(previous).toHaveTextContent('شخص ثالث');
      expect(previous).toHaveTextContent(formatJalaliDateTime(receipt.window.validFrom));
      expect(previous).toHaveTextContent(formatJalaliDateTime(receipt.window.validTo));
      expect(previous).toHaveTextContent(/مبالغ پیشنهاد تازه با رسید تفاوت دارند/);
      for (const amounts of [receipt.offer, updated]) {
        expect(previous).toHaveTextContent(formatMoney(amounts.premiumMinor));
        expect(previous).toHaveTextContent(formatMoney(amounts.deductibleMinor));
      }
      expect(refreshOffers).toHaveBeenCalledWith(
        review.assetId,
        originalId,
        recoveryKey,
        expect.any(FormData),
      );
      expect(Array.from(refreshOffers.mock.calls[0]![3])).toEqual([[CSRF_FIELD, review.csrfToken]]);
      expect(choice).not.toBeChecked();
      expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
      expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
      expect(screen.getByText(/مبلغی پرداخت نمی‌شود و پوششی/)).toBeVisible();
      expectStatusOnly();
      fireEvent.click(within(previous).getByRole('button', selectFreshSecond));
      expect(screen.getByRole('radio', { name: samples.sampleB })).toBeChecked();
      expectStatusOnly();
      action.mockResolvedValueOnce({ ...freshSecond, offer: updated });
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect(Array.from(reviewCall(1)[3])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, fresh.tokens.sampleB],
      ]);
      expect(action).toHaveBeenCalledTimes(2);
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(receiptSlot)).toBe(JSON.stringify([reference]));
    });

    it.each([
      ['a missing offer signature', { sampleA: review.tokens.sampleA }, review.csrfToken],
      ['a different verification session', review.tokens, 'another-session'],
    ] as const)('does not compare matching prices with %s', async (_, tokens, csrfToken) => {
      const policy = {
        ...original,
        historyAnchor: 'policy-source',
        verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'UNAVAILABLE' } as const,
        verificationRefresh: { ...policyRefresh, policyId: originalId, csrfToken },
      };
      openSaved(
        receipt,
        reference,
        page({
          complete: true,
          policies: { kind: 'OK', data: [policy] },
          renewal: policy,
          quotes: {
            kind: 'OK',
            data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
            review: { ...review, renewalPolicyId: originalId, recoveryKey, preview, tokens },
          },
        }),
      );
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expectStatusOnly();
    });

    it.each([
      [
        'different premium',
        { ...receipt, offer: { ...receipt.offer, premiumMinor: '510001' } },
        reference,
      ],
      [
        'different deductible',
        { ...receipt, offer: { ...receipt.offer, deductibleMinor: '35001' } },
        reference,
      ],
      ['different renewal period', { ...receipt, window: shiftedWindow }, reference],
      [
        'different coverage',
        { ...receipt, window: { ...coverageWindow, coverage: otherCoverage } },
        reference,
      ],
      ['multiple saved receipts', receipt, JSON.stringify([reference, 'other-reference'])],
    ] as const)('does not carry a receipt with %s', async (_, result, saved) => {
      openSaved(result, saved);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expectStatusOnly();
    });

    it.each([
      [
        'changed policy period',
        { ...fresh, current: { ...fresh.current, validTo: shiftedWindow.validFrom } },
      ],
      ['changed renewal period', { ...fresh, quote: { ...fresh.quote, window: shiftedWindow } }],
      [
        'changed coverage',
        {
          ...fresh,
          quote: { ...fresh.quote, window: { ...coverageWindow, coverage: otherCoverage } },
        },
      ],
      ['overlap', { ...fresh, quote: { ...fresh.quote, coverageOverlap: true } }],
      ['unsigned counterpart', { ...fresh, tokens: { sampleA: fresh.tokens.sampleA } }],
    ] as const)('discards all fresh tokens on %s, including on retry', async (_, result) => {
      refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(result);
      openSaved();
      fireEvent.click(await screen.findByRole('button', compare));
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', refreshComparison));
      expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
      expect(screen.getByRole('region', previousComparison)).toHaveTextContent(
        formatMoney(receipt.offer.premiumMinor),
      );
      expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
      expectNoOfferChoices();
      expect(refreshOffers).toHaveBeenCalledTimes(2);
      expectStatusOnly();
    });

    it('never promotes a pending status lookup to a saved receipt comparison', async () => {
      sessionStorage.setItem(slot, reference);
      action.mockResolvedValueOnce(receipt);
      render(page({ complete: true }));
      fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' }));
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(screen.queryByRole('button', compare)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expectStatusOnly();
    });

    it.each(['before', 'during'])(
      'prioritizes a pending request appearing %s refresh',
      async (when) => {
        const pending = 'unresolved-renewal';
        refreshOffers.mockImplementationOnce(async () => {
          sessionStorage.setItem(slot, pending);
          return fresh;
        });
        openSaved();
        const button = await screen.findByRole('button', compare);
        if (when === 'before') sessionStorage.setItem(slot, pending);
        fireEvent.click(button);
        expect(await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeEnabled();
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expectNoOfferChoices();
        expect(refreshOffers).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
        expect(sessionStorage.getItem(slot)).toBe(pending);
        expect(sessionStorage.getItem(receiptSlot)).toBe(reference);
        expectStatusOnly();
      },
    );

    it('removes the receipt comparison when the session is refused', async () => {
      refreshOffers.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
      openSaved();
      fireEvent.click(await screen.findByRole('button', compare));
      expect(await screen.findByText(/نشست شما پایان یافته است/)).toBeVisible();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      expectNoOfferChoices();
      expectStatusOnly();
    });

    it.each(['organization', 'policy access', 'saved receipt'])(
      'ignores a late reply after losing %s',
      async (lost) => {
        let finish!: (result: InsuranceActions.ComparisonState) => void;
        refreshOffers.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const { rerender } = openSaved();
        fireEvent.click(await screen.findByRole('button', compare));
        expect(screen.getByRole('region', previousComparison)).toBeVisible();
        if (lost === 'saved receipt') sessionStorage.setItem(receiptSlot, 'replacement');
        else if (lost === 'organization') rerender(page({ complete: true, context: 'org-b' }));
        else rerender(page({ complete: true, policies: { kind: 'FORBIDDEN' } }));
        await act(async () => finish(fresh));
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
        expect(
          screen.queryByText(formatMoney(fresh.quote.offers.sampleA.premiumMinor), {
            exact: false,
          }),
        ).toBeNull();
        expectStatusOnly();
      },
    );
  });

  it('keeps refreshing a complete renewal restored by a partial retry', async () => {
    refreshOffers.mockResolvedValueOnce(fresh).mockResolvedValueOnce({
      ...fresh,
      quote: { ...fresh.quote, window: shiftedWindow },
    });
    render(page());
    setLimits();
    expect(screen.queryByRole('button', refreshComparison)).toBeNull();
    fireEvent.click(screen.getByRole('button', retry));
    const repeat = await screen.findByRole('button', refreshComparison);
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expectLimitsWithoutSelection();
    fireEvent.click(repeat);
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expectNoOfferChoices();
    expectLimitsWithoutSelection();
    expect(refreshOffers).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['missing signature', { ...fresh, tokens: { sampleB: 'updated-b' } }],
    ['changed policy', { ...fresh, current: { ...fresh.current, premiumMinor: '420001' } }],
  ] as const)('does not enable complete refresh after a retry with a %s', async (_, result) => {
    refreshOffers.mockResolvedValueOnce(result);
    render(page());
    setLimits();
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('button', refreshComparison)).toBeNull();
    expectLimitsWithoutSelection();
  });

  it('updates both complete renewal offers before selection and reviews only the new terms', async () => {
    const changed = { ...offer, premiumMinor: '500007', deductibleMinor: '35004' };
    refreshOffers.mockResolvedValueOnce({
      ...fresh,
      quote: { ...fresh.quote, offers: { ...fresh.quote.offers, sampleB: changed } },
    });
    render(page({ complete: true }));
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', refreshComparison));

    const choice = await screen.findByRole('radio', { name: samples.sampleB });
    expect(choice).toHaveAccessibleDescription(/حق بیمه ۵۰۰٬۰۰۷ ریال فرانشیز ۳۵٬۰۰۴ ریال/);
    expect(screen.getByRole('radio', { name: samples.sampleA })).toHaveAccessibleDescription(
      /حق بیمه ۵۱۰٬۰۰۱ ریال/,
    );
    expect(choice).not.toBeChecked();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(screen.getByText(/مبلغی پرداخت نمی‌شود و پوششی/)).toBeVisible();
    expect(refreshOffers).toHaveBeenCalledTimes(1);
    const [asset, policy, key, form] = refreshOffers.mock.calls[0]!;
    expect([asset, policy, key]).toEqual([review.assetId, originalId, recoveryKey]);
    expect(Array.from(form)).toEqual([[CSRF_FIELD, review.csrfToken]]);
    fireEvent.click(choice);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    action.mockResolvedValueOnce({ ...freshSecond, offer: changed });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(Array.from(reviewCall(0)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, fresh.tokens.sampleB],
    ]);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it('clears the default choice and blocks confirmation if the refreshed price changes at review', async () => {
    refreshOffers.mockResolvedValueOnce(fresh);
    action.mockResolvedValueOnce({
      ...freshSecond,
      offer: { ...freshSecond.offer, premiumMinor: '500009' },
    });
    render(page({ complete: true, quoteLinks: { assetId: review.assetId, context: 'org-a' } }));
    expect(screen.getByRole('radio', { name: samples.sampleA })).toBeChecked();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    const choice = await screen.findByRole('radio', { name: samples.sampleB });
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    fireEvent.click(choice);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(
      await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده است/),
    ).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it('removes all choices and stops retries after a refused renewal refresh', async () => {
    refreshOffers.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    render(page({ complete: true }));
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('button', refreshComparison)).toBeNull();
    expectNoOfferChoices();
    expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
  });

  it('drops the old selection and unavailable offer, preserving limits across a failed retry', async () => {
    refreshOffers
      .mockResolvedValueOnce({
        ...fresh,
        quote: { ...fresh.quote, offers: partial },
        tokens: { sampleA: 'fresh-a' },
      })
      .mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValueOnce(fresh);
    render(page({ complete: true }));
    setLimits();
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/)).toBeVisible();
    expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expectLimitsWithoutSelection();

    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expect(screen.queryByText(/private-detail/)).toBeNull();
    expectNoOfferChoices();
    expectLimitsWithoutSelection();

    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expectLimitsWithoutSelection();
    expect(refreshOffers).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['missing policy', { kind: fresh.kind, quote: fresh.quote, tokens: fresh.tokens }],
    ['premium', { ...fresh, current: { ...fresh.current, premiumMinor: '420001' } }],
    ['insured value', { ...fresh, current: { ...fresh.current, insuredValueMinor: '1000000' } }],
    [
      'policy period',
      { ...fresh, current: { ...fresh.current, validFrom: shiftedWindow.validFrom } },
    ],
    ['renewal period', { ...fresh, quote: { ...fresh.quote, window: shiftedWindow } }],
    ['coverage conflict', { ...fresh, quote: { ...fresh.quote, coverageOverlap: true } }],
  ] as const)(
    'rejects a changed renewal source or period (%s) even on retry',
    async (_, result) => {
      refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(result);
      render(page({ complete: true }));
      for (let attempt = 0; attempt < 2; attempt++) {
        fireEvent.click(screen.getByRole('button', refreshComparison));
        expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
        expectNoOfferChoices();
        expect(screen.queryByRole('button', { name: /^بررسی پیشنهاد/ })).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
      }
      expect(refreshOffers).toHaveBeenCalledTimes(2);
      expect(action).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage.length).toBe(0);
    },
  );

  it.each<[string, Partial<React.ComponentProps<typeof AssetRecords>>]>([
    ['ambiguous policy', { policies: { kind: 'OK', data: [original, original] } }],
    ['missing policy', { policies: { kind: 'OK', data: [] } }],
    ['revoked history access', { policies: { kind: 'FORBIDDEN' } }],
    [
      'newly ineligible policy',
      { policies: { kind: 'OK', data: [{ ...original, renewalEligible: false }] } },
    ],
    [
      'changed policy',
      { policies: { kind: 'OK', data: [{ ...original, premiumMinor: '420001' }] } },
    ],
    [
      'changed scope',
      { policies: { kind: 'OK', data: [{ ...original, renewalRecoveryKey: 'other' }] } },
    ],
    ['different asset', { quoteLinks: { assetId: 'AST-OTHER', context: 'org-a' } }],
  ])('discards an in-flight complete comparison for a %s', async (_, overrides) => {
    let finish!: (result: InsuranceActions.ComparisonState) => void;
    refreshOffers.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(page({ complete: true }));
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(screen.getByText('در حال دریافت پیشنهادهای تازه…')).toBeVisible();
    expectNoOfferChoices();
    rerender(page({ complete: true, ...overrides }));
    await act(async () => finish(fresh));
    expect(screen.queryByRole('button', refreshComparison)).toBeNull();
    expectNoOfferChoices();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it('retries a failure in place and requires a new selection and review with the fresh token', async () => {
    refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(fresh);
    render(page());
    expect(screen.getByRole('link', retry)).toBeVisible();
    setLimits();
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    expect(screen.getByRole('button', { name: /^بررسی پیشنهاد/ })).toBeEnabled();
    expect(screen.queryByRole('link', retry)).toBeNull();
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    for (const name of Object.values(samples)) {
      expect(screen.queryByRole('radio', { name })).toBeNull();
    }
    expectLimitsWithoutSelection();

    fireEvent.click(screen.getByRole('button', retry));
    const choice = await screen.findByRole('radio', { name: samples.sampleB });
    expect(screen.getByText(/مبلغی پرداخت نمی‌شود و پوششی/)).toBeVisible();
    expect(refreshOffers).toHaveBeenCalledTimes(2);
    for (const [asset, policy, key, form] of refreshOffers.mock.calls) {
      expect([asset, policy, key]).toEqual([review.assetId, originalId, recoveryKey]);
      expect(Array.from(form)).toEqual([[CSRF_FIELD, review.csrfToken]]);
    }
    expect(screen.queryByRole('button', retry)).toBeNull();
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expectLimitsWithoutSelection();
    fireEvent.click(choice);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    action.mockResolvedValueOnce(freshSecond);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(Array.from(reviewCall(0)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, fresh.tokens.sampleB],
    ]);
    expect(sessionStorage.length).toBe(0);
  });

  it('requires a new choice after another partial result and stops on a CSRF refusal', async () => {
    refreshOffers
      .mockResolvedValueOnce({
        ...fresh,
        quote: { ...fresh.quote, offers: partial },
        tokens: { sampleA: 'fresh-a' },
      })
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    render(page());
    setLimits();
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/)).toBeVisible();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expectLimitsWithoutSelection();

    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('button', retry)).toBeNull();
    expect(screen.queryByRole('link', retry)).toBeNull();
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expectLimitsWithoutSelection();
  });

  it('keeps a copied premium on read failure and clears it when the policy premium changes', async () => {
    refreshOffers.mockRejectedValueOnce(new Error('private-detail')).mockResolvedValueOnce({
      ...fresh,
      current: { ...preview.current, premiumMinor: '420001' },
    });
    render(page());
    fireEvent.click(screen.getByRole('button', usePremium));
    setCeiling(deductibleLabel, '۳۵٬۰۰۰');
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expect(screen.queryByText(/private-detail/)).toBeNull();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(
      preview.current.premiumMinor,
    );

    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('۳۵٬۰۰۰');
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps a premium copied from a newer comparison when a subsequent refresh fails', async () => {
    const updated = { ...preview.current, premiumMinor: '520001' };
    refreshOffers
      .mockResolvedValueOnce({
        ...fresh,
        current: updated,
        quote: { ...fresh.quote, offers: partial },
        tokens: { sampleA: 'fresh-a' },
      })
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(page());
    setLimits();
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', usePremium));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(updated.premiumMinor);
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue(updated.premiumMinor);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    ['policy', 'INS_01J00000000000000000000002', review.assetId, 'org-a'],
    ['asset', originalId, 'AST-OTHER', 'org-a'],
    ['organization', originalId, review.assetId, 'org-b'],
  ])('clears limits and ignores late offers on a change of %s', async (_, id, asset, context) => {
    let finish!: (result: InsuranceActions.ComparisonState) => void;
    refreshOffers.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(page());
    setLimits();
    fireEvent.click(screen.getByRole('button', retry));
    expect(screen.getByText('در حال دریافت پیشنهادهای تازه…')).toBeVisible();
    rerender(page({ id, assetId: asset, context }));
    await act(async () => finish(fresh));
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: deductibleLabel })).toHaveValue('');
    expect(screen.getByRole('link', retry)).toBeVisible();
    expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: samples.sampleB })).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });
});

describe('fresh renewal comparison after a saved receipt no longer matches', () => {
  const slot = 'rasta:insurance:scope';
  const receiptSlot = slot + ':receipt';
  const reference = 'saved-reference';
  const scope = { ...review, recoveryKey: 'scope', renewalPolicyId: policyId, preview };
  const comparison = {
    kind: 'COMPARISON',
    quote: { source: 'FIXTURE', ...choiceProps.newSale },
    tokens: { sampleB: 'fresh-baseline' },
    current: { ...preview.current, premiumMinor: '9223372036854775806' },
  } as const;

  async function changedReceipt(): Promise<HTMLElement> {
    sessionStorage.setItem(receiptSlot, reference);
    action.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference });
    render(<InsuranceReview {...choiceProps} requireSelection={false} review={scope} />);
    fireEvent.click(screen.getByRole('button', reopen));
    const refresh = await screen.findByRole('button', refreshComparison);
    expect(screen.getByText(/اطلاعات بیمه‌نامهٔ فعلی یا شرایط تمدید تغییر کرده/)).toBeVisible();
    expectNoReceipt(policyId);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(Array.from(reviewCall(0)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [RENEWAL_STATUS_FIELD, reference],
    ]);
    expect(refreshOffers).not.toHaveBeenCalled();
    return refresh;
  }

  it('uses the changed current premium and only the newly selected, reviewed and confirmed offer', async () => {
    refreshOffers.mockResolvedValueOnce(comparison);
    fireEvent.click(await changedReceipt());
    const choice = await screen.findByRole('radio', { name: samples.sampleB });
    expect(refreshOffers).toHaveBeenCalledWith(
      review.assetId,
      policyId,
      'scope',
      expect.any(FormData),
    );
    expect(Array.from(refreshOffers.mock.calls[0]![3])).toEqual([[CSRF_FIELD, review.csrfToken]]);
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expect(choice).not.toBeChecked();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    fireEvent.click(choice);
    const amounts = screen.getByRole('table', { name: /مقایسهٔ پیش از بررسی/ });
    expect(amounts).toHaveTextContent(formatMoney(comparison.current.premiumMinor));
    expect(amounts).not.toHaveTextContent(formatMoney(preview.current.premiumMinor));
    expect(screen.queryByRole('button', confirm)).toBeNull();
    action.mockResolvedValueOnce(freshSecond).mockResolvedValueOnce({
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample: 'sampleB',
      window: coverageWindow,
      offer: freshSecond.offer,
    });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const confirmation = await screen.findByRole('button', confirm);
    expect(Array.from(reviewCall(1)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [BASELINE_FIELD, comparison.tokens.sampleB],
    ]);
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(sessionStorage.getItem(receiptSlot)).toBe(reference);
    fireEvent.click(confirmation);
    expect(await screen.findByText(/^رسید شبیه‌سازی/)).toBeVisible();
    expect(Array.from(reviewCall(2)[3])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect(action).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(receiptSlot)!)).toEqual([
      freshSecond.recoveryReference,
      reference,
    ]);
  });

  it('retries only the scoped comparison after loss of eligibility or a dropped response', async () => {
    refreshOffers
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...comparison, tokens: {} })
      .mockResolvedValueOnce(comparison);
    let refresh = await changedReceipt();
    for (let attempt = 0; attempt < 3; attempt++) {
      fireEvent.click(refresh);
      refresh = await screen.findByRole('button', refreshComparison);
      expect(screen.getByText(/مقایسهٔ تازهٔ تمدید در دسترس نیست/)).toBeVisible();
      expectNoReceipt(policyId);
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.getItem(receiptSlot)).toBe(reference);
    }
    fireEvent.click(refresh);
    expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(refreshOffers).toHaveBeenCalledTimes(4);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('keeps old terms and review controls hidden on refusal', async () => {
    refreshOffers.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    fireEvent.click(await changedReceipt());
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expectNoReceipt(policyId);
    expect(sessionStorage.getItem(receiptSlot)).toBe(reference);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each(['before', 'during'])(
    'keeps an outstanding renewal status-only when it appears %s refresh',
    async (when) => {
      const refresh = await changedReceipt();
      const pending = 'outstanding';
      const status = { name: 'بررسی وضعیت شبیه‌سازی' };
      if (when === 'before') sessionStorage.setItem(slot, pending);
      refreshOffers.mockImplementationOnce(async () => {
        sessionStorage.setItem(slot, pending);
        return comparison;
      });
      fireEvent.click(refresh);
      const check = await screen.findByRole('button', status);
      expect(refreshOffers).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(screen.getAllByRole('button')).toEqual([check]);
      action.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: pending });
      fireEvent.click(check);
      expect(await screen.findByRole('button', status)).toBeEnabled();
      expect(screen.queryByRole('button', refreshComparison)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(Array.from(reviewCall(1)[3])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, pending],
      ]);
      expect(action).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem(slot)).toBe(pending);
      expect(sessionStorage.getItem(receiptSlot)).toBe(reference);
    },
  );
});

it('compares the reviewed renewal fixture at confirmation and requires fresh selection', async () => {
  const comparisonHref = '/assets/AST-TEST?renewalPolicyId=INS-TEST#insurance-quotes';
  const updated = { ...offer, premiumMinor: '510002', deductibleMinor: '0' };
  refreshOffers.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce({
    kind: 'COMPARISON',
    quote: {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: offer, sampleB: updated },
    },
    tokens: { sampleA: 'new-a', sampleB: 'new-b' },
    current: preview.current,
  });
  action.mockResolvedValueOnce(freshSecond).mockResolvedValueOnce({
    kind: 'CHANGED',
    comparisonHref,
    repricing: {
      sample: 'sampleB',
      original: freshSecond.offer,
      fresh: { premiumMinor: '510001', deductibleMinor: '0' },
    },
  });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, recoveryKey: 'scope', renewalPolicyId: policyId, preview }}
    />,
  );
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
  fireEvent.click(screen.getByRole('button', reviewSecond));
  fireEvent.click(await screen.findByRole('button', confirm));
  const table = await screen.findByRole('table', { name: /تغییر مبالغ پیشنهادی بیمه‌گر نمونهٔ ب/ });
  expect(
    within(table)
      .getAllByRole('cell')
      .map((cell) => cell.textContent),
  ).toEqual([
    '۵۱۰٬۰۰۰ ریال',
    '۵۱۰٬۰۰۱ ریال',
    '۱ ریال افزایش',
    '۳۵٬۰۰۰ ریال',
    '۰ ریال',
    '۳۵٬۰۰۰ ریال کاهش',
  ]);
  expect(screen.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ تمدید' })).toHaveAttribute(
    'href',
    comparisonHref,
  );
  expect(
    screen.getByRole('button', { name: `دریافت شرایط تازهٔ پیشنهاد جایگزین ${samples.sampleA}` }),
  ).toBeEnabled();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
  expect(sessionStorage.length).toBe(0);
  fireEvent.click(screen.getByRole('button', refreshComparison));
  const retained = await screen.findByRole('table', { name: /تغییر مبالغ در مقایسهٔ قبلی/ });
  expect(screen.getByText(/این مقایسه به‌روز نیست/)).toBeVisible();
  expect(retained).toHaveTextContent('۵۱۰٬۰۰۱ ریال');
  expect(retained).toHaveTextContent('۳۵٬۰۰۰ ریال کاهش');
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('button', refreshComparison));
  const freshTable = await screen.findByRole('table', {
    name: /مقایسهٔ انتخاب قبلی با پیشنهاد تازهٔ/,
  });
  expect(retained).not.toBeInTheDocument();
  expect(freshTable).toHaveTextContent('۵۱۰٬۰۰۰ ریال');
  expect(freshTable).toHaveTextContent('۵۱۰٬۰۰۲ ریال');
  expect(freshTable).toHaveTextContent('۲ ریال افزایش');
  expect(refreshOffers).toHaveBeenCalledWith(
    review.assetId,
    policyId,
    'scope',
    expect.any(FormData),
  );
  expect(Array.from(refreshOffers.mock.calls[0]![3])).toEqual([[CSRF_FIELD, review.csrfToken]]);
  for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
  expect(screen.queryByRole('button', reviewSecond)).toBeNull();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(action).toHaveBeenCalledTimes(2);
  action.mockResolvedValueOnce({ ...freshSecond, offer: updated, confirmation: 'new-confirm' });
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
  expect(screen.queryByRole('button', confirm)).toBeNull();
  fireEvent.click(screen.getByRole('button', reviewSecond));
  expect(await screen.findByRole('button', confirm)).toBeEnabled();
  expect(Array.from(reviewCall(2)[3])).toEqual([
    [CSRF_FIELD, review.csrfToken],
    [BASELINE_FIELD, 'new-b'],
  ]);
  expect(sessionStorage.length).toBe(0);
});

it.each([
  [null, false],
  [null, true],
  [policyId, false],
  [policyId, true],
] as const)(
  'retries only the dropped baseline before enabling confirmation (policy %s, explicit selection %s)',
  async (renewalPolicyId, requireSelection) => {
    action.mockRejectedValueOnce(new Error('private error')).mockResolvedValueOnce(freshSecond);
    const { container } = render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={requireSelection}
        review={{
          ...review,
          recoveryKey: 'scope',
          renewalPolicyId,
          ...(renewalPolicyId && { preview }),
        }}
      />,
    );
    if (requireSelection || renewalPolicyId)
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const retry = await screen.findByRole('button', retrySecond);
    expect(screen.getByText(/پاسخ بررسی پیشنهاد .* دریافت نشد/)).toBeVisible();
    expect(screen.queryByText(/private error/)).toBeNull();
    expect(screen.queryByRole('heading', { name: /شرایط آزمایشی|رسید شبیه‌سازی/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    const submission = () => container.querySelector(`input[name="${SUBMISSION_FIELD}"]`);
    expect(submission()).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(sessionStorage).toHaveLength(0);

    fireEvent.click(retry);
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    expect(submission()).toHaveValue(freshSecond.confirmation);
    expect(screen.getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(screen.getByText('فرانشیز نمونه ۳۵٬۰۰۰ ریال')).toBeVisible();
    expect(screen.queryByRole('button', retrySecond)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    for (const [asset, policy, previous, form] of action.mock.calls) {
      expect([asset, policy, previous]).toEqual([
        review.assetId,
        renewalPolicyId,
        { kind: 'IDLE' },
      ]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleB],
      ]);
    }
    expect(sessionStorage).toHaveLength(0);
  },
);

it.each([
  [{ ...freshSecond, sample: 'sampleA', offer }, /بررسی این پیشنهاد در دسترس نیست/],
  [{ kind: 'REFUSED', reason: 'CSRF' }, /فرم معتبر نیست/],
  [{ kind: 'CHANGED' }, /شرایط پیشنهاد تغییر کرده است/],
] as const)(
  'blocks mismatched, refused or stale retry results (case %#)',
  async (result, message) => {
    action.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result);
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{ ...review, recoveryKey: 'scope', renewalPolicyId: null }}
      />,
    );
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(await screen.findByRole('button', retrySecond));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('button', retrySecond)).toBeNull();
    expect(screen.queryByRole('heading', { name: /شرایط آزمایشی|رسید شبیه‌سازی/ })).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(sessionStorage).toHaveLength(0);
  },
);

it('drops stale confirmation on a lost recheck and ignores a late retry across organizations', async () => {
  let resolve!: (value: typeof freshSecond) => void;
  action
    .mockResolvedValueOnce({ ...freshSecond, confirmation: 'old-b' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(
      new Promise((complete) => {
        resolve = complete;
      }),
    );
  const page = (recoveryKey: string) => (
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{ ...review, recoveryKey, renewalPolicyId: null }}
    />
  );
  const view = render(page('scope'));
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
  fireEvent.click(screen.getByRole('button', reviewSecond));
  expect(await screen.findByRole('button', confirm)).toBeVisible();
  fireEvent.click(screen.getByRole('button', reviewSecond));
  const retry = await screen.findByRole('button', retrySecond);
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.queryByRole('heading', { name: /شرایط آزمایشی/ })).toBeNull();
  fireEvent.click(retry);
  expect(retry).toBeDisabled();
  expect(action).toHaveBeenCalledTimes(3);
  view.rerender(page('other-org'));
  await act(async () => {
    resolve(freshSecond);
  });
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  expect(screen.queryByRole('button', retrySecond)).toBeNull();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.queryByRole('heading', { name: /شرایط آزمایشی/ })).toBeNull();
  expectNoReceipt(null);
  expect(sessionStorage).toHaveLength(0);
});

it('returns to the only renewal offer without enabling confirmation for review-only terms', async () => {
  action.mockResolvedValueOnce({
    kind: 'REVIEWED',
    sample: 'sampleA',
    window: coverageWindow,
    offer,
  });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{
        ...review,
        renewalPolicyId: policyId,
        tokens: { sampleA: review.tokens.sampleA },
        preview: { ...preview, offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } } },
      }}
    />,
  );
  const onlyOffer = { name: `بررسی پیشنهاد ${samples.sampleA}` };
  fireEvent.click(screen.getByRole('button', onlyOffer));
  const back = await screen.findByRole('button', discard);
  expect(screen.queryByRole('button', confirm)).toBeNull();
  fireEvent.click(back);
  expect(screen.getByRole('button', onlyOffer)).toHaveFocus();
  expect(screen.getByRole('button', onlyOffer)).toBeVisible();
  expect(screen.getByRole('table')).toHaveTextContent('۴۲۰٬۰۰۰ ریال');
  expect(action).toHaveBeenCalledTimes(1);
});

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  [policyId, RENEWAL_STATUS_FIELD],
] as const)(
  'allows only status recovery for uncertain submissions (policy %s)',
  async (renewalPolicyId, statusField) => {
    const confirmation = 'original';
    const recoveryReference = 'original-status';
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        sample: 'sampleA',
        window: coverageWindow,
        offer,
        confirmation,
        recoveryReference,
      })
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation })
      .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation })
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' })
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation });
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{
          ...review,
          recoveryKey: 'retry-scope',
          renewalPolicyId,
          ...(renewalPolicyId && { preview }),
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }));
    fireEvent.click(await screen.findByRole('button', confirm));
    expect(screen.queryByRole('button', discard)).toBeNull();
    const status = { name: 'بررسی وضعیت شبیه‌سازی' };
    const check = await screen.findByRole('button', status);
    expect(screen.getAllByRole('button')).toEqual([check]);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(check);
    expect(
      await screen.findByText(/شرایط پیشنهاد تغییر کرده است. نتیجهٔ شبیه‌سازی قبلی هنوز مشخص نیست/),
    ).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
    for (const guidance of [/نشست شما فعلاً در دسترس نیست/, /با عضویت در همان سازمان/]) {
      fireEvent.click(screen.getByRole('button', status));
      expect(await screen.findByText(guidance)).toHaveTextContent('نتیجهٔ شبیه‌سازی مشخص نیست');
      expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
      expect(screen.queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', status));
    expect(await screen.findByText(/پاسخ شبیه‌ساز تأیید نشد/)).toBeVisible();
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(action).toHaveBeenCalledTimes(6);
    for (const [asset, policy, , form] of action.mock.calls.slice(2)) {
      expect([asset, policy]).toEqual([review.assetId, renewalPolicyId]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [statusField, recoveryReference],
      ]);
    }
  },
);

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  [policyId, RENEWAL_STATUS_FIELD],
] as const)(
  'restores a lost acknowledgement after reload without another dispatch (policy %s)',
  async (renewalPolicyId, field) => {
    const recoveryKey = 'opaque-slot';
    const recoveryReference = 'opaque-reference';
    const slot = 'rasta:insurance:' + recoveryKey;
    const props = { ...review, recoveryKey, renewalPolicyId, ...(renewalPolicyId && { preview }) };
    const page = <InsuranceReview {...receiptProps} requireSelection review={props} />;
    const terms = {
      sample: 'sampleB',
      window: coverageWindow,
      offer: preview.offers.sampleB,
    } as const;
    const status = { name: 'بررسی وضعیت شبیه‌سازی' };
    let savedAtDispatch: string | null = null;
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        ...terms,
        confirmation: 'dispatch',
        recoveryReference,
      })
      .mockImplementationOnce(async () => {
        savedAtDispatch = sessionStorage.getItem(slot);
        throw new Error('lost acknowledgement');
      })
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: recoveryReference })
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
    const first = render(page);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    const dispatch = await screen.findByRole('button', confirm);
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(dispatch);
    expect(await screen.findByRole('button', status)).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
    expect(savedAtDispatch).toBe(recoveryReference);
    expect(sessionStorage.length).toBe(1);
    first.unmount();

    const second = render(page);
    expect(action).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
    const check = screen.getByRole('button', status);
    expect(screen.getAllByRole('button')).toEqual([check]);
    fireEvent.click(check);
    expect(await screen.findByText(/پاسخ شبیه‌ساز تأیید نشد/)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBe(recoveryReference);
    expect(screen.queryByRole('link')).toBeNull();
    second.unmount();

    const third = render(page);
    fireEvent.click(screen.getByRole('button', status));
    expect(
      await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
    ).toBeVisible();
    expect(screen.getByText(/حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال/)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expectReceiptRecord(renewalPolicyId);
    readPolicies.mockResolvedValueOnce({
      kind: 'POLICIES',
      historyHref: '/assets/current?ctx=buyer#policies',
      policies: [],
    });
    fireEvent.click(screen.getByRole('button', policyLookup));
    expect(await screen.findByRole('link', policyHistory)).toHaveAttribute(
      'href',
      '/assets/current?ctx=buyer#policies',
    );
    const empty = screen.getByText(/بیمه‌نامه‌ای با نوع پوشش و تاریخ‌های روی رسید پیدا نشد/);
    expect(empty).toBeVisible();
    expect(empty).toHaveTextContent('در سوابق قابل بررسی برای مالک فعلی');
    expect(empty).toHaveTextContent('از این جست‌وجو نمی‌توان نتیجه گرفت که دارایی بیمه ندارد');
    expect(readPolicies).toHaveBeenCalledTimes(1);
    expect(readPolicies).toHaveBeenCalledWith(
      review.assetId,
      renewalPolicyId,
      'verified-lookup',
      expect.any(FormData),
    );
    expect(action).toHaveBeenCalledTimes(4);
    expect(action.mock.calls[1]?.[3].get(SUBMISSION_FIELD)).toBe('dispatch');
    expect(Array.from(reviewCall(1)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [SUBMISSION_FIELD, 'dispatch'],
    ]);
    for (const [asset, policy, , form] of action.mock.calls.slice(2)) {
      expect([asset, policy]).toEqual([review.assetId, renewalPolicyId]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [field, recoveryReference],
      ]);
    }
    third.rerender(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...props, recoveryKey: 'another-scope' }}
      />,
    );
    expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
    expect(screen.queryByRole('link', policyHistory)).toBeNull();
    expect(screen.queryByRole('button', policyLookup)).toBeNull();
  },
);

describe('pending insurance status availability', () => {
  afterEach(() => {
    jest.mocked(verifyCsrf).mockReset();
    jest.mocked(confirmInsuranceSimulation).mockReset();
  });

  it.each([
    [null, RENEWAL_STATUS_FIELD, 'saved-reference', undefined],
    [policyId, NEW_SALE_STATUS_FIELD, 'saved-reference', undefined],
    [policyId, RENEWAL_STATUS_FIELD, 'saved-reference', 'extra'],
    [policyId, RENEWAL_STATUS_FIELD, 'saved-reference', SUBMISSION_FIELD],
    [policyId, RENEWAL_STATUS_FIELD, 'saved-reference', RENEWAL_STATUS_FIELD],
    [null, NEW_SALE_STATUS_FIELD, 'saved-reference', BASELINE_FIELD],
    [null, NEW_SALE_STATUS_FIELD, '', undefined],
    [policyId, RENEWAL_STATUS_FIELD, new File([], 'receipt'), undefined],
  ] as const)(
    'rejects a malformed or out-of-scope receipt lookup (%s, %s, %s, %s)',
    async (policy, field, input, extra) => {
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      const check = jest.mocked(confirmInsuranceSimulation).mockReset();
      const quote = jest.mocked(reviewInsuranceQuote).mockClear();
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      const form = new FormData();
      form.set(CSRF_FIELD, review.csrfToken);
      form.set(field, input);
      if (extra) form.append(extra, 'other-reference');
      await expect(submit(review.assetId, policy, { kind: 'IDLE' }, form)).resolves.toEqual({
        kind: 'UNAVAILABLE',
      });
      expect(check).not.toHaveBeenCalled();
      expect(quote).not.toHaveBeenCalled();
    },
  );

  it.each([
    [null, NEW_SALE_STATUS_FIELD, 'NEW_SALE_STATUS'],
    [policyId, RENEWAL_STATUS_FIELD, 'RENEWAL_STATUS'],
  ] as const)(
    'keeps an unavailable status read-only across reload and restored access (policy %s)',
    async (renewalPolicyId, field, operation) => {
      const recoveryKey = 'buyer-scope';
      const slot = 'rasta:insurance:' + recoveryKey;
      const { recoveryReference, confirmation, sample, window, offer } = freshSecond;
      const status = { name: 'بررسی وضعیت شبیه‌سازی' };
      const renewedCsrf = 'rotated-csrf';
      const statusTokens = [review.csrfToken, review.csrfToken, renewedCsrf, renewedCsrf];
      const page = (csrfToken: string) => (
        <InsuranceReview
          {...receiptProps}
          requireSelection
          review={{
            ...review,
            recoveryKey,
            renewalPolicyId,
            csrfToken,
            ...(renewalPolicyId && { preview }),
          }}
        />
      );
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockResolvedValueOnce(freshSecond).mockImplementation(submit);
      let activeCsrf = review.csrfToken;
      const csrf = jest
        .mocked(verifyCsrf)
        .mockReset()
        .mockImplementation((_, form) =>
          form.get(CSRF_FIELD) === activeCsrf ? { ok: true } : { ok: false, reason: 'MISMATCH' },
        );
      const check = jest.mocked(confirmInsuranceSimulation).mockReset();
      check
        .mockRejectedValueOnce(new Error('interrupted confirmation'))
        .mockRejectedValueOnce(new Error('interrupted status lookup'))
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({
          kind: 'SIMULATED',
          policyLookup: 'verified-lookup',
          sample,
          window,
          offer,
        });
      const first = render(page(review.csrfToken));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      fireEvent.click(await screen.findByRole('button', confirm));

      const expectPending = (): void => {
        expect({ ...sessionStorage }).toEqual({ [slot]: recoveryReference });
        expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.queryByRole('link')).toBeNull();
        expect(document.body).not.toHaveTextContent(
          /ریال|رسید شبیه‌سازی|صادر شد|تمدید شد|پوشش ایجاد شد/,
        );
        expect(document.body).not.toHaveTextContent(recoveryReference);
        expect(document.body).not.toHaveTextContent(confirmation);
        expect(screen.getByText(/درخواست شبیه‌سازی دوباره ارسال نمی‌شود/)).toBeVisible();
      };
      fireEvent.click(await screen.findByRole('button', status));
      expect(await screen.findByRole('button', status)).toBeVisible();
      expectPending();
      fireEvent.click(screen.getByRole('button', status));
      expect(await screen.findByText(/بررسی وضعیت فعلاً در دسترس نیست/)).toBeVisible();
      expectPending();
      first.unmount();

      activeCsrf = renewedCsrf;
      render(page(renewedCsrf));
      expect(action).toHaveBeenCalledTimes(4);
      expectPending();
      fireEvent.click(screen.getByRole('button', status));
      expect(await screen.findByText(/بررسی وضعیت فعلاً در دسترس نیست/)).toBeVisible();
      expectPending();
      fireEvent.click(screen.getByRole('button', status));
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(
        screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      if (renewalPolicyId) expect(screen.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
      expect({ ...sessionStorage }).toEqual({
        [slot + ':receipt']: JSON.stringify([recoveryReference]),
      });
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
        [review.assetId, renewalPolicyId, confirmation, 'CONFIRM'],
        ...statusTokens.map(() => [review.assetId, renewalPolicyId, recoveryReference, operation]),
      ]);
      expect(action).toHaveBeenCalledTimes(6);
      expect(csrf).toHaveBeenCalledTimes(5);
      for (const [index, token] of statusTokens.entries()) {
        expect(Array.from(reviewCall(index + 2)[3].entries())).toEqual([
          [CSRF_FIELD, token],
          [field, recoveryReference],
        ]);
      }
    },
  );

  it('ignores an unavailable status after changing scope or replacing the pending request', async () => {
    const slot = 'rasta:insurance:scope';
    const status = { name: 'بررسی وضعیت شبیه‌سازی' };
    const page = (recoveryKey: string, assetId: string) => (
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...review, assetId, recoveryKey, renewalPolicyId: null }}
      />
    );
    const original = page('scope', review.assetId);
    sessionStorage.setItem(slot, 'original-status');
    const view = render(original);
    const startCheck = (): (() => void) => {
      let complete!: () => void;
      action.mockReturnValueOnce(
        new Promise((resolve) => {
          complete = () => resolve({ kind: 'UNAVAILABLE' });
        }),
      );
      fireEvent.click(screen.getByRole('button', status));
      return complete;
    };
    const finishOriginal = startCheck();
    view.rerender(page('other-org', 'AST-OTHER'));
    await act(async () => finishOriginal());
    expect(screen.queryByRole('button', status)).toBeNull();
    expect(view.container).not.toHaveTextContent(/original-status|رسید شبیه‌سازی/);
    expect({ ...sessionStorage }).toEqual({ [slot]: 'original-status' });
    view.rerender(original);
    const finishSuperseded = startCheck();
    sessionStorage.setItem(slot, 'newer-status');
    await act(async () => finishSuperseded());
    expect(screen.getByRole('button', status).closest('form')).toHaveFormValues({
      [NEW_SALE_STATUS_FIELD]: 'newer-status',
    });
    expect({ ...sessionStorage }).toEqual({ [slot]: 'newer-status' });
    sessionStorage.setItem(slot, 'latest-status');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', status));
    });
    expect(screen.getByRole('button', status).closest('form')).toHaveFormValues({
      [NEW_SALE_STATUS_FIELD]: 'latest-status',
    });
    expect({ ...sessionStorage }).toEqual({ [slot]: 'latest-status' });
    expect(action).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
  });
});

describe.each([null, policyId])('refused insurance confirmation (policy %s)', (renewalPolicyId) => {
  const recoveryKey = 'test-refusal';
  const slot = 'rasta:insurance:' + recoveryKey;
  const page = (
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{ ...review, recoveryKey, renewalPolicyId, ...(renewalPolicyId && { preview }) }}
    />
  );
  const status = { name: 'بررسی وضعیت شبیه‌سازی' };

  async function reviewOffer(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    return screen.findByRole('button', confirm);
  }

  it.each([
    ['CSRF', /فرم معتبر نیست/],
    ['NO_SESSION', /نشست شما پایان یافته است/],
  ] as const)(
    'allows fresh review after a pre-dispatch %s refusal and reload',
    async (reason, message) => {
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      const dispatch = jest.mocked(confirmInsuranceSimulation).mockClear();
      action
        .mockResolvedValueOnce(freshSecond)
        .mockImplementationOnce(submit)
        .mockResolvedValueOnce({ ...freshSecond, confirmation: 'new-confirmation' });
      const first = render(page);
      const button = await reviewOffer();
      if (reason === 'NO_SESSION') jest.mocked(currentSession).mockResolvedValueOnce(null);
      else jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      fireEvent.click(button);
      expect(await screen.findByText(message)).toBeVisible();
      expect(reviewCall(1)[3].get(SUBMISSION_FIELD)).toBe(freshSecond.confirmation);
      expect(dispatch).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(slot + ':receipt')).toBeNull();
      first.unmount();

      render(page);
      expect(screen.queryByRole('button', status)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(await reviewOffer()).toBeVisible();
      expect([...reviewCall(2)[3].entries()]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleB],
      ]);
      expect(action).toHaveBeenCalledTimes(3);
    },
  );

  it('preserves a newer pending reference when the refusal arrives late', async () => {
    let refuse!: () => void;
    action.mockResolvedValueOnce(freshSecond).mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = () => resolve({ kind: 'REFUSED', reason: 'CSRF' });
      }),
    );
    const first = render(page);
    fireEvent.click(await reviewOffer());
    expect(sessionStorage.getItem(slot)).toBe(freshSecond.recoveryReference);
    sessionStorage.setItem(slot, 'newer-status');
    await act(async () => refuse());
    expect(sessionStorage.getItem(slot)).toBe('newer-status');
    first.unmount();
    render(page);
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
    expect(action).toHaveBeenCalledTimes(2);
  });
});

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  ['INS_01J00000000000000000000000', RENEWAL_STATUS_FIELD],
] as const)(
  'recovers a lost reply across a quote outage and withdrawn offers (policy %s)',
  async (renewalPolicyId, field) => {
    action.mockReset();
    const recoveryKey = 'test-slot-' + field;
    const slot = 'rasta:insurance:' + recoveryKey;
    const reference = 'test-status-reference';
    const scope = { ...review, recoveryKey, renewalPolicyId };
    const terms = {
      sample: 'sampleB',
      window: coverageWindow,
      offer: preview.offers.sampleB,
    } as const;
    const status = { name: 'بررسی وضعیت شبیه‌سازی' };
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        ...terms,
        confirmation: 'dispatch',
        recoveryReference: reference,
      })
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' })
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' })
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference })
      .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference })
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
    const available = (
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...scope, ...(renewalPolicyId && { preview }) }}
      />
    );
    const first = render(available);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    fireEvent.click(await screen.findByRole('button', confirm));
    expect(await screen.findByRole('button', status)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBe(reference);
    first.unmount();

    const restored = render(available);
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
    expect(action).toHaveBeenCalledTimes(2);
    restored.unmount();

    const renewal = renewalPolicyId
      ? {
          ...preview.current,
          id: renewalPolicyId,
          policyNumber: 'test-policy',
          insurerName: 'نمونه',
          status: 'ACTIVE' as const,
          daysUntilExpiry: 1,
          renewalEligible: true,
        }
      : undefined;
    const comparison = () => within(screen.getByRole('region', { name: /مقایسهٔ آزمایشی/ }));
    const reload = (
      quotes: Exclude<InsuranceQuoteRead, { kind: 'RECEIPT_ONLY' }>,
      key = recoveryKey,
    ) => (
      <AssetRecords
        now={new Date('2027-01-10T08:00:00Z')}
        inspections={{ kind: 'OK', data: [] }}
        policies={{ kind: 'OK', data: renewal ? [renewal] : [] }}
        quoteLinks={{ assetId: scope.assetId, context: 'test-context', requireSelection: true }}
        renewal={renewal}
        quotes={{ ...quotes, review: { ...scope, recoveryKey: key, tokens: {} } }}
      />
    );
    const outage = { kind: 'UNAVAILABLE', status: 503, correlationId: 'test-outage' } as const;
    const second = render(reload(outage));
    expect(comparison().getAllByRole('button')).toEqual([comparison().getByRole('button', status)]);
    for (const guidance of [/نشست شما پایان یافته است/, /فرم معتبر نیست/]) {
      fireEvent.click(comparison().getByRole('button', status));
      expect(await comparison().findByText(guidance)).toHaveTextContent(
        'نتیجهٔ شبیه‌سازی مشخص نیست',
      );
      expect(comparison().getAllByRole('button')).toEqual([
        comparison().getByRole('button', status),
      ]);
      expect(comparison().queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(reference);
      expect(sessionStorage.getItem(slot + ':receipt')).toBeNull();
    }
    fireEvent.click(comparison().getByRole('button', status));
    expect(await comparison().findByRole('button', status)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBe(reference);
    second.rerender(reload({ kind: 'MALFORMED', correlationId: 'test-malformed' }));
    expect(comparison().getByRole('button', status)).toBeVisible();
    second.rerender(reload(outage, 'test-other-tenant'));
    expect(comparison().queryByRole('button')).toBeNull();
    expect(comparison().queryByText(/شبیه‌سازی|ریال/)).toBeNull();
    second.unmount();

    const unavailable = { status: 'UNAVAILABLE' } as const;
    const withdrawn = reload({
      kind: 'OK',
      data: {
        source: 'FIXTURE',
        window: coverageWindow,
        offers: { sampleA: unavailable, sampleB: unavailable },
      },
    });
    const third = render(withdrawn);
    expect(comparison().getAllByText('پیشنهاد در دسترس نیست.')).toHaveLength(2);
    fireEvent.click(comparison().getByRole('button', status));
    expect(await comparison().findByText(/نتیجهٔ شبیه‌سازی قبلی هنوز مشخص نیست/)).toBeVisible();
    expect(comparison().queryByText(/رسید شبیه‌سازی|ریال/)).toBeNull();
    expect(comparison().queryByRole('radio')).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(reference);
    fireEvent.click(comparison().getByRole('button', status));
    expect(await comparison().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(comparison().queryByRole('table', receiptComparison)).toBeNull();
    expect(comparison().getByText(/حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال/)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(action).toHaveBeenCalledTimes(7);
    expect(action.mock.calls[1]?.[3].get(SUBMISSION_FIELD)).toBe('dispatch');
    for (const [asset, policy, , form] of action.mock.calls.slice(2)) {
      expect([asset, policy, ...form.entries()]).toEqual([
        scope.assetId,
        renewalPolicyId,
        [CSRF_FIELD, scope.csrfToken],
        [field, reference],
      ]);
    }
    third.rerender(reload(outage, 'test-other-tenant'));
    expect(comparison().queryByText(/شبیه‌سازی|ریال/)).toBeNull();
    third.unmount();
    render(withdrawn);
    const show = comparison().getByRole('button', reopen);
    expect(comparison().queryByText(/ریال/)).toBeNull();
    action.mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
    fireEvent.click(show);
    expect(await comparison().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(Array.from(action.mock.calls[7]?.[3].entries() ?? [])).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [field, reference],
    ]);
  },
);

describe('saved renewal simulation against its source policy', () => {
  const slot = 'rasta:insurance:renewal:receipt';
  const reference = 'opaque-renewal';
  const source = {
    ...preview.current,
    id: 'INS_01J00000000000000000000001',
    policyNumber: 'test-source',
    historyAnchor: 'policy-source',
    insurerName: 'نمونه',
    status: 'ACTIVE' as const,
    daysUntilExpiry: 1,
    renewalEligible: true,
    renewalRecoveryKey: 'renewal',
  };
  const sourceRefresh = { ...policyRefresh, policyId: source.id };
  const other = {
    ...source,
    id: 'INS_01J00000000000000000000002',
    policyNumber: 'other',
    historyAnchor: 'policy-other',
    renewalRecoveryKey: 'other',
  };
  const receipt = {
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: { ...offer, premiumMinor: '9223372036854775806' },
  } as const;
  const page = (
    validTo: string,
    premiumMinor: string | null,
    history: boolean,
    renewalRecoveryKey = source.renewalRecoveryKey,
    verificationRefresh?: typeof policyRefresh,
  ) => {
    const policy = {
      ...source,
      validTo,
      premiumMinor,
      renewalRecoveryKey,
      ...(verificationRefresh && {
        verificationRefresh,
        verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'UNAVAILABLE' } as const,
      }),
    };
    return (
      <AssetRecords
        now={new Date('2027-01-10T08:00:00Z')}
        inspections={{ kind: 'OK', data: [] }}
        policies={{ kind: 'OK', data: [other, policy] }}
        quoteLinks={{ assetId: review.assetId, context: 'org-a', requireSelection: true }}
        renewal={history ? undefined : policy}
        quotes={{
          kind: 'UNAVAILABLE',
          status: 503,
          correlationId: 'test-outage',
          review: {
            ...review,
            tokens: {},
            renewalPolicyId: history ? null : policy.id,
            recoveryKey: history ? 'new-sale' : policy.renewalRecoveryKey,
          },
        }}
      />
    );
  };

  const receiptLimits = { name: 'مقایسهٔ رسید تمدید با سقف‌ها' };
  const compareAgain = { name: 'مقایسهٔ تازهٔ پیشنهادهای تمدید' };

  it('can recover during a quote outage with a matching policy and no saved tab reference', async () => {
    const lookup = { name: 'پیگیری تمدید بدون رسید' };
    const recovery = jest.mocked(submitRenewalRecovery).mockResolvedValueOnce(receipt);
    const view = render(page(source.validTo, '1000', false));
    const comparison = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    expect(recovery).not.toHaveBeenCalled();
    expect(comparison.queryByRole('link', compareAgain)).toBeNull();
    await act(async () => {
      fireEvent.click(comparison.getByRole('button', lookup));
    });
    expect(await comparison.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    const link = comparison.getByRole('link', renewalRecord);
    expect(link).toHaveAttribute('href', renewalHref);
    const fresh = new URL(comparison.getByRole<HTMLAnchorElement>('link', compareAgain).href);
    expect(fresh.pathname).toBe('/assets/' + review.assetId);
    expect(fresh.hash).toBe('#insurance-quotes');
    const params = Object.fromEntries(fresh.searchParams);
    expect(params).toEqual({
      ctx: 'org-a',
      renewalPolicyId: source.id,
      recompare: expect.any(String),
    });
    expect(
      insuranceComparisonTarget({ kind: 'valid', params }, { kind: 'OK', data: [other, source] }),
    ).toEqual({
      renewal: source,
      requireSelection: true,
    });
    expect(document.getElementById('policy-source')).toHaveAttribute(
      'data-policy-number',
      source.policyNumber,
    );
    expect(comparison.getByText(/هیچ پرداختی انجام نشد/)).toHaveTextContent(
      'هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد. بیمه‌نامهٔ فعلی تمدید نشد.',
    );
    expect(recovery).toHaveBeenCalledWith(review.assetId, source.id, expect.any(FormData));
    const check = comparison.getByRole('button', policyLookup);
    expect(comparison.getAllByRole('button')).toEqual([
      comparison.getByRole('button', lookup),
      check,
    ]);
    readPolicies.mockResolvedValueOnce({
      kind: 'POLICIES',
      historyHref: '/assets/current?ctx=buyer#policies',
      policies: [],
    });
    fireEvent.click(check);
    expect(await comparison.findByRole('link', policyHistory)).toBeVisible();
    expect(readPolicies).toHaveBeenCalledTimes(1);
    expect(readPolicies).toHaveBeenCalledWith(
      review.assetId,
      source.id,
      receipt.policyLookup,
      expect.any(FormData),
    );
    view.rerender(page(source.validTo, '1000', false, 'new-scope'));
    expect(comparison.queryByText(/رسید شبیه‌سازی/)).toBeNull();
    expect(comparison.queryByRole('link', compareAgain)).toBeNull();
    expect(comparison.queryByRole('link', renewalRecord)).toBeNull();
    expect(comparison.queryByRole('link', policyHistory)).toBeNull();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(sessionStorage).toHaveLength(0);
    expect(action).not.toHaveBeenCalled();
  });

  const pendingSlot = 'rasta:insurance:renewal';
  const pending = 'opaque-pending-renewal';
  const earlier = { name: /^مشاهدهٔ رسید قبلی تمدید شمارهٔ ۱/ };
  const status = { name: 'بررسی وضعیت شبیه‌سازی' };
  const recoveryView = (
    history: boolean,
    recoveryKey = 'renewal',
    href: string | null = renewalHref,
    refresh?: typeof policyRefresh,
    renewalComparisonHref?: string,
  ) => {
    const policyReview = { ...review, renewalPolicyId: source.id, recoveryKey, preview };
    return history ? (
      <HistoryReceipt
        allowPending
        review={policyReview}
        refresh={refresh}
        recoveryKey={policyReview.recoveryKey}
        policyNumber={source.policyNumber}
        renewalHref={href ?? undefined}
        renewalComparisonHref={renewalComparisonHref}
        samples={samples}
      />
    ) : (
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={policyReview}
        refresh={refresh}
        renewalHref={href ?? undefined}
        renewalComparisonHref={renewalComparisonHref}
      />
    );
  };

  const withoutReference = { name: /پیگیری تمدید بدون رسید/ };
  const freshRenewal = freshInsuranceComparisonHref('org-a', review.assetId, source.id);

  it.each([false, true])(
    'offers a fresh comparison only for a recovered simulation in the current tab (history %s)',
    async (history) => {
      const recovery = jest
        .mocked(submitRenewalRecovery)
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      const lookup = (href: string) =>
        recoveryView(history, 'renewal', renewalHref, sourceRefresh, href);
      const view = render(lookup(freshRenewal));
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      fireEvent.click(screen.getByRole('button', withoutReference));
      expect(await screen.findByRole('link', compareAgain)).toHaveAttribute('href', freshRenewal);
      expect(screen.getByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      expect(
        recovery.mock.calls.map(([asset, policy, form]) => [asset, policy, ...form.entries()]),
      ).toEqual([[review.assetId, source.id, [CSRF_FIELD, review.csrfToken]]]);
      const next = freshInsuranceComparisonHref('org-a', review.assetId, source.id);
      view.rerender(lookup(next));
      const link = screen.getByRole('link', compareAgain);
      expect(link).toHaveAttribute('href', next);
      sessionStorage.setItem(pendingSlot, pending);
      expect(fireEvent.click(link)).toBe(false);
      expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
      sessionStorage.removeItem(pendingSlot);
      fireEvent.click(screen.getByRole('button', withoutReference));
      expect(await screen.findByText(/درخواست یکتایی برای این بیمه‌نامه تأیید نشد/)).toBeVisible();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
      expect(recovery).toHaveBeenCalledTimes(2);
      expect(action).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    },
  );

  it.each([
    ['another policy', freshInsuranceComparisonHref('org-a', review.assetId, other.id)],
    ['another organization', freshInsuranceComparisonHref('org-b', review.assetId, source.id)],
    ['another asset', freshInsuranceComparisonHref('org-a', 'AST-OTHER', source.id)],
    ['invalid comparison ID', freshRenewal.replace(/recompare=[^&]+/, 'recompare=bad')],
    ['extra receipt parameter', freshRenewal.replace('#', '&reference=unexpected#')],
    ['external target', 'https://example.invalid' + freshRenewal],
  ])('keeps reference-free renewal recovery read-only for %s', async (_reason, href) => {
    jest.mocked(submitRenewalRecovery).mockResolvedValueOnce(receipt);
    render(recoveryView(false, 'renewal', renewalHref, sourceRefresh, href));
    fireEvent.click(screen.getByRole('button', withoutReference));
    expect(await screen.findByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
    expect(screen.queryByRole('link', compareAgain)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(refreshOffers).not.toHaveBeenCalled();
  });

  it('preserves a context-bound renewal link with a base64url policy suffix', async () => {
    const href = renewalHref.replaceAll('policy-source', 'policy-aB_9-x');
    jest.mocked(submitRenewalRecovery).mockResolvedValueOnce(receipt);
    render(recoveryView(true, 'renewal', href));
    fireEvent.click(screen.getByRole('button', withoutReference));
    expect(await screen.findByRole('link', renewalRecord)).toHaveAttribute('href', href);
    expect(action).not.toHaveBeenCalled();
  });

  const invalidRenewalHrefs = [
    null,
    `https://example.invalid${renewalHref}`,
    renewalHref.replace(review.assetId, 'AST-OTHER'),
    renewalHref.replace('#policy-source', ''),
    renewalHref.replace('#policy-source', '#policy-other'),
    // Keep policyFocus and the fragment identical to isolate anchor validation.
    renewalHref.replaceAll('policy-source', 'other-policy-source'),
    renewalHref.replaceAll('policy-source', 'Policy-source'),
    renewalHref.replaceAll('policy-source', 'policy_source'),
    renewalHref.replaceAll('policy-source', 'policy-'),
    renewalHref.replaceAll('policy-source', 'policy-source.1'),
    renewalHref.replace('&ctx=org-a', ''),
    renewalHref.replace('#', '&ctx=org-b#'),
    renewalHref.replace('#', '&reference=unexpected#'),
  ];

  it.each(invalidRenewalHrefs)(
    'keeps a recovered simulation read-only without an exact source link (case %#)',
    async (href) => {
      const recovery = jest.mocked(submitRenewalRecovery).mockResolvedValueOnce(receipt);
      render(recoveryView(true, 'renewal', href));
      fireEvent.click(screen.getByRole('button', withoutReference));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      expect(screen.queryByRole('link')).toBeNull();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(sessionStorage).toHaveLength(0);
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([
    { history: false, changed: renewalHref.replace('org-a', 'org-b') },
    { history: true, changed: overlapHref },
  ])(
    'discards a reference-free lookup when its source changes (history $history)',
    async ({ history, changed }) => {
      let finish!: (value: typeof receipt) => void;
      const recovery = jest.mocked(submitRenewalRecovery).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const view = render(recoveryView(history, 'renewal', renewalHref, undefined, freshRenewal));
      fireEvent.click(screen.getByRole('button', withoutReference));
      const next = history
        ? freshRenewal
        : freshInsuranceComparisonHref('org-b', review.assetId, source.id);
      view.rerender(recoveryView(history, 'renewal', changed, undefined, next));
      await act(async () => finish(receipt));
      expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(
        screen.queryByText(formatMoney(receipt.offer.premiumMinor), { exact: false }),
      ).toBeNull();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(sessionStorage).toHaveLength(0);
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'reads older renewals after a failed status check and retries only the pending request (history %s)',
    async (history) => {
      const foreign = 'opaque-foreign';
      const saved = JSON.stringify([pending, reference, foreign, reference]);
      sessionStorage.setItem(pendingSlot, pending);
      sessionStorage.setItem(slot, saved);
      sessionStorage.setItem('rasta:insurance:other:receipt', 'other-policy');
      const original = { ...sessionStorage };
      if (history) action.mockRejectedValueOnce(new Error('lost status'));
      else action.mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'substituted' });
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ ...receipt, sample: 'sampleA', offer });

      const retry = history ? { name: /پیگیری وضعیت شبیه‌سازی تمدید/ } : status;
      const { container } = render(recoveryView(history));
      expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', retry)]);
      fireEvent.click(screen.getByRole('button', retry));
      const older = await screen.findByRole('button', earlier);
      const denied = screen.getByRole('button', { name: /^مشاهدهٔ رسید قبلی تمدید شمارهٔ ۲/ });
      expect(screen.getAllByRole('button')).toEqual([
        screen.getByRole('button', retry),
        older,
        denied,
      ]);
      expect(action).toHaveBeenCalledTimes(1);
      expect(container).not.toHaveTextContent(/ریال|opaque-|other-policy/);
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      fireEvent.click(older);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(container).toHaveTextContent('بیمه‌نامهٔ فعلی تمدید نشد.');
      expect(container).toHaveTextContent(
        /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*پوششی ایجاد نشد/,
      );
      expectReceiptRecord(source.id);
      expect(screen.getByRole('button', retry)).toBeEnabled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      expect({ ...sessionStorage }).toEqual(original);

      fireEvent.click(denied);
      expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(container).not.toHaveTextContent(/ریال|رسید شبیه‌سازی بیمه‌گر/);
      expect(container.innerHTML).not.toContain(foreign);
      expect({ ...sessionStorage }).toEqual(original);
      fireEvent.click(screen.getByRole('button', retry));
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleA }),
      ).toBeVisible();
      expect(screen.queryByRole('button', earlier)).toBeNull();
      expect(screen.queryByRole('button', retry)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage.getItem(pendingSlot)).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify([pending, reference, foreign]));
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        [pending, reference, foreign, pending].map((ref) => [
          review.assetId,
          source.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, ref],
        ]),
      );
    },
  );

  const otherReference = 'opaque-other-renewal';
  const otherReceipt = { ...receipt, sample: 'sampleA', offer } as const;
  const retryMissing = { name: /^تلاش دوباره برای بررسی رسید شمارهٔ/ };

  describe('known renewal reference in history', () => {
    const saved = JSON.stringify([reference, otherReference]);
    const missing = 'opaque-missing.renewal';
    const saveRenewal = { name: 'ذخیرهٔ شناسهٔ تمدید در این زبانه' };
    const savedMessage = 'شناسهٔ تمدید آزمایشی در این زبانه ذخیره شد.';
    const changed = { kind: 'STATUS_TERMS_CHANGED', confirmation: missing } as const;
    const enter = { name: 'پیگیری رسید تمدید با شناسه برای بیمه‌نامهٔ ' + source.policyNumber };
    const lookup = { name: 'بررسی وضعیت رسید' };
    const field = 'شناسهٔ پیگیری تمدید';
    const heading = { name: 'رسید شبیه‌سازی ' + samples.sampleB };
    const historyStatus = { name: /پیگیری وضعیت شبیه‌سازی تمدید/ };
    const disclosure = /^پیگیری رسید تمدید با شناسه/;

    beforeEach(() => {
      sessionStorage.setItem(slot, saved);
    });

    function findReceipt(value: string): void {
      fireEvent.click(screen.getByRole('button', enter));
      submitReference(value);
    }

    function submitReference(value: string): void {
      const input = screen.getByLabelText(field);
      expect(input).toHaveAttribute('type', 'password');
      expect(input).not.toHaveAttribute('name');
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole('button', lookup));
    }

    function expectStatusRequests(...references: string[]): void {
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        references.map((ref) => [
          review.assetId,
          source.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, ref],
        ]),
      );
      expect(submitRenewalRecovery).not.toHaveBeenCalled();
      expect(submitNewSaleRecovery).not.toHaveBeenCalled();
    }

    function expectOnlyStatus(...references: string[]): void {
      expectStatusRequests(...references);
      expect(sessionStorage.getItem(slot)).toBe(saved);
    }

    function withVerification(
      history: boolean,
      refresh?: typeof policyRefresh,
    ): React.ReactElement {
      return (
        <VerificationProvider>
          {recoveryView(history, 'renewal', renewalHref, refresh)}
        </VerificationProvider>
      );
    }

    async function openPendingLookup(
      history: boolean,
      element = recoveryView(history),
    ): Promise<ReturnType<typeof render>> {
      sessionStorage.setItem(pendingSlot, pending);
      action.mockRejectedValueOnce(new Error('pending status interrupted'));
      const view = render(element);
      expect(screen.queryByText(disclosure)).toBeNull();
      fireEvent.click(screen.getByRole('button', history ? historyStatus : status));
      const summary = await screen.findByText(disclosure);
      if (history) expect(summary).toHaveTextContent(enter.name);
      fireEvent.click(summary);
      expect(await screen.findByLabelText(field)).toBeVisible();
      expect(screen.queryByRole('button', earlier)).toBeNull();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      return view;
    }

    it.each([false, true])(
      'reads a missing renewal offline and keeps the original retry status-only (history %s)',
      async (history) => {
        const { container } = await openPendingLookup(
          history,
          withVerification(history, sourceRefresh),
        );
        const retry = history ? historyStatus : status;
        const original = { ...sessionStorage };
        action.mockImplementationOnce(
          jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
        );
        const csrf = jest.mocked(verifyCsrf).mockClear().mockReturnValueOnce({ ok: true });
        const check = jest
          .mocked(confirmInsuranceSimulation)
          .mockClear()
          .mockResolvedValueOnce(receipt);
        submitReference(missing);
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(screen.queryByRole('button', saveRenewal)).toBeNull();
        expectReceiptRecord(source.id);
        expect(screen.getByRole('button', checkPolicy)).toBeEnabled();
        expect(verifyPolicy).not.toHaveBeenCalled();
        expect(container).toHaveTextContent('پوششی ایجاد نشد.');
        expect(csrf).toHaveBeenCalledTimes(1);
        expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
          [review.assetId, source.id, missing, 'RENEWAL_STATUS'],
        ]);
        expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(container).toHaveTextContent(/نتیجهٔ درخواست در انتظار هنوز مشخص نیست/);
        expect(container).toHaveTextContent(
          /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
        );
        expect(container.innerHTML).not.toContain(missing);
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.getByRole('button', retry)).toBeEnabled();
        expect({ ...sessionStorage }).toEqual(original);
        expectOnlyStatus(pending, missing);

        action.mockRejectedValueOnce(new Error('still pending'));
        fireEvent.click(screen.getByRole('button', retry));
        expect(await screen.findByRole('button', earlier)).toBeVisible();
        expect(screen.queryByRole('heading', heading)).toBeNull();
        expect(screen.queryByRole('group', policyStatus)).toBeNull();
        expect(screen.queryByRole('link', renewalRecord)).toBeNull();
        expect({ ...sessionStorage }).toEqual(original);
        expectOnlyStatus(pending, missing, pending);
      },
    );

    it.each(invalidRenewalHrefs)(
      'withholds an absent or mismatched source link on both earlier receipt routes (case %#)',
      async (href) => {
        sessionStorage.setItem(pendingSlot, pending);
        const original = { ...sessionStorage };
        action
          .mockRejectedValueOnce(new Error('pending status interrupted'))
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt);
        render(recoveryView(true, 'renewal', href));
        fireEvent.click(screen.getByRole('button', historyStatus));
        fireEvent.click(await screen.findByRole('button', earlier));
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(screen.queryByRole('link')).toBeNull();

        fireEvent.click(screen.getByText(disclosure));
        await screen.findByLabelText(field);
        submitReference(missing);
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(screen.queryByRole('link')).toBeNull();
        expect(screen.getByRole('button', historyStatus)).toBeEnabled();
        expect({ ...sessionStorage }).toEqual(original);
        expectOnlyStatus(pending, reference, missing);
      },
    );

    it.each([pending, reference, 'bad reference'])(
      'blocks the pending, a saved or an invalid reference before sending (case %#)',
      async (value) => {
        const { container } = await openPendingLookup(true);
        submitReference(value);
        expect(
          await screen.findByText(/شناسهٔ (تمدید دیگری|پیگیری تمدید معتبر نیست)/),
        ).toBeVisible();
        expect(container.innerHTML).not.toContain(value);
        expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
        expectOnlyStatus(pending);
      },
    );

    it('does not offer a second lookup when pending recovery is not authorized', () => {
      sessionStorage.setItem(pendingSlot, pending);
      render(
        <HistoryReceipt
          allowPending={false}
          review={{ ...review, renewalPolicyId: source.id }}
          recoveryKey="renewal"
          samples={samples}
        />,
      );
      expect(screen.queryByText(disclosure)).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
      expectOnlyStatus();
    });

    it('opens a fresh, unselected comparison for the original policy only on explicit navigation', async () => {
      action.mockImplementation(
        jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
      );
      jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: true });
      const check = jest
        .mocked(confirmInsuranceSimulation)
        .mockClear()
        .mockResolvedValueOnce(changed);
      const { container, rerender } = render(page(source.validTo, null, true));
      findReceipt(missing);
      const link = await screen.findByRole<HTMLAnchorElement>('link', compareAgain);
      expect(screen.getByText(/شرایط پیشنهاد تغییر کرده است.*هنوز مشخص نیست/)).toBeVisible();
      expect(container.innerHTML).not.toContain(missing);
      expect(screen.getByRole('form', enter)).not.toHaveTextContent(/ریال/);
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith({}, review.assetId, source.id, missing, 'RENEWAL_STATUS');
      expectOnlyStatus(missing);

      expectFreshRenewalSelection(link, rerender);
      expectOnlyStatus(missing);
    });

    function expectFreshRenewalSelection(
      link: HTMLAnchorElement,
      rerender: (view: React.ReactElement) => void,
    ): void {
      const follow = jest.fn();
      document.addEventListener(
        'click',
        (event) => {
          if (!event.defaultPrevented) follow();
          event.preventDefault();
        },
        { once: true },
      );
      fireEvent.click(link);
      expect(follow).toHaveBeenCalledTimes(1);
      const url = new URL(link.href);
      expect(url.pathname).toBe('/assets/' + review.assetId);
      expect(url.hash).toBe('#insurance-quotes');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({
        ctx: 'org-a',
        renewalPolicyId: source.id,
        recompare: expect.any(String),
      });
      const policies = { kind: 'OK' as const, data: [other, source] };
      const target = insuranceComparisonTarget({ kind: 'valid', params }, policies);
      expect(target).toEqual({ renewal: source, requireSelection: true });
      rerender(
        <AssetRecords
          now={new Date('2027-01-10T08:00:00Z')}
          inspections={{ kind: 'OK', data: [] }}
          policies={policies}
          renewal={target?.renewal}
          quoteLinks={{ assetId: review.assetId, context: 'org-a', ...target }}
          quotes={{
            kind: 'OK',
            data: { source: 'FIXTURE', ...choiceProps.newSale },
            review: {
              ...review,
              renewalPolicyId: target?.renewal?.id ?? null,
              recoveryKey: source.renewalRecoveryKey,
              preview,
            },
          }}
        />,
      );
      const quotes = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
      expect(quotes.getByText(source.policyNumber)).toBeVisible();
      expect(quotes.queryByText(other.policyNumber)).toBeNull();
      const radios = quotes.getAllByRole('radio');
      expect(radios).toHaveLength(2);
      for (const radio of radios) expect(radio).not.toBeChecked();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(readPolicies).not.toHaveBeenCalled();
    }

    it('reopens unselected offers from a lost renewal without changing another receipt batch', async () => {
      sessionStorage.removeItem(slot);
      const otherSlot = 'rasta:insurance:other:receipt';
      sessionStorage.setItem(otherSlot, saved);
      const recovery = jest
        .mocked(submitRenewalRecovery)
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(receipt);
      const { rerender } = render(
        recoveryView(true, 'renewal', renewalHref, sourceRefresh, freshRenewal),
      );
      fireEvent.click(screen.getByRole('button', withoutReference));
      const link = await screen.findByRole<HTMLAnchorElement>('link', compareAgain);
      expectFreshRenewalSelection(link, rerender);
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem(slot)).toBeNull();

      const quotes = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
      fireEvent.click(quotes.getByRole('button', withoutReference));
      const next = await quotes.findByRole<HTMLAnchorElement>('link', compareAgain);
      expect(next).not.toHaveAttribute('href', freshRenewal);
      expect(new URL(next.href).searchParams.get('renewalPolicyId')).toBe(source.id);
      sessionStorage.setItem(slot, saved);
      expect(fireEvent.click(next)).toBe(false);
      expect(sessionStorage.getItem(slot)).toBe(saved);
      expect(sessionStorage.getItem(otherSlot)).toBe(saved);
      expect(recovery).toHaveBeenCalledTimes(2);
      expect(action).not.toHaveBeenCalled();
    });

    it('reads only the saved renewal for this reference without changing history or checking status', async () => {
      const read = jest.mocked(submitReviewedRenewalRecovery).mockResolvedValueOnce(receipt);
      const { container } = render(recoveryView(true));
      fireEvent.click(screen.getByRole('button', enter));
      fireEvent.click(screen.getByRole('checkbox', { name: /فقط رسید ذخیره‌شده/ }));
      submitReference(missing);
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(read).toHaveBeenCalledWith(
        review.assetId,
        source.id,
        missing,
        expect.any(FormData),
        'SAVED',
      );
      expect(Array.from(read.mock.calls[0]![3].entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
      ]);
      expect(container.innerHTML).not.toContain(missing);
      expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expectReceiptRecord(source.id);
      expectOnlyStatus();
    });

    it.each([
      ['UNVERIFIED', /رسید ذخیره‌شده برای این شناسه تأیید نشد/],
      ['EXPIRED', /مهلت نمایش این رسید تمدید پایان یافته است/],
      ['DENIED', /اجازهٔ پیگیری این درخواست تمدید را ندارید/],
      ['TERMS_CHANGED', /شرایط پیشنهاد تغییر کرده است/],
    ] as const)(
      'keeps %s distinct without falling back to another renewal',
      async (kind, message) => {
        jest.mocked(submitReviewedRenewalRecovery).mockResolvedValueOnce({ kind });
        render(recoveryView(true));
        fireEvent.click(screen.getByRole('button', enter));
        fireEvent.click(screen.getByRole('checkbox', { name: /فقط رسید ذخیره‌شده/ }));
        submitReference(missing);
        expect(await screen.findByText(message)).toBeVisible();
        expect(screen.queryByRole('heading', heading)).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expectOnlyStatus();
      },
    );

    it('keeps a manual status read-only when history has no permission to compare', async () => {
      const comparisonHref = freshInsuranceComparisonHref('org-a', review.assetId, other.id);
      action.mockResolvedValueOnce({ ...changed, comparisonHref });
      render(recoveryView(true));
      findReceipt(missing);
      expect(await screen.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeVisible();
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expectOnlyStatus(missing);
    });

    it('never borrows another policy’s comparison when the original has expired', async () => {
      action.mockResolvedValueOnce(changed);
      render(page('2027-01-10T07:59:59Z', null, true));
      findReceipt(missing);
      expect(await screen.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeVisible();
      const renewals = screen.getAllByRole<HTMLAnchorElement>('link', {
        name: /^بررسی پیشنهادهای تمدید آزمایشی/,
      });
      for (const link of renewals)
        expect(new URL(link.href).searchParams.get('renewalPolicyId')).toBe(other.id);
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expectOnlyStatus(missing);
    });

    it('clears the previous link on edit and withholds it for a refusal or a different response', async () => {
      const next = 'opaque-next.renewal';
      action
        .mockResolvedValueOnce(changed)
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' })
        .mockResolvedValueOnce({ ...changed, confirmation: otherReference });
      const { container } = render(page(source.validTo, null, true));
      findReceipt(missing);
      expect(await screen.findByRole('link', compareAgain)).toBeVisible();
      expect(screen.queryByRole('button', saveRenewal)).toBeNull();
      fireEvent.change(screen.getByLabelText(field), { target: { value: next } });
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      fireEvent.click(screen.getByRole('button', lookup));
      expect(await screen.findByText(/برای این ورود هیچ سازمانی انتخاب نشده است/)).toBeVisible();
      expect(screen.queryByRole('button', saveRenewal)).toBeNull();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      submitReference(missing);
      expect(await screen.findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(container.innerHTML).not.toContain('opaque-');
      expectOnlyStatus(missing, next, missing);
    });

    it.each([false, true])(
      'discards changed terms across loss and restoration of comparison access (in flight %s)',
      async (inFlight) => {
        const href = freshInsuranceComparisonHref('org-a', review.assetId, source.id);
        const allowed = recoveryView(true, 'renewal', renewalHref, undefined, href);
        const finish = delayReceipt(changed);
        const { rerender } = render(allowed);
        findReceipt(missing);
        expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
        if (!inFlight) {
          await act(async () => finish());
          expect(screen.getByRole('link', compareAgain)).toHaveAttribute('href', href);
        }
        rerender(recoveryView(true));
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
        rerender(allowed);
        if (inFlight) await act(async () => finish());
        expect(screen.getByLabelText(field)).toHaveValue('');
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
        expect(screen.queryByText(/شرایط پیشنهاد تغییر کرده است/)).toBeNull();
        expectOnlyStatus(missing);
      },
    );

    function expectPrivateReferences(container: HTMLElement): void {
      expect(container).not.toHaveTextContent(/opaque-/);
      for (const ref of [missing, reference, otherReference])
        expect(container.innerHTML).not.toContain(ref);
    }

    function expectNoTerms(container: HTMLElement): void {
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(screen.queryByRole('group', savedDifferences)).toBeNull();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
      expectPrivateReferences(container);
      expect(readPolicies).not.toHaveBeenCalled();
    }

    async function expectForeignReceiptRejected(
      container: HTMLElement,
      compare: () => Promise<void>,
    ): Promise<void> {
      action.mockImplementation(
        jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
      );
      const csrf = jest
        .mocked(verifyCsrf)
        .mockClear()
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true });
      const check = jest
        .mocked(confirmInsuranceSimulation)
        .mockClear()
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(undefined);
      submitReference(missing);
      await compare();
      expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
      expect(csrf).toHaveBeenCalledTimes(3);
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        [missing, missing, otherReference].map((ref) => [
          review.assetId,
          source.id,
          ref,
          'RENEWAL_STATUS',
        ]),
      );
      expectNoTerms(container);
    }

    describe('fresh renewal comparison from saved receipts', () => {
      const href = freshInsuranceComparisonHref('org-a', review.assetId, source.id);
      const checkBatch = { name: /^بررسی وضعیت رسیدهای باقی‌ماندهٔ تمدید/ };
      const secondStatus = { name: /^وضعیت رسید شمارهٔ ۲ برای/ };

      async function checkSavedBatch(
        element: React.ReactElement,
        confirmation = otherReference,
      ): Promise<ReturnType<typeof render>> {
        action.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...changed, confirmation });
        const view = render(element);
        fireEvent.click(screen.getByRole('button', checkBatch));
        await screen.findByRole('group', secondStatus);
        expectPrivateReferences(view.container);
        expectOnlyStatus(reference, otherReference);
        return view;
      }

      it('offers fresh terms only on the changed batch row and retains history on return', async () => {
        const history = page(source.validTo, null, true);
        const { container, rerender, unmount } = await checkSavedBatch(history);
        const first = screen.getByRole('group', { name: /^وضعیت رسید شمارهٔ ۱ برای/ });
        expect(first).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(within(first).queryByRole('link')).toBeNull();
        const second = screen.getByRole('group', secondStatus);
        expect(second).toHaveTextContent('شرایط تمدید تغییر کرده است');
        expect(second).not.toHaveTextContent(/ریال/);
        expect(container).toHaveTextContent(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/);
        const link = within(second).getByRole<HTMLAnchorElement>('link', compareAgain);
        expectFreshRenewalSelection(link, rerender);
        expectOnlyStatus(reference, otherReference);

        unmount();
        const back = render(history);
        expect(screen.getByRole('button', checkBatch)).toHaveTextContent('(۲)');
        expect(
          screen.getAllByRole('button', { name: /^نمایش رسید شبیه‌سازی تمدید شمارهٔ/ }),
        ).toHaveLength(2);
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
        expectPrivateReferences(back.container);
        expectOnlyStatus(reference, otherReference);
      });

      it.each([
        ['missing permission', undefined, undefined],
        [
          'another policy',
          freshInsuranceComparisonHref('org-a', review.assetId, other.id),
          undefined,
        ],
        ['another asset', freshInsuranceComparisonHref('org-a', 'AST-OTHER', source.id), undefined],
        [
          'another organization',
          freshInsuranceComparisonHref('org-b', review.assetId, source.id),
          undefined,
        ],
        ['another refresh policy', href, { ...sourceRefresh, policyId: other.id }],
        ['another refresh asset', href, { ...sourceRefresh, assetId: 'AST-OTHER' }],
        ['another session', href, { ...sourceRefresh, csrfToken: 'stale' }],
      ] as const)(
        'keeps changed batch terms read-only with %s',
        async (_reason, target, refresh) => {
          await checkSavedBatch(recoveryView(true, 'renewal', renewalHref, refresh, target));
          expect(screen.getByRole('group', secondStatus)).toHaveTextContent(
            'شرایط تمدید تغییر کرده است',
          );
          expect(screen.queryByRole('link', compareAgain)).toBeNull();
          expect(refreshOffers).not.toHaveBeenCalled();
        },
      );

      it('rejects a terms change confirmed for a different receipt in the batch', async () => {
        await checkSavedBatch(
          recoveryView(true, 'renewal', renewalHref, undefined, href),
          reference,
        );
        expect(screen.getByRole('group', secondStatus)).toHaveTextContent(
          'وضعیت این رسید تأیید نشد',
        );
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
      });

      it('blocks a stale batch comparison when the saved references change before navigation', async () => {
        await checkSavedBatch(recoveryView(true, 'renewal', renewalHref, sourceRefresh, href));
        const link = screen.getByRole('link', compareAgain);
        sessionStorage.setItem(slot, JSON.stringify([otherReference, reference]));
        expect(fireEvent.click(link)).toBe(false);
        expectStatusRequests(reference, otherReference);
      });

      async function compareSavedPair(
        historyHref: string | null,
        comparisonHref: string | undefined,
        sibling: Extract<
          InsuranceActions.InsuranceReviewState,
          { kind: 'SIMULATED' }
        > = otherReceipt,
      ): Promise<ReturnType<typeof render>> {
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(sibling);
        const view = render(recoveryView(true, 'renewal', historyHref, undefined, comparisonHref));
        await openRenewalPair();
        expect(await screen.findByRole('table', savedComparison)).toBeVisible();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expectPrivateReferences(view.container);
        expectOnlyStatus(otherReference, otherReference, reference);
        return view;
      }

      it('offers a separate, unselected simulation only after both status reads', async () => {
        const { container, rerender } = await compareSavedPair(renewalHref, href);
        expect(screen.getByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
        expect(container).toHaveTextContent(/برای شبیه‌سازی تمدید.*جداگانه تأیید کنید/);
        expect(container).toHaveTextContent(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/);
        const link = screen.getByRole<HTMLAnchorElement>('link', compareAgain);
        expect(link).toHaveAttribute('href', href);
        expectFreshRenewalSelection(link, rerender);
        expectOnlyStatus(otherReference, otherReference, reference);
      });

      it.each([
        ['missing permission', renewalHref, undefined],
        ['no source', null, href],
        ['mismatched source anchor', renewalHref.replace('#policy-source', '#policy-other'), href],
        [
          'another policy',
          renewalHref,
          freshInsuranceComparisonHref('org-a', review.assetId, other.id),
        ],
        [
          'another asset',
          renewalHref,
          freshInsuranceComparisonHref('org-a', 'AST-OTHER', source.id),
        ],
        [
          'another organization',
          renewalHref,
          freshInsuranceComparisonHref('org-b', review.assetId, source.id),
        ],
        ['invalid comparison ID', renewalHref, href.replace(/recompare=[^&]+/, 'recompare=bad')],
        ['duplicate policy', renewalHref, href.replace('#', '&renewalPolicyId=' + other.id + '#')],
        ['external target', renewalHref, 'https://example.invalid' + href],
      ] as const)(
        'keeps the pair read-only with %s',
        async (_reason, historyHref, comparisonHref) => {
          await compareSavedPair(historyHref, comparisonHref);
          expect(screen.queryByRole('link', compareAgain)).toBeNull();
          expect(refreshOffers).not.toHaveBeenCalled();
        },
      );

      it('withholds fresh comparison when the receipt periods differ', async () => {
        await compareSavedPair(renewalHref, href, {
          ...otherReceipt,
          window: { ...coverageWindow, validTo: '2028-01-12T00:00:00.000Z' },
        });
        expect(screen.queryByRole('group', savedDifferences)).toBeNull();
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
      });

      it('blocks a stale click if a pending request appears without a storage event', async () => {
        await compareSavedPair(renewalHref, href);
        const link = screen.getByRole('link', compareAgain);
        sessionStorage.setItem(pendingSlot, pending);
        expect(fireEvent.click(link)).toBe(false);
        expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
        expectOnlyStatus(otherReference, otherReference, reference);
      });

      it('keeps the latest comparison URL but drops the pair when the policy record changes', async () => {
        const { container, rerender } = await compareSavedPair(renewalHref, href);
        const next = freshInsuranceComparisonHref('org-a', review.assetId, source.id);
        const refreshed = recoveryView(true, 'renewal', renewalHref, undefined, next);
        rerender(refreshed);
        expect(screen.getByRole('link', compareAgain)).toHaveAttribute('href', next);
        rerender(recoveryView(true, 'renewal', overlapHref, undefined, next));
        expectNoTerms(container);
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
        rerender(refreshed);
        expect(screen.queryByRole('table', savedComparison)).toBeNull();
        expect(screen.queryByRole('link', compareAgain)).toBeNull();
        expectOnlyStatus(otherReference, otherReference, reference);
      });

      it.each([false, true])(
        'discards both statuses if comparison access changes and returns (in flight %s)',
        async (inFlight) => {
          action.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
          const finish = delayReceipt(otherReceipt);
          const allowed = recoveryView(true, 'renewal', renewalHref, undefined, href);
          const { container, rerender } = render(allowed);
          await openRenewalPair();
          await waitFor(() => expect(action).toHaveBeenCalledTimes(3));
          expect(screen.queryByRole('link', compareAgain)).toBeNull();
          if (!inFlight) {
            await act(async () => finish());
            expect(screen.getByRole('link', compareAgain)).toHaveAttribute('href', href);
          }
          rerender(recoveryView(true));
          expectNoTerms(container);
          rerender(allowed);
          if (inFlight) await act(async () => finish());
          expectNoTerms(container);
          expect(screen.queryByRole('link', compareAgain)).toBeNull();
          expectOnlyStatus(otherReference, otherReference, reference);
        },
      );
    });

    describe('comparing two manually recovered renewal receipts', () => {
      const firstLabel = 'رسید بازیابی‌شدهٔ اول';
      const secondLabel = 'رسید بازیابی‌شدهٔ دوم';
      const compareFresh = { name: 'مقایسهٔ هر دو رسید تمدید با پیشنهادهای تازه' };
      const freshRegion = { name: 'مقایسه با انتخاب قبلی' };
      const fresh = {
        kind: 'COMPARISON',
        current: preview.current,
        quote: {
          source: 'FIXTURE',
          window: { ...coverageWindow, validFrom: '2027-01-11T00:00:00.000Z' },
          offers: {
            sampleA: { ...offer, premiumMinor: '480000', deductibleMinor: '35001' },
            sampleB: { ...offer, premiumMinor: '9223372036854775807' },
          },
        },
        tokens: { sampleA: 'fresh-private-a', sampleB: 'fresh-private-b' },
      } as const;

      beforeEach(() => {
        sessionStorage.removeItem(slot);
      });

      async function compareManual(value = otherReference): Promise<void> {
        const input = await screen.findByLabelText('شناسهٔ پیگیری رسید دوم تمدید');
        expect(input).toHaveAttribute('type', 'password');
        expect(input).not.toHaveAttribute('name');
        fireEvent.change(input, { target: { value } });
        fireEvent.click(screen.getByRole('button', { name: 'مقایسه با رسید دوم' }));
      }

      async function openEmptyHistory(): Promise<ReturnType<typeof render>> {
        const view = render(recoveryView(true));
        fireEvent.click(screen.getByText(enter.name));
        expect(await screen.findByLabelText(field)).toBeVisible();
        expect(screen.queryByRole('button', withoutReference)).toBeNull();
        return view;
      }

      async function recoverPair(
        element = page(source.validTo, source.premiumMinor, true),
        second: Extract<
          InsuranceActions.InsuranceReviewState,
          { kind: 'SIMULATED' }
        > = otherReceipt,
      ): Promise<ReturnType<typeof render>> {
        const view = render(element);
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(second);
        findReceipt(missing);
        await compareManual();
        await screen.findByRole('button', compareFresh);
        expect(refreshOffers).not.toHaveBeenCalled();
        return view;
      }

      it('compares each recovered simulation to its own fresh sample with one read-only request', async () => {
        const { container } = await recoverPair();
        refreshOffers.mockResolvedValueOnce(fresh);
        fireEvent.click(screen.getByRole('button', compareFresh));
        const region = within(await screen.findByRole('region', freshRegion));
        const first = within(region.getByRole('group', { name: 'انتخاب ' + firstLabel }));
        const second = within(region.getByRole('group', { name: 'انتخاب ' + secondLabel }));
        expect(first.getByRole('table')).toHaveAccessibleName(
          expect.stringContaining(samples.sampleB),
        );
        expect(first.getByRole('table')).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(first.getByRole('table')).toHaveTextContent(
          formatMoney(fresh.quote.offers.sampleB.premiumMinor),
        );
        expect(first.getByRole('table')).toHaveTextContent('۱ ریال افزایش');
        expect(first.getByRole('table')).toHaveTextContent('بدون تغییر');
        expect(second.getByRole('table')).toHaveAccessibleName(
          expect.stringContaining(samples.sampleA),
        );
        expect(second.getByRole('table')).toHaveTextContent('۲۰٬۰۰۰ ریال کاهش');
        expect(second.getByRole('table')).toHaveTextContent('۱ ریال افزایش');
        expect(region.queryByRole('button')).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(screen.getByRole('link', compareAgain)).toBeVisible();
        expect(
          refreshOffers.mock.calls.map(([asset, policy, key, form]) => [
            asset,
            policy,
            key,
            ...form.entries(),
          ]),
        ).toEqual([
          [review.assetId, source.id, source.renewalRecoveryKey, [CSRF_FIELD, review.csrfToken]],
        ]);
        expectStatusRequests(missing, missing, otherReference);
        expectPrivateReferences(container);
        expect(container.innerHTML).not.toContain('fresh-private');
        expect(sessionStorage).toHaveLength(0);
      });

      it.each(['same', 'different'])(
        'preserves saved tab numbers and allows a fresh comparison only for matching windows (%s)',
        async (windows) => {
          sessionStorage.setItem(slot, saved);
          action
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce(
              windows === 'same' ? otherReceipt : { ...otherReceipt, window: shiftedWindow },
            );
          const { container } = render(page(source.validTo, source.premiumMinor, true));
          await openRenewalPair();
          expect(await screen.findByRole('table', savedComparison)).toBeVisible();
          expect(refreshOffers).not.toHaveBeenCalled();
          if (windows === 'same') {
            refreshOffers.mockResolvedValueOnce(fresh);
            fireEvent.click(screen.getByRole('button', compareFresh));
            const region = within(await screen.findByRole('region', freshRegion));
            expect(region.getByRole('group', { name: 'انتخاب رسید شمارهٔ ۲' })).toHaveTextContent(
              '۱ ریال افزایش',
            );
            expect(region.getByRole('group', { name: 'انتخاب رسید شمارهٔ ۱' })).toHaveTextContent(
              '۲۰٬۰۰۰ ریال کاهش',
            );
          } else {
            expect(screen.queryByRole('button', compareFresh)).toBeNull();
          }
          expectStatusRequests(otherReference, otherReference, reference);
          expect(sessionStorage.getItem(slot)).toBe(saved);
          expectPrivateReferences(container);
        },
      );

      it('clears fresh amounts on transport failure for a recovered and a saved receipt', async () => {
        sessionStorage.setItem(slot, saved);
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(otherReceipt);
        const { container } = render(page(source.validTo, source.premiumMinor, true));
        findReceipt(missing);
        fireEvent.click(await screen.findByRole('button', { name: /^مقایسه با رسید شمارهٔ ۲/ }));
        const button = await screen.findByRole('button', compareFresh);
        expect(refreshOffers).not.toHaveBeenCalled();
        refreshOffers.mockResolvedValueOnce(fresh).mockRejectedValueOnce(new Error(missing));
        fireEvent.click(button);
        const region = within(await screen.findByRole('region', freshRegion));
        expect(region.getByRole('group', { name: 'انتخاب رسید بازیابی‌شده' })).toHaveTextContent(
          '۱ ریال افزایش',
        );
        expect(region.getByRole('group', { name: 'انتخاب رسید شمارهٔ ۲' })).toHaveTextContent(
          '۲۰٬۰۰۰ ریال کاهش',
        );
        fireEvent.click(button);
        expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
        expect(screen.queryByRole('region', freshRegion)).toBeNull();
        expect(screen.getByRole('button', compareFresh)).toBeEnabled();
        expectStatusRequests(missing, missing, otherReference);
        expect(sessionStorage.getItem(slot)).toBe(saved);
        expectPrivateReferences(container);
      });

      it('keeps distinct historical amounts for the same sample and clears both on refusal', async () => {
        const { container } = await recoverPair(undefined, {
          ...receipt,
          offer: fresh.quote.offers.sampleB,
        });
        refreshOffers
          .mockResolvedValueOnce(fresh)
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        fireEvent.click(screen.getByRole('button', compareFresh));
        const region = within(await screen.findByRole('region', freshRegion));
        const first = region.getByRole('group', { name: 'انتخاب ' + firstLabel });
        const second = region.getByRole('group', { name: 'انتخاب ' + secondLabel });
        expect(first).toHaveTextContent('۱ ریال افزایش');
        expect(second).toHaveTextContent('بدون تغییر');
        expect(second).not.toHaveTextContent('۱ ریال افزایش');
        fireEvent.click(screen.getByRole('button', compareFresh));
        expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
        expect(screen.queryByRole('button', compareFresh)).toBeNull();
        expect(screen.queryByRole('region', freshRegion)).toBeNull();
        expectStatusRequests(missing, missing, otherReference);
        expectPrivateReferences(container);
      });

      it.each([
        ['missing source', { kind: 'COMPARISON', quote: fresh.quote, tokens: fresh.tokens }],
        [
          'changed policy',
          { ...fresh, current: { ...preview.current, insuredValueMinor: '1000000' } },
        ],
        ['shifted window', { ...fresh, quote: { ...fresh.quote, window: shiftedWindow } }],
        ['overlap', { ...fresh, quote: { ...fresh.quote, coverageOverlap: true } }],
        ['second token missing', { ...fresh, tokens: { sampleB: fresh.tokens.sampleB } }],
      ] as const)(
        'rejects the entire fresh result on %s and permits an explicit retry',
        async (_, result) => {
          const { container } = await recoverPair();
          refreshOffers.mockResolvedValueOnce(result).mockResolvedValueOnce(fresh);
          fireEvent.click(screen.getByRole('button', compareFresh));
          expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
          expect(screen.queryByRole('region', freshRegion)).toBeNull();
          expect(container).not.toHaveTextContent(
            formatMoney(fresh.quote.offers.sampleA.premiumMinor),
          );
          expect(container).not.toHaveTextContent(
            formatMoney(fresh.quote.offers.sampleB.premiumMinor),
          );
          expect(screen.getByRole('table', savedComparison)).toBeVisible();
          fireEvent.click(screen.getByRole('button', compareFresh));
          expect(await screen.findByRole('region', freshRegion)).toBeVisible();
          expect(refreshOffers).toHaveBeenCalledTimes(2);
          expectStatusRequests(missing, missing, otherReference);
          expectPrivateReferences(container);
          expect(sessionStorage).toHaveLength(0);
        },
      );

      it.each(['policy', 'holder', 'terms', 'history', 'pending', 'dismissal'])(
        'drops a late fresh comparison after a change to %s',
        async (change) => {
          const history = (
            policy = source,
            key = policy.renewalRecoveryKey,
            current = preview.current,
          ): React.ReactElement => (
            <HistoryReceipt
              allowPending={false}
              review={{ ...review, renewalPolicyId: policy.id }}
              source={current}
              recoveryKey={key}
              policyNumber={policy.policyNumber}
              renewalHref={renewalHref}
              renewalComparisonHref={freshRenewal}
              samples={samples}
            />
          );
          const { container, rerender } = await recoverPair(history());
          let finish!: (value: InsuranceActions.ComparisonState) => void;
          refreshOffers.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finish = resolve;
              }),
          );
          fireEvent.click(screen.getByRole('button', compareFresh));
          expect(screen.getByRole('button', compareFresh)).toBeDisabled();
          if (change === 'policy') rerender(history(other, source.renewalRecoveryKey));
          if (change === 'holder') rerender(history(source, 'another-holder'));
          if (change === 'terms')
            rerender(
              history(source, source.renewalRecoveryKey, {
                ...preview.current,
                premiumMinor: '430000',
              }),
            );
          if (change === 'history') sessionStorage.setItem(slot, saved);
          if (change === 'pending') sessionStorage.setItem(pendingSlot, pending);
          if (change === 'dismissal')
            fireEvent.click(screen.getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
          await act(async () => finish(fresh));
          expect(screen.queryByRole('region', freshRegion)).toBeNull();
          expect(screen.queryByRole('button', compareFresh)).toBeNull();
          expect(container).not.toHaveTextContent(
            formatMoney(fresh.quote.offers.sampleB.premiumMinor),
          );
          expect(refreshOffers).toHaveBeenCalledTimes(1);
          expectStatusRequests(missing, missing, otherReference);
          expectPrivateReferences(container);
        },
      );

      it('rechecks both references for the selected asset and policy with no saved history', async () => {
        const { container } = render(page(source.validTo, null, true));
        action
          .mockResolvedValueOnce(otherReceipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce({
            ...otherReceipt,
            window: { ...coverageWindow, validFrom: '2027-01-11T00:00:00.000Z' },
            offer: { ...offer, premiumMinor: '9223372036854775807' },
          });
        findReceipt(missing);
        await compareManual();
        const table = within(await screen.findByRole('table', savedComparison));
        expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
          'مورد',
          firstLabel,
          secondLabel,
        ]);
        expect(screen.getByRole('group', savedDifferences)).toHaveTextContent(
          'حق بیمهٔ رسید بازیابی‌شدهٔ دوم، ۱ ریال بیشتر از رسید بازیابی‌شدهٔ اول است.',
        );
        expect(container).toHaveTextContent(
          /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
        );
        expect(screen.getByRole('link', compareAgain)).toBeVisible();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expectPrivateReferences(container);
        fireEvent.click(screen.getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
        expect(await screen.findByRole('button', enter)).toBeVisible();
        expect(screen.queryByRole('table', savedComparison)).toBeNull();
        expectStatusRequests(missing, missing, otherReference);
        expect(sessionStorage).toHaveLength(0);
      });

      it.each([
        ['changed first receipt', shiftedWindow, true],
        ['different start', { ...coverageWindow, validFrom: shiftedWindow.validFrom }, false],
        ['different end', { ...coverageWindow, validTo: shiftedWindow.validTo }, false],
        ['different coverage', { ...coverageWindow, coverage: otherCoverage }, false],
      ] as const)('withholds both sets of terms for %s', async (_reason, window, first) => {
        const { container } = await openEmptyHistory();
        action.mockResolvedValueOnce(receipt);
        if (!first) action.mockResolvedValueOnce(receipt);
        action.mockResolvedValueOnce({ ...otherReceipt, window });
        submitReference(missing);
        await compareManual();
        expect(
          await screen.findByText(/نوع و دورهٔ پوشش باید با رسید بازیابی‌شده یکسان باشد/),
        ).toBeVisible();
        expectNoTerms(container);
        expect(screen.queryByRole('button', compareFresh)).toBeNull();
        expect(refreshOffers).not.toHaveBeenCalled();
        expectStatusRequests(missing, missing, ...(first ? [] : [otherReference]));
        expect(sessionStorage).toHaveLength(0);
      });

      it('withholds both receipts when the second fails the asset or source policy check', async () => {
        const { container } = await openEmptyHistory();
        await expectForeignReceiptRejected(container, compareManual);
        expectStatusRequests(missing, missing, otherReference);
        expect(sessionStorage).toHaveLength(0);
      });

      it('rejects invalid, duplicate and pending references locally', async () => {
        const { container } = await openPendingLookup(true);
        action.mockResolvedValueOnce(receipt);
        submitReference(missing);
        await compareManual('invalid value');
        expect(screen.getByText('شناسهٔ پیگیری رسید دوم معتبر نیست.')).toBeVisible();
        await compareManual(missing);
        expect(screen.getByText(/باید با رسید اول متفاوت باشد/)).toBeVisible();
        await compareManual(pending);
        expect(screen.getByText(/مربوط به درخواست در انتظار نیست/)).toBeVisible();
        expectPrivateReferences(container);
        expectStatusRequests(pending, missing);
        expect({ ...sessionStorage }).toEqual({ [pendingSlot]: pending });
      });

      it.each([true, false])(
        'retries only the missing read and keeps the pending renewal intact (first unavailable %s)',
        async (first) => {
          const { container } = await openPendingLookup(true);
          action.mockResolvedValueOnce(receipt);
          if (first) {
            action
              .mockRejectedValueOnce(new Error('interrupted'))
              .mockResolvedValueOnce(otherReceipt);
          } else {
            action
              .mockResolvedValueOnce(receipt)
              .mockResolvedValueOnce({ kind: 'RETRY', confirmation: otherReference });
          }
          submitReference(missing);
          await compareManual();
          const retry = await screen.findByRole('button', {
            name: new RegExp('^تلاش دوباره برای بررسی ' + (first ? firstLabel : secondLabel)),
          });
          expect(screen.queryByRole('table', savedComparison)).toBeNull();
          expect(screen.queryByRole('group', savedDifferences)).toBeNull();
          expect(container).not.toHaveTextContent(first ? samples.sampleB : samples.sampleA);
          expectPrivateReferences(container);
          expectStatusRequests(pending, missing, missing, otherReference);
          expect({ ...sessionStorage }).toEqual({ [pendingSlot]: pending });
          action.mockResolvedValueOnce(first ? receipt : otherReceipt);
          fireEvent.click(retry);
          expect(await screen.findByRole('table', savedComparison)).toBeVisible();
          expect(container).toHaveTextContent('نتیجهٔ درخواست در انتظار هنوز مشخص نیست.');
          expect(screen.queryByRole('link', compareAgain)).toBeNull();
          expect(screen.getByRole('button', historyStatus)).toBeEnabled();
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expectPrivateReferences(container);
          expectStatusRequests(
            pending,
            missing,
            missing,
            otherReference,
            first ? missing : otherReference,
          );
          expect({ ...sessionStorage }).toEqual({ [pendingSlot]: pending });
        },
      );

      it.each([true, false])(
        'checks the missing receipt on retry with no stored state (same period %s)',
        async (samePeriod) => {
          const { container } = await openEmptyHistory();
          action
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce(receipt)
            .mockRejectedValueOnce(new Error('interrupted'))
            .mockResolvedValueOnce(
              samePeriod ? otherReceipt : { ...otherReceipt, window: shiftedWindow },
            );
          submitReference(missing);
          await compareManual();
          const retry = await screen.findByRole('button', {
            name: new RegExp('^تلاش دوباره برای بررسی ' + secondLabel),
          });
          expect(screen.queryByRole('table', savedComparison)).toBeNull();
          expectStatusRequests(missing, missing, otherReference);
          fireEvent.click(retry);
          if (samePeriod) {
            expect(await screen.findByRole('table', savedComparison)).toBeVisible();
            fireEvent.click(screen.getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
            expect(await screen.findByRole('button', withoutReference)).toBeVisible();
          } else {
            expect(
              await screen.findByText(/نوع و دورهٔ پوشش باید با رسید بازیابی‌شده یکسان باشد/),
            ).toBeVisible();
          }
          expectNoTerms(container);
          expectStatusRequests(missing, missing, otherReference, otherReference);
          expect(sessionStorage).toHaveLength(0);
        },
      );

      it('discards a late second read if a new pending renewal appears', async () => {
        const { container } = await openEmptyHistory();
        action.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
        const finish = delayReceipt(otherReceipt);
        submitReference(missing);
        await compareManual();
        await waitFor(() => expect(action).toHaveBeenCalledTimes(3));
        sessionStorage.setItem(pendingSlot, pending);
        await act(async () => finish());
        expectNoTerms(container);
        expectStatusRequests(missing, missing, otherReference);
        expect({ ...sessionStorage }).toEqual({ [pendingSlot]: pending });
      });

      describe('with unrelated saved renewals', () => {
        const history = JSON.stringify([reference, 'opaque-saved-sibling']);
        const manual = { name: 'ورود شناسهٔ رسید دوم تمدید' };

        beforeEach(() => {
          sessionStorage.setItem(slot, history);
        });

        async function openSecond(): Promise<void> {
          const button = await screen.findByRole('button', manual);
          expect(button).toHaveAttribute('aria-expanded', 'false');
          fireEvent.click(button);
          expect(button).toHaveAttribute('aria-expanded', 'true');
        }

        it('compares only the two entered references for this policy and leaves history intact', async () => {
          const { container } = render(recoveryView(true));
          action
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce({
              ...otherReceipt,
              offer: { ...offer, premiumMinor: '9223372036854775807' },
            });
          findReceipt(missing);
          await openSecond();
          expect(screen.getByRole('button', { name: /^مقایسه با رسید شمارهٔ ۲/ })).toBeEnabled();
          await compareManual();
          const table = within(await screen.findByRole('table', savedComparison));
          expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
            'مورد',
            firstLabel,
            secondLabel,
          ]);
          expect(screen.getByRole('group', savedDifferences)).toHaveTextContent(
            'حق بیمهٔ رسید بازیابی‌شدهٔ دوم، ۱ ریال بیشتر از رسید بازیابی‌شدهٔ اول است.',
          );
          expect(container).toHaveTextContent(
            /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
          );
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expectPrivateReferences(container);
          fireEvent.click(screen.getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
          expect(await screen.findByRole('button', enter)).toBeVisible();
          expectNoTerms(container);
          expectStatusRequests(missing, missing, otherReference);
          expect({ ...sessionStorage }).toEqual({ [slot]: history });
        });

        it('rejects duplicate, saved and pending references locally and clears the closed field', async () => {
          const { container } = await openPendingLookup(true);
          action.mockResolvedValueOnce(receipt);
          submitReference(missing);
          await openSecond();
          await compareManual(missing);
          expect(screen.getByText(/باید با رسید اول متفاوت باشد/)).toBeVisible();
          await compareManual(reference);
          expect(screen.getByText(/آن را از فهرست رسیدها انتخاب کنید/)).toBeVisible();
          await compareManual(pending);
          expect(screen.getByText(/مربوط به درخواست در انتظار نیست/)).toBeVisible();
          fireEvent.click(screen.getByRole('button', { name: 'بستن فرم رسید دوم تمدید' }));
          expect(screen.queryByLabelText('شناسهٔ پیگیری رسید دوم تمدید')).toBeNull();
          await openSecond();
          expect(screen.getByLabelText('شناسهٔ پیگیری رسید دوم تمدید')).toHaveValue('');
          expect(screen.queryByText(/مربوط به درخواست در انتظار نیست/)).toBeNull();
          expect(screen.queryByRole('table', savedComparison)).toBeNull();
          expectPrivateReferences(container);
          expectStatusRequests(pending, missing);
          expect({ ...sessionStorage }).toEqual({ [slot]: history, [pendingSlot]: pending });
        });

        it.each([true, false])(
          'recovers from two failed reads and retries just the remaining side (first %s)',
          async (first) => {
            const { container } = await openPendingLookup(false);
            action
              .mockResolvedValueOnce(receipt)
              .mockRejectedValueOnce(new Error('first interrupted'))
              .mockRejectedValueOnce(new Error('second interrupted'));
            submitReference(missing);
            await openSecond();
            await compareManual();
            const retryBoth = await screen.findByRole('button', {
              name: /^تلاش دوباره برای مقایسهٔ رسید بازیابی‌شدهٔ اول با رسید بازیابی‌شدهٔ دوم/,
            });
            expectNoTerms(container);
            const pair = [missing, otherReference];
            expectStatusRequests(pending, missing, ...pair);
            action
              .mockResolvedValueOnce(first ? { kind: 'RETRY', confirmation: missing } : receipt)
              .mockResolvedValueOnce(
                first ? otherReceipt : { kind: 'RETRY', confirmation: otherReference },
              );
            fireEvent.click(retryBoth);
            const retry = await screen.findByRole('button', {
              name: new RegExp('^تلاش دوباره برای بررسی ' + (first ? firstLabel : secondLabel)),
            });
            expect(screen.queryByRole('table', savedComparison)).toBeNull();
            expect(screen.queryByRole('group', savedDifferences)).toBeNull();
            expect(container).not.toHaveTextContent(first ? samples.sampleB : samples.sampleA);
            expectPrivateReferences(container);
            expectStatusRequests(pending, missing, ...pair, ...pair);
            expect({ ...sessionStorage }).toEqual({ [slot]: history, [pendingSlot]: pending });
            action.mockResolvedValueOnce(first ? receipt : otherReceipt);
            fireEvent.click(retry);
            expect(await screen.findByRole('table', savedComparison)).toBeVisible();
            expect(screen.getByRole('button', status)).toBeEnabled();
            expect(container).toHaveTextContent('نتیجهٔ درخواست در انتظار هنوز مشخص نیست.');
            expect(screen.queryByRole('link', compareAgain)).toBeNull();
            expectPrivateReferences(container);
            expectStatusRequests(
              pending,
              missing,
              ...pair,
              ...pair,
              first ? missing : otherReference,
            );
            expect({ ...sessionStorage }).toEqual({ [slot]: history, [pendingSlot]: pending });
          },
        );

        it('withholds both receipts if the second fails the asset or policy check', async () => {
          const { container } = render(recoveryView(true));
          fireEvent.click(screen.getByRole('button', enter));
          await expectForeignReceiptRejected(container, async () => {
            await openSecond();
            await compareManual();
          });
          expectStatusRequests(missing, missing, otherReference);
          expect({ ...sessionStorage }).toEqual({ [slot]: history });
        });

        it('stops before the second lookup if the holder changes during the first read', async () => {
          const { container, rerender } = render(recoveryView(true));
          action.mockResolvedValueOnce(receipt);
          const finish = delayReceipt();
          findReceipt(missing);
          await openSecond();
          await compareManual();
          await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
          rerender(recoveryView(true, 'another-holder'));
          await act(async () => finish());
          expectNoTerms(container);
          expectStatusRequests(missing, missing);
          expect({ ...sessionStorage }).toEqual({ [slot]: history });
        });

        it.each(['holder', 'history', 'pending'])(
          'discards both terms when the %s changes during the second read',
          async (change) => {
            const { container, rerender } = render(recoveryView(true));
            action.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
            const finish = delayReceipt(otherReceipt);
            findReceipt(missing);
            await openSecond();
            await compareManual();
            await waitFor(() => expect(action).toHaveBeenCalledTimes(3));
            expectNoTerms(container);
            if (change === 'holder') {
              rerender(recoveryView(true, 'another-holder'));
              rerender(recoveryView(true));
            } else if (change === 'history') sessionStorage.setItem(slot, saved);
            else sessionStorage.setItem(pendingSlot, pending);
            await act(async () => finish());
            expectNoTerms(container);
            expectStatusRequests(missing, missing, otherReference);
            expect({ ...sessionStorage }).toEqual({
              [slot]: change === 'history' ? saved : history,
              ...(change === 'pending' && { [pendingSlot]: pending }),
            });
          },
        );
      });
    });

    describe('comparing a recovered renewal with a saved renewal', () => {
      async function compareSaved(): Promise<void> {
        const button = await screen.findByRole('button', { name: /^مقایسه با رسید شمارهٔ ۲/ });
        expect(screen.queryByRole('form', { name: 'مقایسهٔ دو رسید بازیابی‌شده' })).toBeNull();
        fireEvent.click(button);
      }

      it.each([false, true])(
        'rechecks both receipts without resolving the pending request (history %s)',
        async (history) => {
          const { container } = await openPendingLookup(history);
          const original = { ...sessionStorage };
          action
            .mockResolvedValueOnce(otherReceipt)
            .mockResolvedValueOnce(receipt)
            .mockResolvedValueOnce({
              ...otherReceipt,
              window: { ...coverageWindow, validFrom: '2027-01-11T00:00:00.000Z' },
              offer: { ...offer, premiumMinor: '9223372036854775807' },
            });
          submitReference(missing);
          await compareSaved();
          const table = within(await screen.findByRole('table', savedComparison));
          expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
            'مورد',
            'رسید بازیابی‌شده',
            'رسید شمارهٔ ۲',
          ]);
          expect(
            within(screen.getByRole('group', savedDifferences)).getByText(
              'حق بیمهٔ رسید شمارهٔ ۲، ۱ ریال بیشتر از رسید بازیابی‌شده است.',
            ),
          ).toBeVisible();
          expect(container).toHaveTextContent(
            /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
          );
          expect(container).toHaveTextContent('نتیجهٔ درخواست در انتظار هنوز مشخص نیست.');
          expectPrivateReferences(container);
          expect(screen.queryByText(issued)).toBeNull();
          expect(screen.queryByRole('button', confirm)).toBeNull();
          const retry = history ? historyStatus : status;
          expect(screen.getByRole('button', retry)).toBeEnabled();
          expect(readPolicies).not.toHaveBeenCalled();
          expect({ ...sessionStorage }).toEqual(original);
          fireEvent.click(screen.getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
          expectNoTerms(container);
          expect({ ...sessionStorage }).toEqual(original);
          expectOnlyStatus(pending, missing, missing, otherReference);
          action.mockRejectedValueOnce(new Error('still pending'));
          fireEvent.click(screen.getByRole('button', retry));
          expect(await screen.findByRole('button', earlier)).toBeVisible();
          expect({ ...sessionStorage }).toEqual(original);
          expectOnlyStatus(pending, missing, missing, otherReference, pending);
        },
      );

      it('excludes the recovered reference itself without renumbering the saved list', async () => {
        const { container } = render(recoveryView(true));
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(otherReceipt);
        findReceipt(reference);
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(screen.queryByRole('button', saveRenewal)).toBeNull();
        expect(screen.queryByRole('button', { name: /^مقایسه با رسید شمارهٔ ۱/ })).toBeNull();
        await compareSaved();
        expect(await screen.findByRole('table', savedComparison)).toBeVisible();
        expectPrivateReferences(container);
        expect(sessionStorage.getItem(pendingSlot)).toBeNull();
        expectOnlyStatus(reference, reference, otherReference);
      });

      it('withholds a saved receipt belonging to another source policy', async () => {
        sessionStorage.setItem('rasta:insurance:other:receipt', otherReference);
        const original = { ...sessionStorage };
        const { container } = render(recoveryView(true));
        fireEvent.click(screen.getByRole('button', enter));
        await expectForeignReceiptRejected(container, compareSaved);
        expect({ ...sessionStorage }).toEqual(original);
        expectOnlyStatus(missing, missing, otherReference);
      });

      it('stops before reading the saved receipt if the recovered status becomes unavailable', async () => {
        const { container } = await openPendingLookup(true);
        action.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
        submitReference(missing);
        await compareSaved();
        expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
        expectNoTerms(container);
        expect(screen.getByRole('button', historyStatus)).toBeEnabled();
        expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
        expectOnlyStatus(pending, missing, missing);
      });

      it.each([
        { ...coverageWindow, validFrom: shiftedWindow.validFrom },
        { ...coverageWindow, validTo: shiftedWindow.validTo },
        { ...coverageWindow, coverage: otherCoverage },
      ])('withholds a different renewal window (case %#)', async (window) => {
        const { container } = render(recoveryView(true));
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce({ ...otherReceipt, window });
        findReceipt(missing);
        await compareSaved();
        expect(
          await screen.findByText(/نوع و دورهٔ پوشش باید با رسید بازیابی‌شده یکسان باشد/),
        ).toBeVisible();
        expectNoTerms(container);
        expectOnlyStatus(missing, missing, otherReference);
      });

      it.each([
        { csrfToken: 'changed-session' },
        { assetId: 'AST-OTHER' },
        { renewalPolicyId: other.id },
      ])(
        'drops a late comparison when the session, asset or source changes (case %#)',
        async (change) => {
          const { container, rerender } = await openPendingLookup(true);
          action.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);
          const finish = delayReceipt(otherReceipt);
          submitReference(missing);
          await compareSaved();
          await waitFor(() => expect(action).toHaveBeenCalledTimes(4));
          rerender(
            <HistoryReceipt
              allowPending
              review={{ ...review, renewalPolicyId: source.id, ...change }}
              recoveryKey="renewal"
              policyNumber={source.policyNumber}
              renewalHref={renewalHref}
              samples={samples}
            />,
          );
          await act(async () => finish());
          expectNoTerms(container);
          expect(screen.getByRole('button', historyStatus)).toBeEnabled();
          expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
          expectOnlyStatus(pending, missing, missing, otherReference);
        },
      );
    });

    it('recovers the absent receipt read-only and returns to the saved list', async () => {
      action.mockResolvedValueOnce(receipt);
      const { container } = render(page(source.validTo, null, true));
      findReceipt(missing);
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.getByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
      expect(screen.queryByRole('group', policyStatus)).toBeNull();
      expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(container).toHaveTextContent(
        /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
      );
      expect(container.innerHTML).not.toContain(missing);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByLabelText(field)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'بازگشت به رسیدهای ذخیره‌شده' }));
      expect(screen.getAllByRole('button', { name: /^نمایش رسید شبیه‌سازی تمدید/ })).toHaveLength(
        2,
      );
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expectOnlyStatus(missing);
      expect(sessionStorage).toHaveLength(1);
    });

    it('saves only the verified reference on demand and reads its status again after reopening', async () => {
      action.mockResolvedValueOnce(receipt);
      const view = render(page(source.validTo, null, true));
      findReceipt(missing);
      const save = await screen.findByRole('button', saveRenewal);
      expect(save).toHaveAttribute('type', 'button');
      expectOnlyStatus(missing);
      fireEvent.click(save);
      expect(await screen.findByText(savedMessage)).toBeVisible();
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(screen.queryByRole('button', saveRenewal)).toBeNull();
      expect(view.container.innerHTML).not.toContain(missing);
      const updated = { [slot]: JSON.stringify([missing, reference, otherReference]) };
      expect({ ...sessionStorage }).toEqual(updated);
      expectStatusRequests(missing);
      view.unmount();

      const finish = delayReceipt();
      const { container } = render(page(source.validTo, null, true));
      expect(screen.queryByText(savedMessage)).toBeNull();
      expectStatusRequests(missing);
      fireEvent.click(screen.getByRole('button', { name: /^نمایش رسید شبیه‌سازی تمدید شمارهٔ ۱/ }));
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect(container).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expectStatusRequests(missing, missing);
      await act(async () => finish());
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(container).toHaveTextContent(
        /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
      );
      expect(container.innerHTML).not.toContain(missing);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect({ ...sessionStorage }).toEqual(updated);
      expectStatusRequests(missing, missing);
    });

    it.each([null, reference])('preserves an empty or legacy history (case %#)', async (old) => {
      if (old) sessionStorage.setItem(slot, old);
      else sessionStorage.removeItem(slot);
      action.mockResolvedValueOnce(receipt);
      render(recoveryView(true));
      if (old) findReceipt(missing);
      else {
        fireEvent.click(screen.getByText(enter.name));
        await screen.findByLabelText(field);
        submitReference(missing);
      }
      fireEvent.click(await screen.findByRole('button', saveRenewal));
      expect(await screen.findByText(savedMessage)).toBeVisible();
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(old ? [missing, old] : [missing]));
      expectStatusRequests(missing);
    });

    it.each([
      { recoveryKey: 'another-tenant' },
      { assetId: 'AST-OTHER' },
      { renewalPolicyId: other.id },
      { csrfToken: 'another-session' },
    ])('drops the verified receipt on a scope change (case %#)', async (change) => {
      const scope = {
        ...review,
        recoveryKey: source.renewalRecoveryKey,
        renewalPolicyId: source.id,
      };
      function history(current: typeof scope): React.ReactElement {
        return (
          <HistoryReceipt
            allowPending
            review={current}
            recoveryKey={current.recoveryKey}
            policyNumber={source.policyNumber}
            samples={samples}
          />
        );
      }
      sessionStorage.setItem('rasta:insurance:another-tenant:receipt', saved);
      const original = { ...sessionStorage };
      action.mockResolvedValueOnce(receipt);
      const { rerender } = render(history(scope));
      findReceipt(missing);
      expect(await screen.findByRole('button', saveRenewal)).toBeEnabled();
      rerender(history({ ...scope, ...change }));
      expect(screen.queryByRole('button', saveRenewal)).toBeNull();
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect({ ...sessionStorage }).toEqual(original);
      expectOnlyStatus(missing);
    });

    it('keeps all ten existing references when the history is full', async () => {
      const full = JSON.stringify(Array.from({ length: 10 }, (_, index) => 'saved-' + index));
      sessionStorage.setItem(slot, full);
      action.mockResolvedValueOnce(receipt);
      render(recoveryView(true));
      findReceipt(missing);
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expect(screen.getByText(/فهرست رسیدهای تمدید این زبانه پر است/)).toBeVisible();
      expect(screen.queryByRole('button', saveRenewal)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [slot]: full });
      expectStatusRequests(missing);
    });

    describe('full renewal history replacement', () => {
      const references = Array.from({ length: 10 }, (_, index) => 'saved-' + index);
      const full = JSON.stringify(references);
      const afterReplacement = JSON.stringify([
        missing,
        ...references.slice(0, 3),
        ...references.slice(4),
      ]);
      const anotherSlot = 'rasta:insurance:another-tenant:receipt';
      const picker = { name: 'رسید تمدید برای جایگزینی' };
      const replaceFourth = { name: 'تأیید جایگزینی رسید شمارهٔ ۴' };
      const cancel = { name: 'انصراف از جایگزینی' };

      async function recoverInFullHistory(value = missing): Promise<ReturnType<typeof render>> {
        sessionStorage.setItem(slot, full);
        action.mockResolvedValueOnce(receipt);
        const view = render(recoveryView(true));
        findReceipt(value);
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        return view;
      }

      function chooseFourth(): HTMLElement {
        fireEvent.change(screen.getByRole('combobox', picker), { target: { value: '4' } });
        return screen.getByRole('button', replaceFourth);
      }

      it('requires an explicit choice and lets the user cancel without changing storage', async () => {
        const { container } = await recoverInFullHistory();
        const select = screen.getByRole('combobox', picker);
        expect(select).toHaveValue('');
        expect(within(select).getAllByRole('option')).toHaveLength(11);
        expect(screen.queryByRole('button', { name: /^تأیید جایگزینی/ })).toBeNull();
        expect(chooseFourth()).toHaveAttribute('type', 'button');
        expect(sessionStorage.getItem(slot)).toBe(full);
        for (const ref of [missing, ...references]) expect(container.innerHTML).not.toContain(ref);
        const back = screen.getByRole('button', cancel);
        expect(back).toHaveAttribute('type', 'button');
        fireEvent.click(back);
        expect(select).toHaveValue('');
        expect(select).toHaveFocus();
        expect(screen.queryByRole('button', replaceFourth)).toBeNull();
        expect(screen.queryByText(savedMessage)).toBeNull();
        expect(screen.getByRole('heading', heading)).toBeVisible();
        expect({ ...sessionStorage }).toEqual({ [slot]: full });
        expectStatusRequests(missing);
      });

      it('keeps only the final choice for replacement and reopens by checking status again', async () => {
        sessionStorage.setItem(anotherSlot, full);
        const view = await recoverInFullHistory();
        fireEvent.change(screen.getByRole('combobox', picker), { target: { value: '10' } });
        expect(screen.getByRole('button', { name: 'تأیید جایگزینی رسید شمارهٔ ۱۰' })).toBeVisible();
        const replace = chooseFourth();
        expect(sessionStorage.getItem(slot)).toBe(full);
        fireEvent.click(replace);
        expect(await screen.findByText(savedMessage)).toBeVisible();
        expect(screen.queryByRole('combobox', picker)).toBeNull();
        expect(screen.queryByRole('heading', heading)).toBeNull();
        const expected = { [slot]: afterReplacement, [anotherSlot]: full };
        expect({ ...sessionStorage }).toEqual(expected);
        expectStatusRequests(missing);
        view.unmount();

        const finish = delayReceipt();
        const { container } = render(page(source.validTo, null, true));
        expect(screen.queryByText(savedMessage)).toBeNull();
        expectStatusRequests(missing);
        fireEvent.click(
          screen.getByRole('button', {
            name: 'نمایش رسید شبیه‌سازی تمدید شمارهٔ ۱ برای بیمه‌نامهٔ ' + source.policyNumber,
          }),
        );
        expect(screen.queryByRole('heading', heading)).toBeNull();
        expect(container).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expectStatusRequests(missing, missing);
        await act(async () => finish());
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(container).toHaveTextContent(
          /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
        );
        expect(container.innerHTML).not.toContain(missing);
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(verifyPolicy).not.toHaveBeenCalled();
        expectStatusRequests(missing, missing);
        expect({ ...sessionStorage }).toEqual(expected);
      });

      it.each(['saved-3', 'opaque.' + 'x'.repeat(43)])(
        'never offers replacement for a stored reference or a signed confirmation (case %#)',
        async (value) => {
          const { container } = await recoverInFullHistory(value);
          expect(screen.queryByRole('combobox', picker)).toBeNull();
          expect(container.innerHTML).not.toContain(value);
          expect({ ...sessionStorage }).toEqual({ [slot]: full });
          expectStatusRequests(value);
        },
      );

      it('drops the choice when the recovery scope changes even with an identical list', async () => {
        sessionStorage.setItem(anotherSlot, full);
        const { rerender } = await recoverInFullHistory();
        const replace = chooseFourth();
        rerender(recoveryView(true, 'another-tenant'));
        expect(screen.queryByRole('combobox', picker)).toBeNull();
        expect(screen.queryByRole('button', replaceFourth)).toBeNull();
        fireEvent.click(replace);
        expect(screen.queryByText(savedMessage)).toBeNull();
        expect({ ...sessionStorage }).toEqual({ [slot]: full, [anotherSlot]: full });
        expectStatusRequests(missing);
      });

      it.each([
        [pendingSlot, pending],
        [slot, JSON.stringify(references.slice(1))],
        [slot, JSON.stringify([reference, ...references.slice(1)])],
        [slot, JSON.stringify([...references.slice(0, 3), missing, ...references.slice(4)])],
        [slot, JSON.stringify([references[1], references[0], ...references.slice(2)])],
        [slot, JSON.stringify([...references, null])],
        [slot, JSON.stringify([...references, references[0]])],
        [slot, JSON.stringify([...references, otherReference])],
      ] as const)('rejects a silent change before confirmation (case %#)', async (key, value) => {
        await recoverInFullHistory();
        const replace = chooseFourth();
        sessionStorage.setItem(key, value);
        const original = { ...sessionStorage };
        const writes = jest.spyOn(Storage.prototype, 'setItem');
        try {
          fireEvent.click(replace);
          expect(writes).not.toHaveBeenCalled();
          expect(screen.queryByText(savedMessage)).toBeNull();
          expect({ ...sessionStorage }).toEqual(original);
          expectStatusRequests(missing);
        } finally {
          writes.mockRestore();
        }
      });

      it.each(['throws', 'ignores write'])(
        'keeps the original list and allows a local retry when storage %s',
        async (failure) => {
          const { container } = await recoverInFullHistory();
          const replace = chooseFourth();
          const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
            if (failure === 'throws') throw new Error('storage error ' + missing);
          });
          try {
            fireEvent.click(replace);
            expect(screen.getByText(/جایگزینی تأیید نشد/)).toBeVisible();
            expect(screen.queryByText(savedMessage)).toBeNull();
            expect(screen.getByRole('heading', heading)).toBeVisible();
            expect(container.innerHTML).not.toContain(missing);
            expect({ ...sessionStorage }).toEqual({ [slot]: full });
          } finally {
            storage.mockRestore();
          }
          fireEvent.click(replace);
          expect(await screen.findByText(savedMessage)).toBeVisible();
          expect({ ...sessionStorage }).toEqual({ [slot]: afterReplacement });
          expectStatusRequests(missing);
        },
      );
    });

    it.each([
      [pendingSlot, pending],
      [slot, JSON.stringify([otherReference, reference])],
      [slot, JSON.stringify([reference, otherReference, null])],
      [slot, JSON.stringify([reference, otherReference, reference])],
    ] as const)('rejects a silent storage change before save (case %#)', async (key, value) => {
      action.mockResolvedValueOnce(receipt);
      render(recoveryView(true));
      findReceipt(missing);
      const save = await screen.findByRole('button', saveRenewal);
      sessionStorage.setItem(key, value);
      const original = { ...sessionStorage };
      fireEvent.click(save);
      expect(screen.queryByText(savedMessage)).toBeNull();
      expect({ ...sessionStorage }).toEqual(original);
      expectStatusRequests(missing);
    });

    it.each(['throws', 'ignores write'])(
      'allows a local retry when storage %s',
      async (failure) => {
        action.mockResolvedValueOnce(receipt);
        const { container } = render(recoveryView(true));
        findReceipt(missing);
        const save = await screen.findByRole('button', saveRenewal);
        const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
          if (failure === 'throws') throw new Error('storage error ' + missing);
        });
        try {
          fireEvent.click(save);
          expect(screen.getByText(/ذخیرهٔ شناسهٔ تمدید در این زبانه تأیید نشد/)).toBeVisible();
          expect(screen.queryByText(savedMessage)).toBeNull();
          expect(screen.getByRole('heading', heading)).toBeVisible();
          expect(container.innerHTML).not.toContain(missing);
          expectOnlyStatus(missing);
        } finally {
          storage.mockRestore();
        }
        fireEvent.click(save);
        expect(await screen.findByText(savedMessage)).toBeVisible();
        expect(sessionStorage.getItem(slot)).toBe(
          JSON.stringify([missing, reference, otherReference]),
        );
        expectStatusRequests(missing);
      },
    );

    it.each(invalidRenewalHrefs)(
      'withholds a missing or mismatched history link on a manual receipt (case %#)',
      async (href) => {
        action.mockResolvedValueOnce(receipt);
        render(recoveryView(true, 'renewal', href));
        findReceipt(missing);
        expect(await screen.findByRole('heading', heading)).toBeVisible();
        expect(screen.queryByRole('link')).toBeNull();
        expectOnlyStatus(missing);
      },
    );

    it.each([false, true])(
      'drops a manual receipt across a change and restoration of its policy anchor (in flight %s)',
      async (inFlight) => {
        const finish = delayReceipt();
        const { rerender, container } = render(recoveryView(true));
        findReceipt(missing);
        expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
        if (!inFlight) {
          await act(async () => finish());
          expectReceiptRecord(source.id);
        }
        rerender(recoveryView(true, 'renewal', overlapHref));
        expect(screen.queryByRole('link')).toBeNull();
        rerender(recoveryView(true));
        if (inFlight) await act(async () => finish());
        expect(screen.getByLabelText(field)).toHaveValue('');
        expect(screen.queryByRole('heading', heading)).toBeNull();
        expect(screen.queryByRole('link')).toBeNull();
        expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
        expectOnlyStatus(missing);
      },
    );

    it('retries source verification separately from the manual simulation and clears issuance on access loss', async () => {
      action.mockResolvedValueOnce(receipt);
      verifyPolicy
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ ...match, issuance: 'ISSUED' })
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' });
      const { container } = render(page(source.validTo, null, true, 'renewal', sourceRefresh));
      findReceipt(missing);
      const status = within(await screen.findByRole('group', policyStatus));
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(status.queryByText(issued)).toBeNull();
      fireEvent.click(status.getByRole('button', checkPolicy));
      expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
      expect(status.getByText(unavailableIssuance)).toBeVisible();
      fireEvent.click(status.getByRole('button', checkPolicy));
      expect(await status.findByText(issued)).toBeVisible();
      expect(status.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
      expect(container).toHaveTextContent(
        /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
      );
      fireEvent.click(screen.getByRole('button', retryPolicy));
      expect(status.queryByText(issued)).toBeNull();
      expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
      expect(status.getByText(unavailableIssuance)).toBeVisible();
      expect(status.queryByRole('button')).toBeNull();
      expect(screen.queryByRole('button', retryPolicy)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(3);
      for (const [asset, policy, token, form] of verifyPolicy.mock.calls) {
        expect([asset, policy, token, ...form.entries()]).toEqual([
          review.assetId,
          source.id,
          sourceRefresh.token,
          [CSRF_FIELD, review.csrfToken],
        ]);
      }
      expect(readPolicies).not.toHaveBeenCalled();
      expect(container.innerHTML).not.toContain(missing);
      expectOnlyStatus(missing);
    });

    it('withdraws manual receipt verification when its permission is missing or mismatched', async () => {
      action.mockResolvedValueOnce(receipt);
      verifyPolicy.mockResolvedValueOnce({ ...match, issuance: 'ISSUED' });
      const { rerender } = render(withVerification(true, sourceRefresh));
      findReceipt(missing);
      fireEvent.click(await screen.findByRole('button', checkPolicy));
      expect(await screen.findByText(issued)).toBeVisible();
      for (const refresh of [
        { ...sourceRefresh, assetId: 'AST-OTHER' },
        { ...sourceRefresh, policyId: 'INS-OTHER' },
        { ...sourceRefresh, csrfToken: 'another-session' },
        { ...sourceRefresh, token: '' },
        undefined,
      ]) {
        rerender(withVerification(true, refresh));
        if (refresh?.token) expect(screen.queryByRole('button', saveRenewal)).toBeNull();
        expect(screen.queryByRole('group', policyStatus)).toBeNull();
        expect(screen.queryByRole('button', retryPolicy)).toBeNull();
        expect(screen.queryByText(issued)).toBeNull();
        expectReceiptRecord(source.id);
      }
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      expectOnlyStatus(missing);
    });

    it('retries the same status after an unavailable lookup without exposing the reference', async () => {
      action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(receipt);
      const { container } = render(recoveryView(true));
      findReceipt(missing);
      expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
      expect(container.innerHTML).not.toContain(missing);
      expectOnlyStatus(missing);
      fireEvent.click(screen.getByRole('button', lookup));
      expect(await screen.findByRole('heading', heading)).toBeVisible();
      expectReceiptRecord(source.id);
      expectOnlyStatus(missing, missing);
    });

    it.each(['', 'invalid reference', 'x'.repeat(2049)])(
      'rejects malformed or oversized input before the status action (case %#)',
      async (value) => {
        render(recoveryView(true));
        findReceipt(value);
        expect(await screen.findByText('شناسهٔ پیگیری تمدید معتبر نیست.')).toBeVisible();
        expectOnlyStatus();
      },
    );

    it.each([false, true])(
      'refuses another policy’s reference through the scoped status action (pending %s)',
      async (unresolved) => {
        const foreign = 'other-policy-reference';
        const otherSlot = 'rasta:insurance:other:receipt';
        sessionStorage.setItem(otherSlot, foreign);
        const { container } = unresolved
          ? await openPendingLookup(true)
          : render(recoveryView(true));
        const original = { ...sessionStorage };
        action.mockImplementation(
          jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
        );
        const csrf = jest.mocked(verifyCsrf).mockClear().mockReturnValueOnce({ ok: true });
        const check = jest
          .mocked(confirmInsuranceSimulation)
          .mockClear()
          .mockResolvedValueOnce(undefined);
        if (unresolved) submitReference(foreign);
        else findReceipt(foreign);
        expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
        expect(csrf).toHaveBeenCalledTimes(1);
        expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
          [review.assetId, source.id, foreign, 'RENEWAL_STATUS'],
        ]);
        expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
        expect(container.innerHTML).not.toContain(foreign);
        expect(screen.queryByRole('link', renewalRecord)).toBeNull();
        expect(screen.queryByRole('button', saveRenewal)).toBeNull();
        expect(sessionStorage.getItem(otherSlot)).toBe(foreign);
        expect({ ...sessionStorage }).toEqual(original);
        if (unresolved) {
          expect(screen.getByRole('button', historyStatus)).toBeEnabled();
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expectOnlyStatus(pending, foreign);
        } else expectOnlyStatus(foreign);
      },
    );

    function delayReceipt(result: InsuranceActions.InsuranceReviewState = receipt): () => void {
      let finish!: (value: InsuranceActions.InsuranceReviewState) => void;
      action.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      return () => finish(result);
    }

    it('discards a late lookup when the pending reference changes with no saved receipts', async () => {
      sessionStorage.removeItem(slot);
      const { container } = await openPendingLookup(false);
      const finish = delayReceipt();
      submitReference(missing);
      expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
      // No storage event is delivered in this tab before the response.
      sessionStorage.setItem(pendingSlot, 'new-pending-renewal');
      await act(async () => finish());
      expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
      expect(screen.queryByRole('heading', heading)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [pendingSlot]: 'new-pending-renewal' });
      expectStatusRequests(pending, missing);
    });

    it.each([false, true])(
      'drops a delayed lookup when the holder rechecks the pending renewal (history %s)',
      async (history) => {
        const { container } = await openPendingLookup(history);
        const finish = delayReceipt();
        submitReference(missing);
        expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
        action.mockResolvedValueOnce({ kind: 'RETRY', confirmation: pending });
        fireEvent.click(screen.getByRole('button', history ? historyStatus : status));
        await act(async () => finish());
        expect(await screen.findByRole('button', earlier)).toBeEnabled();
        expect(screen.queryByLabelText(field)).toBeNull();
        expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
        expect(container.innerHTML).not.toContain(missing);
        expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
        expectOnlyStatus(pending, missing, pending);
      },
    );

    it.each(['scope', 'source', 'history', 'close'])(
      'discards a delayed receipt after leaving and restoring the pending lookup (%s)',
      async (change) => {
        const { container, rerender } = await openPendingLookup(true);
        const finish = delayReceipt();
        submitReference(missing);
        expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
        if (change === 'scope') {
          rerender(recoveryView(true, 'another-holder'));
          rerender(recoveryView(true));
        } else if (change === 'source') {
          rerender(recoveryView(true, 'renewal', overlapHref));
          rerender(recoveryView(true));
        } else if (change === 'history') {
          sessionStorage.removeItem(slot);
          fireEvent(window, new Event('pageshow'));
          sessionStorage.setItem(slot, saved);
          fireEvent(window, new Event('pageshow'));
        } else {
          fireEvent.click(screen.getByRole('button', { name: 'بازگشت به درخواست در انتظار' }));
        }
        await act(async () => finish());
        expect(screen.queryByLabelText(field)).toBeNull();
        expect(screen.queryByRole('link', renewalRecord)).toBeNull();
        expect(screen.getByRole('button', historyStatus)).toBeEnabled();
        expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
        expect(container.innerHTML).not.toContain(missing);
        expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
        expectOnlyStatus(pending, missing);
      },
    );

    it('discards a late receipt and protects a pending renewal in the same scope', async () => {
      const finish = delayReceipt();
      const { container } = render(recoveryView(true));
      findReceipt(missing);
      sessionStorage.setItem(pendingSlot, pending);
      await act(async () => finish());
      expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
      fireEvent(window, new Event('pageshow'));
      expect(screen.getByRole('button', { name: /پیگیری وضعیت شبیه‌سازی تمدید/ })).toBeVisible();
      expect(screen.queryByRole('button', enter)).toBeNull();
      expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
      expectOnlyStatus(missing);
    });

    it('never carries an in-flight lookup into a different recovery scope', async () => {
      const finish = delayReceipt();
      sessionStorage.setItem('rasta:insurance:changed:receipt', saved);
      const { container, rerender } = render(recoveryView(true));
      findReceipt(missing);
      expect(await screen.findByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
      rerender(recoveryView(true, 'changed'));
      await act(async () => finish());
      expect(screen.getByRole('button', enter)).toBeVisible();
      expect(screen.queryByLabelText(field)).toBeNull();
      expect(container).not.toHaveTextContent(/ریال|بیمه‌گر نمونه/);
      expectOnlyStatus(missing);
    });
  });

  async function compareEarlier(
    history: boolean,
    failed: 'first' | 'second',
    content = recoveryView(history),
  ): Promise<ReturnType<typeof render>> {
    sessionStorage.setItem(pendingSlot, pending);
    sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
    action
      .mockRejectedValueOnce(new Error('pending status interrupted'))
      .mockResolvedValueOnce({ ...receipt, offer: { ...offer, premiumMinor: '123456' } });
    if (failed === 'first') {
      action
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference })
        .mockResolvedValueOnce(otherReceipt);
    } else {
      action.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('interrupted'));
    }
    const view = render(content);
    const retry = history ? { name: /پیگیری وضعیت شبیه‌سازی تمدید/ } : status;
    fireEvent.click(screen.getByRole('button', retry));
    fireEvent.click(await screen.findByRole('button', earlier));
    fireEvent.click(await screen.findByRole('button', { name: /^مقایسه با رسید شمارهٔ ۲/ }));
    await screen.findByRole('button', retryMissing);
    return view;
  }

  it.each([
    [false, 'first', '۱'],
    [true, 'second', '۲'],
  ] as const)(
    'retains only the verified earlier renewal and retries the missing status (history %s, %s)',
    async (history, failed, number) => {
      const { container } = await compareEarlier(
        history,
        failed,
        <VerificationProvider>
          {recoveryView(history, 'renewal', renewalHref, sourceRefresh)}
        </VerificationProvider>,
      );
      expect(screen.queryByRole('group', policyStatus)).toBeNull();
      const [missing, verified] =
        failed === 'first' ? [receipt, otherReceipt] : [otherReceipt, receipt];
      const failedRef = failed === 'first' ? reference : otherReference;
      const retry = screen.getByRole('button', retryMissing);
      expect(retry).toHaveTextContent('تلاش دوباره برای بررسی رسید شمارهٔ ' + number);
      expect(container).toHaveTextContent(formatMoney(verified.offer.premiumMinor));
      expectReceiptRecord(source.id);
      expect(container).not.toHaveTextContent(formatMoney(missing.offer.premiumMinor));
      expect(container).not.toHaveTextContent(formatMoney('123456'));
      expect(container.innerHTML).not.toContain(reference);
      expect(container.innerHTML).not.toContain(otherReference);
      expect(container).not.toHaveTextContent(pending);
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(screen.queryByRole('group', savedDifferences)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      action
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: failedRef })
        .mockResolvedValueOnce(missing);
      fireEvent.click(retry);
      fireEvent.click(await screen.findByRole('button', retryMissing));
      const table = await screen.findByRole('table', savedComparison);
      expect(
        within(table)
          .getAllByRole('columnheader')
          .map((cell) => cell.textContent),
      ).toEqual(['مورد', 'رسید شمارهٔ ۱', 'رسید شمارهٔ ۲']);
      expect(
        within(table)
          .getAllByRole('cell')
          .slice(0, 2)
          .map((cell) => cell.textContent),
      ).toEqual([samples.sampleB, samples.sampleA]);
      expect(screen.getByRole('group', savedDifferences)).toHaveTextContent(
        formatMoney('9223372036854275806'),
      );
      verifyPolicy.mockResolvedValueOnce(match);
      fireEvent.click(screen.getByRole('button', checkPolicy));
      expect(await screen.findByText(match.message)).toBeVisible();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('table', savedComparison)).toBe(table);
      expect(screen.queryByRole('button', retryMissing)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect({ ...sessionStorage }).toEqual({
        [pendingSlot]: pending,
        [slot]: JSON.stringify([reference, otherReference]),
      });
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        [pending, reference, reference, otherReference, failedRef, failedRef].map((ref) => [
          review.assetId,
          source.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, ref],
        ]),
      );
    },
  );

  it.each([
    { kind: 'UNAVAILABLE' },
    { kind: 'CHANGED' },
    { kind: 'REFUSED', reason: 'NO_ORGANIZATION' },
    { kind: 'STATUS_TERMS_CHANGED', confirmation: otherReference },
    { kind: 'UNVERIFIED', confirmation: otherReference },
    { kind: 'RETRY', confirmation: 'substituted' },
    { kind: 'RETRY', confirmation: otherReference, retryConfirmation: true },
  ] as const)('withdraws earlier renewal terms on an invalid retry ($kind)', async (result) => {
    const { container } = await compareEarlier(true, 'second');
    action.mockResolvedValueOnce(result);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', retryMissing));
    });
    expect(container).not.toHaveTextContent(/ریال|opaque-|substituted/);
    expect(screen.queryByRole('table', savedComparison)).toBeNull();
    expect(screen.queryByRole('group', savedDifferences)).toBeNull();
    expect(screen.queryByRole('button', retryMissing)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
    expect(action).toHaveBeenCalledTimes(5);
  });

  it('drops the earlier pair on a buyer change even when a missing status resolves late', async () => {
    const view = await compareEarlier(false, 'first');
    let finish!: (value: typeof receipt) => void;
    action.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', retryMissing));
    });
    view.rerender(recoveryView(false, 'another-buyer'));
    await act(async () => {
      finish(receipt);
    });
    view.rerender(recoveryView(false));
    expect(view.container).not.toHaveTextContent(/ریال|opaque-/);
    expect(screen.queryByRole('table', savedComparison)).toBeNull();
    expect(screen.queryByRole('button', retryMissing)).toBeNull();
    expect(screen.queryByRole('button', earlier)).toBeNull();
    expect(sessionStorage.getItem(pendingSlot)).toBe(pending);
    expect(action).toHaveBeenCalledTimes(5);
  });

  it('forgets a partial earlier comparison when a saved reference is removed and restored', async () => {
    const { container } = await compareEarlier(true, 'second');
    for (const refs of [[otherReference], [reference, otherReference]]) {
      sessionStorage.setItem(slot, JSON.stringify(refs));
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(container).not.toHaveTextContent(/ریال|opaque-/);
      expect(screen.queryByRole('button', retryMissing)).toBeNull();
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
    }
    expect(action).toHaveBeenCalledTimes(4);
  });

  it('hides earlier renewal terms on a scope change and requires fresh verification on return', async () => {
    sessionStorage.setItem(pendingSlot, pending);
    sessionStorage.setItem(slot, reference);
    action
      .mockRejectedValueOnce(new Error('lost status'))
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' });
    const view = render(recoveryView(false));
    fireEvent.click(screen.getByRole('button', status));
    fireEvent.click(await screen.findByRole('button', earlier));
    expect(
      await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
    ).toBeVisible();
    view.rerender(page(source.validTo, null, false, 'another-scope'));
    expect(screen.queryByRole('button', earlier)).toBeNull();
    expect(screen.queryByRole('link', renewalRecord)).toBeNull();
    expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    view.rerender(recoveryView(false));
    expect(screen.queryByRole('button', earlier)).toBeNull();
    fireEvent.click(screen.getByRole('button', status));
    expect(await screen.findByText(/عضویت در همان سازمان/)).toBeVisible();
    expect(screen.queryByRole('button', earlier)).toBeNull();
    expect(screen.queryByText(/^پیگیری رسید تمدید با شناسه/)).toBeNull();
    expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect({ ...sessionStorage }).toEqual({ [pendingSlot]: pending, [slot]: reference });
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('clears the open history receipt when the same policy changes recovery scope', async () => {
    sessionStorage.setItem(slot, reference);
    action.mockResolvedValueOnce(receipt);
    const { rerender } = render(page(source.validTo, null, true));
    fireEvent.click(screen.getByRole('button', { name: /نمایش رسید شبیه‌سازی تمدید/ }));
    expect(await screen.findByRole('group', receiptLimits)).toBeVisible();
    expect(document.body).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));

    rerender(page(source.validTo, null, true, 'another-scope'));
    expect(screen.queryByRole('group', receiptLimits)).toBeNull();
    expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'checks exact receipt excesses without fresh offers (history %s)',
    async (history) => {
      sessionStorage.setItem(slot, reference);
      action.mockResolvedValueOnce(receipt);
      const { rerender } = render(page(source.validTo, '9223372036854775805', history));
      expect(screen.queryByRole('group', receiptLimits)).toBeNull();
      fireEvent.click(
        screen.getByRole('button', history ? { name: /نمایش رسید شبیه‌سازی تمدید/ } : reopen),
      );
      const limits = await screen.findByRole('group', receiptLimits);
      expect(screen.getByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
      expect(limits).not.toHaveTextContent(/مازاد/);
      fireEvent.click(within(limits).getByRole('button', usePremium));
      expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۱ ریال');
      expect(limits).toHaveTextContent('مازاد فرانشیز رسید بدون سقف');
      setCeiling(deductibleLabel, '٣٤٩٩٧');
      expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۳ ریال');
      rerender(page(source.validTo, '420000', history));
      expect(screen.getByRole('group', receiptLimits)).toBe(limits);
      expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید بدون سقف');
      expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۳ ریال');
      setCeiling(premiumLabel, '۰');
      expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال');
      setCeiling(premiumLabel, '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶');
      expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۰ ریال');
      expect(limits).toHaveTextContent('بیشتر است');
      setCeiling(deductibleLabel, '۳۵٬۰۰۰');
      expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۰ ریال');
      expect(limits).toHaveTextContent('در محدودهٔ سقف‌های واردشده');
      setCeiling(premiumLabel, '9223372036854775808');
      expect(limits).not.toHaveTextContent(/مازاد|در محدوده/);
      expect(within(limits).getByRole('textbox', { name: premiumLabel })).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      setCeiling(premiumLabel, '');
      setCeiling(deductibleLabel, '-1');
      expect(limits).not.toHaveTextContent(/مازاد|در محدوده/);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect([...reviewCall(0)[3].entries()]).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, reference],
      ]);
      expect({ ...sessionStorage }).toEqual({ [slot]: reference });
    },
  );

  it('ignores a late renewal refusal after an asset switch and rechecks on explicit return', async () => {
    sessionStorage.setItem(slot, reference);
    let resolve!: (value: Awaited<ReturnType<typeof submitInsuranceReview>>) => void;
    action
      .mockReturnValueOnce(
        new Promise((complete) => {
          resolve = complete;
        }),
      )
      .mockResolvedValueOnce(receipt);
    const renewal = (assetId: string, renewalPolicyId: string, recoveryKey: string) => (
      <InsuranceReview
        samples={samples}
        newSale={undefined}
        requireSelection
        review={{
          ...review,
          assetId,
          renewalPolicyId,
          recoveryKey,
          preview: {
            ...preview,
            offers: {
              ...preview.offers,
              sampleB: { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '34999' },
            },
          },
        }}
      />
    );
    const original = renewal(review.assetId, source.id, source.renewalRecoveryKey);
    const view = render(original);
    fireEvent.click(screen.getByRole('button', reopen));
    expect(action).toHaveBeenCalledTimes(1);
    view.rerender(renewal('AST-OTHER', 'INS-OTHER', 'other'));
    await act(async () => {
      resolve({ kind: 'UNAVAILABLE' });
    });
    expectNoReceipt('INS-OTHER');
    expect({ ...sessionStorage }).toEqual({ [slot]: reference });
    view.rerender(original);
    expectNoReceipt(source.id);
    expect(action).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', reopen));
    const table = within(await screen.findByRole('table', receiptComparison));
    expect(table.getByRole('row', { name: /حق بیمه/ })).toHaveTextContent('۱ ریال افزایش');
    expect(table.getByRole('row', { name: /فرانشیز/ })).toHaveTextContent('۱ ریال کاهش');
    expect(screen.queryByRole('button', confirm)).toBeNull();
    const lookup = [
      review.assetId,
      source.id,
      [CSRF_FIELD, review.csrfToken],
      [RENEWAL_STATUS_FIELD, reference],
    ];
    expect(
      action.mock.calls.map(([asset, policy, , form]) => [asset, policy, ...form.entries()]),
    ).toEqual([lookup, lookup]);
  });

  it('keeps receipt limits local to the asset and hides excluded fresh comparisons', async () => {
    sessionStorage.setItem(slot, reference);
    action.mockResolvedValueOnce(receipt);
    const renewal = (assetId: string, tokens: Partial<typeof review.tokens> = review.tokens) => (
      <InsuranceReview
        samples={samples}
        newSale={undefined}
        requireSelection={false}
        review={{
          ...review,
          recoveryKey: 'renewal',
          renewalPolicyId: source.id,
          assetId,
          preview,
          tokens,
        }}
      />
    );
    const { rerender } = render(renewal(review.assetId));
    setCeiling(premiumLabel, '500000');
    fireEvent.click(screen.getByRole('button', reopen));
    const limits = await screen.findByRole('group', receiptLimits);
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۲۷۵٬۸۰۶ ریال');
    expect(screen.getByRole('table', alternativeComparison)).toBeVisible();
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(document.body).not.toHaveTextContent('۵۱۰٬۰۰۰ ریال');
    setCeiling(premiumLabel, '510000');
    expect(screen.getByRole('table', receiptComparison)).toBeVisible();
    setCeiling(deductibleLabel, '34999');
    expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۱ ریال');
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    expect(document.body).not.toHaveTextContent(samples.sampleA);
    setCeiling(deductibleLabel, '1,00');
    expect(limits).not.toHaveTextContent(/مازاد/);
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    setCeiling(deductibleLabel, '');
    rerender(renewal(review.assetId, { sampleB: review.tokens.sampleB }));
    expect(screen.getByRole('table', receiptComparison)).toBeVisible();
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    rerender(renewal('AST-OTHER'));
    expect(screen.queryByRole('group', receiptLimits)).toBeNull();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('');
    expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  describe('refreshing outstanding saved renewals', () => {
    const refresh = { name: /^بررسی وضعیت رسیدهای باقی‌ماندهٔ تمدید/ };
    const retry = { name: /^بررسی دوبارهٔ رسیدهای ناموفق تمدید/ };
    const otherSlot = 'rasta:insurance:other:receipt';
    const history = (policy = source, csrfToken: string = review.csrfToken): React.ReactElement => (
      <HistoryReceipt
        allowPending
        review={{ ...review, csrfToken, renewalPolicyId: policy.id }}
        recoveryKey={policy.renewalRecoveryKey}
        policyNumber={policy.policyNumber}
        samples={samples}
      />
    );
    const row = (number: string): { name: string } => ({
      name: 'وضعیت رسید شمارهٔ ' + number + ' برای بیمه‌نامهٔ ' + source.policyNumber,
    });

    function expectStatusOnly(references: string[]): void {
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        references.map((ref) => [
          review.assetId,
          source.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, ref],
        ]),
      );
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(readPolicies).not.toHaveBeenCalled();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(verifyPolicies).not.toHaveBeenCalled();
    }

    it('keeps verified terms and retries only transient status failures in a mixed history', async () => {
      const refs = [reference, 'busy', 'expired', 'changed', 'offline', 'mismatch', 'write'];
      sessionStorage.setItem(slot, JSON.stringify(refs));
      sessionStorage.setItem(otherSlot, 'unrelated');
      let finish!: (value: typeof otherReceipt) => void;
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'busy' })
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'changed' })
        .mockRejectedValueOnce(new Error('private-error'))
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'wrong-reference' })
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'write', retryConfirmation: true })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValueOnce(otherReceipt);
      render(history());
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', refresh));
      const again = await screen.findByRole('button', retry);
      expect(again).toHaveTextContent('(۲)');
      const first = screen.getByRole('group', row('۱'));
      expect(first).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(first).toHaveTextContent(formatMoney(offer.deductibleMinor));
      expect(first).toHaveTextContent(samples.sampleB);
      expect(screen.getByRole('group', row('۲'))).toHaveTextContent('تأیید رسید فعلاً ممکن نیست');
      expect(screen.getByRole('group', row('۳'))).toHaveTextContent('رسید در دسترس نیست');
      expect(screen.getByRole('group', row('۴'))).toHaveTextContent('شرایط تمدید تغییر کرده است');
      expect(screen.getByRole('group', row('۵'))).toHaveTextContent('تأیید رسید فعلاً ممکن نیست');
      for (const number of ['۶', '۷'])
        expect(screen.getByRole('group', row(number))).toHaveTextContent(
          'وضعیت این رسید تأیید نشد',
        );
      expectStatusOnly(refs);
      fireEvent.click(again);
      expect(again).toBeDisabled();
      fireEvent.click(again);
      expect(first).toBeVisible();
      expectStatusOnly([...refs, 'busy']);
      await act(async () => finish(otherReceipt));
      expect(screen.queryByRole('button', retry)).toBeNull();
      expect(screen.getByRole('group', row('۱'))).toHaveTextContent(
        formatMoney(receipt.offer.premiumMinor),
      );
      for (const number of ['۲', '۵'])
        expect(screen.getByRole('group', row(number))).toHaveTextContent(samples.sampleA);
      expectStatusOnly([...refs, 'busy', 'offline']);
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(refs));
      expect(sessionStorage.getItem(otherSlot)).toBe('unrelated');
      expect(document.body.innerHTML).not.toMatch(
        /private-error|opaque-renewal|verified-lookup|wrong-reference/,
      );
      expect(document.body).toHaveTextContent(
        'هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.',
      );
      expect(document.body).toHaveTextContent('بیمه‌نامهٔ فعلی تمدید نشد.');
      expect(document.body).not.toHaveTextContent(issued);
    });

    const mixed = [reference, 'busy', otherReference, 'changed'];
    const openFirst = { name: /نمایش رسید شبیه‌سازی تمدید شمارهٔ ۱ برای/ };

    async function checkMixedHistory(): Promise<ReturnType<typeof render>> {
      sessionStorage.setItem(slot, JSON.stringify(mixed));
      const view = render(history());
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'busy' })
        .mockResolvedValueOnce(otherReceipt)
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'changed' });
      fireEvent.click(screen.getByRole('button', refresh));
      expect(await screen.findByRole('button', retry)).toHaveTextContent('(۱)');
      expect(screen.getByRole('group', row('۱'))).toHaveTextContent(
        formatMoney(receipt.offer.premiumMinor),
      );
      return view;
    }

    it('keeps checked siblings when reopening a renewal and retries only the failed check', async () => {
      await checkMixedHistory();
      const fresh = { ...receipt, offer: { ...offer, premiumMinor: '9223372036854775805' } };
      let finish!: (value: typeof fresh) => void;
      action
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValueOnce(otherReceipt);
      fireEvent.click(screen.getByRole('button', openFirst));
      expect(screen.getByRole('group', row('۳'))).toHaveTextContent(samples.sampleA);
      expect(screen.getByRole('button', retry)).toBeDisabled();
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      await act(async () => finish(fresh));
      expect(
        screen.getByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
      ).toBeVisible();
      expect(document.body).toHaveTextContent(formatMoney(fresh.offer.premiumMinor));
      expect(document.body.innerHTML).not.toMatch(
        /opaque-renewal|opaque-other-renewal|verified-lookup/,
      );
      expect(screen.getByRole('group', row('۲'))).toHaveTextContent('تأیید رسید فعلاً ممکن نیست');
      expect(screen.getByRole('group', row('۳'))).toHaveTextContent(
        formatMoney(offer.premiumMinor),
      );
      expect(screen.getByRole('group', row('۴'))).toHaveTextContent('شرایط تمدید تغییر کرده است');
      const again = screen.getByRole('button', retry);
      expect(again).toHaveTextContent('(۱)');
      fireEvent.click(again);
      await waitFor(() => expect(screen.queryByRole('button', retry)).toBeNull());
      expect(screen.getByRole('group', row('۱'))).toHaveTextContent(
        formatMoney(fresh.offer.premiumMinor),
      );
      expect(screen.getByRole('group', row('۲'))).toHaveTextContent(samples.sampleA);
      expect(screen.getByRole('group', row('۳'))).toHaveTextContent(samples.sampleA);
      expectStatusOnly([...mixed, reference, 'busy']);
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(mixed));
      expect(document.body.innerHTML).not.toMatch(
        /opaque-renewal|opaque-other-renewal|verified-lookup/,
      );
      expect(document.body).toHaveTextContent(
        'هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.',
      );
      expect(document.body).toHaveTextContent('بیمه‌نامهٔ فعلی تمدید نشد.');
      expect(document.body).not.toHaveTextContent(issued);
    });

    it('replaces stale terms on a failed read and never retries a confirmation', async () => {
      await checkMixedHistory();
      action
        .mockRejectedValueOnce(new Error('private-error'))
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference, retryConfirmation: true })
        .mockResolvedValueOnce(otherReceipt);
      fireEvent.click(screen.getByRole('button', openFirst));
      await waitFor(() => expect(screen.getByRole('button', openFirst)).toBeEnabled());
      expect(screen.getByRole('button', retry)).toHaveTextContent('(۲)');
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(screen.getByRole('group', row('۳'))).toHaveTextContent(samples.sampleA);
      fireEvent.click(screen.getByRole('button', openFirst));
      await waitFor(() => expect(screen.getByRole('button', retry)).toBeEnabled());
      expect(screen.getByRole('button', retry)).toHaveTextContent('(۱)');
      fireEvent.click(screen.getByRole('button', retry));
      await waitFor(() => expect(screen.queryByRole('button', retry)).toBeNull());
      expect(screen.getByRole('group', row('۱'))).toHaveTextContent('وضعیت این رسید تأیید نشد');
      expect(document.body.innerHTML).not.toMatch(/private-error|opaque-renewal/);
      expectStatusOnly([...mixed, reference, reference, 'busy']);
    });

    it('drops checked summaries when an expired receipt changes the saved list', async () => {
      await checkMixedHistory();
      action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      fireEvent.click(screen.getByRole('button', openFirst));
      expect(
        await screen.findByText(/رسید در دسترس نیست یا مهلت نمایش آن پایان یافته است/),
      ).toBeVisible();
      expect(screen.getByRole('button', refresh)).toHaveTextContent('(۳)');
      expect(screen.queryByRole('group', { name: /^وضعیت رسید شمارهٔ/ })).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(mixed.slice(1)));
      expectStatusOnly([...mixed, reference]);
    });

    it('clears every renewal status when fresh verification loses access', async () => {
      await checkMixedHistory();
      action.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
      fireEvent.click(screen.getByRole('button', openFirst));
      expect(await screen.findByText(/نشست شما پایان یافته است/)).toBeVisible();
      expect(screen.queryByRole('group', { name: /^وضعیت رسید شمارهٔ/ })).toBeNull();
      expect(screen.queryByRole('button', retry)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(offer.premiumMinor));
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expectStatusOnly([...mixed, reference]);
    });

    it('clears checked siblings when the subsequent comparison is refused', async () => {
      await checkMixedHistory();
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      fireEvent.click(screen.getByRole('button', openFirst));
      fireEvent.click(await screen.findByRole('button', { name: /مقایسه با رسید شمارهٔ ۳ برای/ }));
      expect(await screen.findByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
      expect(screen.queryByRole('group', { name: /^وضعیت رسید شمارهٔ/ })).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(offer.premiumMinor));
      expectStatusOnly([...mixed, reference, reference]);
    });

    it('does not restore checked siblings after a refused manual renewal lookup', async () => {
      await checkMixedHistory();
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
      fireEvent.click(screen.getByRole('button', openFirst));
      await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB });
      fireEvent.click(screen.getByRole('button', { name: /^پیگیری رسید تمدید با شناسه/ }));
      fireEvent.change(screen.getByLabelText('شناسهٔ پیگیری تمدید'), {
        target: { value: 'manual' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت رسید' }));
      expect(await screen.findByText(/نشست شما پایان یافته است/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'بازگشت به رسیدهای ذخیره‌شده' }));
      expect(document.body).not.toHaveTextContent(formatMoney(offer.premiumMinor));
      expect(screen.getByRole('button', refresh)).toHaveTextContent('(۴)');
      expectStatusOnly([...mixed, reference, 'manual']);
    });

    it.each(['tenant recovery key', 'session token', 'pending request'])(
      'discards late renewal details and sibling checks when the %s changes',
      async (change) => {
        sessionStorage.setItem(otherSlot, JSON.stringify(mixed));
        const { rerender } = await checkMixedHistory();
        let finish!: (value: typeof receipt) => void;
        action.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        fireEvent.click(screen.getByRole('button', openFirst));
        if (change === 'pending request') {
          sessionStorage.setItem(pendingSlot, pending);
          act(() => {
            window.dispatchEvent(new Event('pageshow'));
          });
          expect(screen.queryByRole('button', refresh)).toBeNull();
          sessionStorage.removeItem(pendingSlot);
          act(() => {
            window.dispatchEvent(new Event('pageshow'));
          });
        } else {
          rerender(
            change === 'session token'
              ? history(source, 'changed-session')
              : history({ ...source, renewalRecoveryKey: other.renewalRecoveryKey }),
          );
          expect(screen.getByRole('button', refresh)).toHaveTextContent('(۴)');
        }
        expect(screen.queryByRole('group', { name: /^وضعیت رسید شمارهٔ/ })).toBeNull();
        await act(async () => finish(receipt));
        expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(document.body).not.toHaveTextContent(formatMoney(offer.premiumMinor));
        rerender(history());
        expect(screen.getByRole('button', refresh)).toHaveTextContent('(۴)');
        expect(screen.queryByRole('group', { name: /^وضعیت رسید شمارهٔ/ })).toBeNull();
        expectStatusOnly([...mixed, reference]);
      },
    );

    it('checks at most ten distinct valid references including the already open receipt', async () => {
      const refs = Array.from({ length: 10 }, (_, index) => 'ref-' + index);
      const saved = JSON.stringify([null, 'bad ref', 'ref-0', ...refs, 'too-old']);
      sessionStorage.setItem(slot, saved);
      action.mockResolvedValueOnce(receipt).mockResolvedValue(otherReceipt);
      render(history());
      fireEvent.click(
        screen.getByRole('button', { name: /نمایش رسید شبیه‌سازی تمدید شمارهٔ ۲ برای/ }),
      );
      await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB });
      const remaining = screen.getByRole('button', refresh);
      expect(remaining).toHaveTextContent('(۹)');
      fireEvent.click(remaining);
      await screen.findByRole('group', row('۱۰'));
      expect(screen.getByRole('group', row('۲'))).toHaveTextContent(samples.sampleB);
      expectStatusOnly(['ref-1', ...refs.filter((ref) => ref !== 'ref-1')]);
      expect(screen.queryByRole('button', refresh)).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(saved);
    });

    it('discards late retries and stops the queue when the current policy changes', async () => {
      const saved = JSON.stringify([reference, 'busy', 'later']);
      sessionStorage.setItem(slot, saved);
      sessionStorage.setItem(otherSlot, JSON.stringify([reference, otherReference]));
      let finish!: (value: typeof receipt) => void;
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'busy' })
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'later' })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue(otherReceipt);
      const { rerender } = render(history());
      fireEvent.click(screen.getByRole('button', refresh));
      fireEvent.click(await screen.findByRole('button', retry));
      expect(screen.getByRole('group', row('۱'))).toHaveTextContent(samples.sampleB);
      rerender(history(other));
      expect(screen.queryByRole('button', retry)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      fireEvent.click(screen.getByRole('button', refresh));
      await screen.findAllByText(/رسید شبیه‌سازی بیمه‌گر نمونهٔ الف تأیید شد/);
      await act(async () => finish(receipt));
      expect(
        action.mock.calls.map(([, policy, , form]) => [policy, form.get(RENEWAL_STATUS_FIELD)]),
      ).toEqual([
        [source.id, reference],
        [source.id, 'busy'],
        [source.id, 'later'],
        [source.id, 'busy'],
        [other.id, reference],
        [other.id, otherReference],
      ]);
      expect(screen.getAllByText(/رسید شبیه‌سازی بیمه‌گر نمونهٔ الف تأیید شد/)).toHaveLength(2);
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(sessionStorage.getItem(slot)).toBe(saved);
    });

    it('stops at a CSRF refusal without confirming or exposing earlier results', async () => {
      sessionStorage.setItem(slot, JSON.stringify([reference, 'denied', 'later']));
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(submit);
      const csrf = jest
        .mocked(verifyCsrf)
        .mockReset()
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      const check = jest
        .mocked(confirmInsuranceSimulation)
        .mockReset()
        .mockResolvedValueOnce(receipt);
      render(history());
      fireEvent.click(screen.getByRole('button', refresh));
      expect(await screen.findByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
      expectStatusOnly([reference, 'denied']);
      expect(csrf).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith(
        expect.anything(),
        review.assetId,
        source.id,
        reference,
        'RENEWAL_STATUS',
      );
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    });

    it('yields to a newly pending request even if the same history returns before the reply', async () => {
      const saved = JSON.stringify([reference, otherReference]);
      sessionStorage.setItem(slot, saved);
      let finish!: (value: typeof receipt) => void;
      action.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      render(history());
      fireEvent.click(screen.getByRole('button', refresh));
      sessionStorage.setItem(pendingSlot, pending);
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(screen.queryByRole('button', refresh)).toBeNull();
      expect(screen.getByRole('button', { name: /پیگیری وضعیت شبیه‌سازی تمدید/ })).toBeVisible();
      sessionStorage.removeItem(pendingSlot);
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      await act(async () => finish(receipt));
      expectStatusOnly([reference]);
      expect(screen.getByRole('button', refresh)).toBeEnabled();
      expect(screen.queryByRole('group', row('۱'))).toBeNull();
      expect(sessionStorage.getItem(slot)).toBe(saved);
    });
  });

  async function compareRenewals(): Promise<void> {
    render(page(source.validTo, null, true));
    await openRenewalPair();
  }

  async function openRenewalPair(): Promise<void> {
    fireEvent.click(
      screen.getByRole('button', {
        name: /نمایش رسید شبیه‌سازی تمدید شمارهٔ ۲ برای بیمه‌نامهٔ test-source/,
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'مقایسه با رسید شمارهٔ ۱ برای بیمه‌نامهٔ test-source',
      }),
    );
  }

  const retryPolicy = { name: 'بررسی دوبارهٔ وضعیت نمونهٔ بیمه‌نامهٔ فعلی' };

  it.each([
    ['refused', { kind: 'REFUSED', reason: 'CSRF' }],
    ['unavailable', { ...match, issuance: 'UNAVAILABLE' }],
    ['omitted', match],
  ] as const)(
    'shows separate source issuance on a saved renewal and clears it when evidence is %s',
    async (_, next) => {
      sessionStorage.setItem(slot, reference);
      action.mockResolvedValueOnce(receipt);
      verifyPolicy
        .mockResolvedValueOnce({ ...match, issuance: 'ISSUED' })
        .mockResolvedValueOnce(next);
      render(
        <VerificationProvider>
          {recoveryView(false, 'renewal', renewalHref, sourceRefresh)}
        </VerificationProvider>,
      );
      fireEvent.click(screen.getByRole('button', reopen));
      const status = within(await screen.findByRole('group', policyStatus));
      expect(status.queryByText(issued)).toBeNull();
      expect(verifyPolicy).not.toHaveBeenCalled();
      const check = status.getByRole('button', checkPolicy);
      fireEvent.click(check);
      expect(check).toBeDisabled();
      fireEvent.click(check);
      expect(await status.findByText(match.message)).toBeVisible();
      expect(status.getByText('مدرک صدور بیمه‌نامهٔ فعلی')).toBeVisible();
      expect(status.getByText(issued)).toBeVisible();
      expect(status.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
      expect(status.queryByRole('button')).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', retryPolicy));
      expect(status.getByText('در حال بررسی مدرک صدور…')).toBeVisible();
      expect(status.queryByText(issued)).toBeNull();
      expect(await status.findByText(unavailableIssuance)).toBeVisible();
      expect(status.queryByText(issued)).toBeNull();
      if (next.kind === 'REFUSED') {
        expect(status.getByText(/صفحه را تازه کنید/)).toBeVisible();
        expect(screen.queryByRole('button', retryPolicy)).toBeNull();
        expect(status.queryByRole('button')).toBeNull();
      } else {
        expect(status.getByText(match.message)).toBeVisible();
        expect(screen.getByRole('button', retryPolicy)).toBeEnabled();
      }
      expect(verifyPolicy).toHaveBeenCalledTimes(2);
      expect(readPolicies).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledTimes(1);
      expect({ ...sessionStorage }).toEqual({ [slot]: reference });
    },
  );

  it('retries the current policy from a saved renewal pair without changing its terms', async () => {
    const saved = JSON.stringify([reference, otherReference]);
    sessionStorage.setItem(slot, saved);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(otherReceipt);
    verifyPolicy
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce({ ...match, issuance: 'REVOKED' });
    const { container } = render(page(source.validTo, null, true, 'renewal', sourceRefresh));
    await openRenewalPair();
    const table = await screen.findByRole('table', savedComparison);
    const terms = table.textContent;
    const status = within(screen.getByRole('group', policyStatus));
    expect(verifyPolicy).not.toHaveBeenCalled();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
    expect(status.getByText(unavailableIssuance)).toBeVisible();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(match.message)).toBeVisible();
    expect(status.getByText('طبق مدرک آفلاین، صدور این بیمه‌نامه لغو شده است.')).toBeVisible();
    expect(status.queryByText(issued)).toBeNull();
    expect(status.queryByRole('button')).toBeNull();
    expect(readPolicies).not.toHaveBeenCalled();
    expect(document.getElementById(source.historyAnchor)).toHaveAttribute(
      'data-unavailable',
      'false',
    );
    expect(status.getByText(/پوشش فعلی را تغییر نمی‌دهد/)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد.*پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
    ).toBeVisible();
    expect(screen.getByRole('table', savedComparison).textContent).toBe(terms);
    expect(screen.getByRole('group', savedDifferences)).toHaveTextContent(
      formatMoney('9223372036854275806'),
    );
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(saved);
    expect(container.innerHTML).not.toContain(sourceRefresh.token);
    expect(action).toHaveBeenCalledTimes(3);
    expect(verifyPolicy).toHaveBeenCalledTimes(2);
    for (const [asset, policy, token, form] of verifyPolicy.mock.calls) {
      expect([asset, policy, token, ...form.entries()]).toEqual([
        review.assetId,
        source.id,
        sourceRefresh.token,
        [CSRF_FIELD, review.csrfToken],
      ]);
    }
  });

  function pairHistory(binding: typeof policyRefresh, refresh = binding): React.ReactElement {
    return (
      <VerificationProvider>
        <HistoryReceipt
          allowPending={false}
          review={{
            assetId: binding.assetId,
            csrfToken: binding.csrfToken,
            renewalPolicyId: binding.policyId,
          }}
          recoveryKey={source.renewalRecoveryKey}
          policyNumber={source.policyNumber}
          samples={samples}
          refresh={refresh}
        />
      </VerificationProvider>
    );
  }

  it.each([{ assetId: 'AST-OTHER' }, { policyId: 'INS-OTHER' }, { csrfToken: 'another-session' }])(
    'ignores a late match recheck after the renewal scope changes by %o',
    async (change) => {
      sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
      action.mockResolvedValue(receipt);
      const next = { ...sourceRefresh, ...change };
      for (const { assetId, csrfToken } of [sourceRefresh, next]) {
        readPolicies.mockResolvedValueOnce({
          ...foundPolicies,
          policies: [
            { ...matchedPolicy, verificationRefresh: { ...policyRefresh, assetId, csrfToken } },
          ],
        });
      }
      let finish!: (value: InsuranceActions.VerificationState) => void;
      verifyPolicy.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const view = render(pairHistory(sourceRefresh));
      await openRenewalPair();
      const first = within(await screen.findByRole('group', firstPeriod));
      fireEvent.click(first.getByRole('button', policyLookup));
      const check = await first.findByRole('button', checkMatch);
      fireEvent.click(check);
      expect(check).toBeDisabled();
      view.rerender(pairHistory(next));
      expect(screen.queryByRole('button', checkMatch)).toBeNull();
      await openRenewalPair();
      const reopened = within(await screen.findByRole('group', firstPeriod));
      fireEvent.click(reopened.getByRole('button', policyLookup));
      expect(await reopened.findByRole('button', checkMatch)).toBeEnabled();
      await act(async () => finish({ ...match, issuance: 'ISSUED' }));
      expect(reopened.getByText(unavailableIssuance)).toBeVisible();
      expect(screen.queryByText(issued)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
    },
  );

  it('excludes the renewal source and foreign matches and discards a late batch on asset change', async () => {
    sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
    action.mockResolvedValue(receipt);
    const next = { ...sourceRefresh, assetId: 'AST-OTHER' };
    const targets = [receiptTarget(1), receiptTarget(2)];
    for (const scope of [sourceRefresh, next]) {
      readPolicies.mockResolvedValueOnce({
        ...foundPolicies,
        policies: [
          receiptMatch(1, scope),
          receiptMatch(2, scope),
          { ...receiptMatch(3, scope), verificationRefresh: scope },
          receiptMatch(4, { ...scope, assetId: 'AST-FOREIGN' }),
          receiptMatch(5, { ...scope, csrfToken: 'foreign-session' }),
          {
            ...receiptMatch(6, scope),
            verificationRefresh: { ...scope, ...receiptTarget(6), token: '' },
          },
        ],
      });
    }
    let finish!: (value: InsuranceActions.VerificationResults) => void;
    verifyPolicies
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    const view = render(pairHistory(sourceRefresh));
    await openRenewalPair();
    const first = within(await screen.findByRole('group', firstPeriod));
    fireEvent.click(first.getByRole('button', policyLookup));
    fireEvent.click(await first.findByRole('button', checkMatches));
    expect(verifyPolicies).toHaveBeenCalledWith(
      sourceRefresh.assetId,
      targets,
      expect.any(FormData),
    );
    expect(first.getAllByText('در حال بررسی مدرک صدور…')).toHaveLength(2);
    view.rerender(pairHistory(next));
    expect(screen.queryByRole('button', checkMatches)).toBeNull();
    await openRenewalPair();
    const reopened = within(await screen.findByRole('group', firstPeriod));
    fireEvent.click(reopened.getByRole('button', policyLookup));
    const group = await reopened.findByRole('button', checkMatches);
    expect(group).toBeEnabled();
    await act(async () =>
      finish({
        kind: 'RESULTS',
        checks: targets.map(({ policyId }) => ({
          policyId,
          state: { ...match, issuance: 'ISSUED' },
        })),
      }),
    );
    expect(reopened.queryByText(issued)).toBeNull();
    expect(reopened.getAllByText(unavailableIssuance)).toHaveLength(6);
    fireEvent.click(group);
    await waitFor(() => expect(reopened.queryByRole('button', checkMatches)).toBeNull());
    expect(reopened.getAllByText('بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید.')).toHaveLength(
      2,
    );
    expect(verifyPolicies).toHaveBeenNthCalledWith(2, next.assetId, targets, expect.any(FormData));
    expect(verifyPolicy).not.toHaveBeenCalled();
  });

  it('withholds rechecks and evidence for a foreign match or the renewal source', async () => {
    sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
    action.mockResolvedValue(receipt);
    readPolicies.mockResolvedValueOnce({
      ...foundPolicies,
      policies: [
        sourceRefresh,
        { ...policyRefresh, assetId: 'AST-OTHER' },
        { ...policyRefresh, csrfToken: 'other' },
        { ...policyRefresh, token: '' },
      ].map((verificationRefresh, index) => ({
        ...foundPolicy,
        href: '/assets/current#match-' + index,
        verificationRefresh,
      })),
    });
    render(pairHistory(sourceRefresh));
    await openRenewalPair();
    const first = within(await screen.findByRole('group', firstPeriod));
    fireEvent.click(first.getByRole('button', policyLookup));
    await first.findByRole('link', policyHistory);
    expect(first.getByText(/بیمه‌نامهٔ موردنظر را با شمارهٔ آن انتخاب کنید/)).toBeVisible();
    expect(first.queryByRole('link', { name: /ادامهٔ بررسی در پرونده/ })).toBeNull();
    expect(first.getAllByText(unavailableIssuance)).toHaveLength(4);
    expect(first.queryByText(issued)).toBeNull();
    expect(first.queryByRole('button', checkMatch)).toBeNull();
    expect(verifyPolicy).not.toHaveBeenCalled();
  });

  it.each([{ assetId: 'AST-OTHER' }, { policyId: 'INS-OTHER' }, { csrfToken: 'another-session' }])(
    'isolates identical renewal windows and drops visible and pending records when %o changes',
    async (change) => {
      sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
      action.mockResolvedValue(receipt);
      let finish!: (value: InsuranceActions.ReceiptPoliciesState) => void;
      readPolicies
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce(foundPolicies)
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      const view = render(pairHistory(sourceRefresh));
      await openRenewalPair();
      const second = within(await screen.findByRole('group', secondPeriod));
      const first = within(screen.getByRole('group', firstPeriod));
      const check = first.getByRole('button', policyLookup);
      const next = { ...sourceRefresh, ...change };
      try {
        fireEvent.click(check);
        expect(check).toBeDisabled();
        fireEvent.click(check);
        expect(readPolicies).toHaveBeenCalledTimes(1);
        fireEvent.click(second.getByRole('button', policyLookup));
        expect(await second.findByText(issued)).toBeVisible();
        expect(check).toBeDisabled();
        expect(first.queryByRole('link')).toBeNull();
        expect(within(screen.getByRole('group', policyStatus)).queryByText(issued)).toBeNull();

        view.rerender(pairHistory(next));
        expect(screen.queryByRole('table', savedComparison)).toBeNull();
        expect(screen.queryByRole('button', policyLookup)).toBeNull();
        expect(screen.queryByText(issued)).toBeNull();
        await openRenewalPair();
        await screen.findByRole('table', savedComparison);
      } finally {
        await act(async () => finish(foundPolicies));
      }
      expect(screen.queryByRole('link', policyHistory)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      const reopened = within(screen.getByRole('group', firstPeriod));
      fireEvent.click(reopened.getByRole('button', policyLookup));
      expect(await reopened.findByText(/فرم معتبر نیست/)).toBeVisible();
      expect(reopened.queryByRole('link')).toBeNull();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(
        readPolicies.mock.calls.map(([asset, policy, token, form]) => [
          asset,
          policy,
          token,
          ...form.entries(),
        ]),
      ).toEqual(
        [sourceRefresh, sourceRefresh, next].map((binding) => [
          binding.assetId,
          binding.policyId,
          receipt.policyLookup,
          [CSRF_FIELD, binding.csrfToken],
        ]),
      );
    },
  );

  it('hides verification for a saved renewal pair with an unrelated or missing binding', async () => {
    sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
    action.mockResolvedValue(receipt);
    const view = render(pairHistory(sourceRefresh));
    await openRenewalPair();
    const table = await screen.findByRole('table', savedComparison);
    expect(screen.getByRole('button', checkPolicy)).toBeVisible();
    for (const change of [
      { assetId: 'AST-OTHER' },
      { policyId: 'INS-OTHER' },
      { csrfToken: 'another-session' },
      { token: '' },
    ]) {
      view.rerender(pairHistory(sourceRefresh, { ...sourceRefresh, ...change }));
      expect(screen.queryByRole('group', policyStatus)).toBeNull();
      expect(screen.getByRole('table', savedComparison)).toBe(table);
    }
    expect(verifyPolicy).not.toHaveBeenCalled();
  });

  it('retries only the missing comparison after the saved pair receives issuance evidence', async () => {
    const saved = JSON.stringify([reference, otherReference]);
    sessionStorage.setItem(slot, saved);
    action.mockResolvedValue(receipt);
    verifyPolicy
      .mockResolvedValueOnce({
        kind: 'CHECKED',
        result: 'UNAVAILABLE',
        message: 'اطلاعات نمونه در دسترس نیست.',
        issuance: 'ISSUED',
      })
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce({ ...match, issuance: 'REVOKED' });
    render(pairHistory(sourceRefresh));
    await openRenewalPair();
    const table = await screen.findByRole('table', savedComparison);
    const status = within(screen.getByRole('group', policyStatus));
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(issued)).toBeVisible();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(status.getByText(issued)).toBeVisible();
    expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
    expect(status.getByText(issued)).toBeVisible();
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(match.message)).toBeVisible();
    expect(status.getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
    expect(screen.queryByText(issued)).toBeNull();
    expect(status.queryByRole('button')).toBeNull();
    expect(screen.getByRole('table', savedComparison)).toBe(table);
    expect(sessionStorage.getItem(slot)).toBe(saved);
    expect(verifyPolicy).toHaveBeenCalledTimes(3);
    expect(readPolicies).not.toHaveBeenCalled();
  });

  it.each([{ assetId: 'AST-OTHER' }, { policyId: 'INS-OTHER' }, { csrfToken: 'another-session' }])(
    'isolates a pending fixture retry and its issuance evidence when %o changes',
    async (change) => {
      sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
      action.mockResolvedValue(receipt);
      let finish!: (value: InsuranceActions.VerificationState) => void;
      verifyPolicy
        .mockResolvedValueOnce({
          kind: 'CHECKED',
          result: 'UNAVAILABLE',
          message: 'اطلاعات نمونه در دسترس نیست.',
          issuance: 'ISSUED',
        })
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce(match);
      const view = render(pairHistory(sourceRefresh));
      await openRenewalPair();
      const status = within(await screen.findByRole('group', policyStatus));
      fireEvent.click(status.getByRole('button', checkPolicy));
      expect(await status.findByText(issued)).toBeVisible();
      fireEvent.click(status.getByRole('button', checkPolicy));
      expect(status.getByRole('button', checkPolicy)).toBeDisabled();
      const next = { ...sourceRefresh, ...change };
      view.rerender(pairHistory(next));
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      await openRenewalPair();
      const reopened = within(await screen.findByRole('group', policyStatus));
      expect(reopened.getByRole('button', checkPolicy)).toBeEnabled();
      expect(reopened.queryByText(issued)).toBeNull();
      fireEvent.click(reopened.getByRole('button', checkPolicy));
      expect(await reopened.findByText(match.message)).toBeVisible();
      await act(async () => finish({ ...match, issuance: 'REVOKED' }));
      expect(reopened.getByText(match.message)).toBeVisible();
      expect(reopened.queryByText(/صدور این بیمه‌نامه لغو شده است/)).toBeNull();
      expect(reopened.getByText(unavailableIssuance)).toBeVisible();
      expect(reopened.queryByText(issued)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(3);
      const [asset, policy, token, form] = verifyPolicy.mock.calls[2]!;
      expect([asset, policy, token, ...form.entries()]).toEqual([
        next.assetId,
        next.policyId,
        next.token,
        [CSRF_FIELD, next.csrfToken],
      ]);
      expect(readPolicies).not.toHaveBeenCalled();
    },
  );

  it('only shows issuance for the bound renewal pair even when fixture data is missing', async () => {
    sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
    action.mockResolvedValue(receipt);
    verifyPolicy.mockResolvedValueOnce({
      kind: 'CHECKED',
      result: 'UNAVAILABLE',
      message: 'اطلاعات نمونه در دسترس نیست.',
      issuance: 'ISSUED',
    });
    const view = render(pairHistory(sourceRefresh));
    await openRenewalPair();
    const table = await screen.findByRole('table', savedComparison);
    const status = within(screen.getByRole('group', policyStatus));
    fireEvent.click(status.getByRole('button', checkPolicy));
    expect(await status.findByText(issued)).toBeVisible();
    expect(status.getByText('اطلاعات نمونه در دسترس نیست.')).toBeVisible();
    expect(status.getAllByRole('button')).toEqual([status.getByRole('button', checkPolicy)]);

    view.rerender(pairHistory(sourceRefresh, { ...sourceRefresh, policyId: 'INS-OTHER' }));
    expect(screen.queryByRole('group', policyStatus)).toBeNull();
    expect(screen.queryByText(issued)).toBeNull();
    expect(screen.getByRole('table', savedComparison)).toBe(table);
    expect(verifyPolicy).toHaveBeenCalledTimes(1);
    expect(readPolicies).not.toHaveBeenCalled();
  });

  it.each([{ policyId: 'INS-OTHER' }, { csrfToken: 'another-session' }])(
    'discards a saved renewal pair and ignores a late verification after %o changes',
    async (change) => {
      sessionStorage.setItem(slot, JSON.stringify([reference, otherReference]));
      action.mockResolvedValue(receipt);
      let finish!: (value: InsuranceActions.VerificationState) => void;
      verifyPolicy
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      const view = render(pairHistory(sourceRefresh));
      await openRenewalPair();
      await screen.findByRole('table', savedComparison);
      const check = screen.getByRole('button', checkPolicy);
      fireEvent.click(check);
      expect(check).toBeDisabled();
      fireEvent.click(check);
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      const next = { ...sourceRefresh, ...change, token: 'another-view' };
      view.rerender(pairHistory(next));
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(screen.queryByRole('group', policyStatus)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      await openRenewalPair();
      await screen.findByRole('table', savedComparison);
      await act(async () => finish({ ...match, issuance: 'ISSUED' }));
      expect(screen.queryByText(match.message)).toBeNull();
      expect(screen.queryByText(issued)).toBeNull();
      fireEvent.click(screen.getByRole('button', checkPolicy));
      expect(await screen.findByText(/صفحه را تازه کنید/)).toBeVisible();
      expect(screen.getByText(unavailableIssuance)).toBeVisible();
      expect(screen.queryByRole('button', checkPolicy)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(2);
      const [asset, policy, token, form] = verifyPolicy.mock.calls[1]!;
      expect([asset, policy, token, ...form.entries()]).toEqual([
        next.assetId,
        next.policyId,
        next.token,
        [CSRF_FIELD, next.csrfToken],
      ]);
    },
  );

  it('drops both receipt amounts if terms change during a saved renewal comparison', async () => {
    sessionStorage.setItem(slot, JSON.stringify(['first', 'second']));
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'first' });
    await compareRenewals();
    expect(
      await screen.findByRole('link', { name: 'مقایسهٔ تازهٔ پیشنهادهای تمدید' }),
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(screen.queryByRole('table', savedComparison)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
    expect(Array.from(reviewCall(2)[3].entries())).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [RENEWAL_STATUS_FIELD, 'first'],
    ]);
  });

  it('compares only renewals of the selected policy through status fields', async () => {
    sessionStorage.setItem(slot, JSON.stringify(['first', 'second']));
    sessionStorage.setItem('rasta:insurance:other:receipt', 'unrelated');
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({
        ...receipt,
        offer: { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '0' },
      });
    await compareRenewals();
    expect(await screen.findByRole('table', savedComparison)).toBeVisible();
    expect(screen.queryByRole('group', policyStatus)).toBeNull();
    const differences = within(screen.getByRole('group', savedDifferences));
    expect(
      differences.getByText('حق بیمهٔ رسید شمارهٔ ۱، ۱ ریال بیشتر از رسید شمارهٔ ۲ است.'),
    ).toBeVisible();
    expect(
      differences.getByText('فرانشیز رسید شمارهٔ ۱، ۳۵٬۰۰۰ ریال کمتر از رسید شمارهٔ ۲ است.'),
    ).toBeVisible();
    expect(screen.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
    expect(action).toHaveBeenCalledTimes(3);
    for (const [index, ref] of ['second', 'second', 'first'].entries()) {
      const [asset, policy, previous, form] = reviewCall(index);
      expect([asset, policy, previous, ...form.entries()]).toEqual([
        review.assetId,
        source.id,
        { kind: 'IDLE' },
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, ref],
      ]);
    }
  });

  it.each(['first', 'second'])(
    'retries only the scoped %s renewal status while history is unchanged',
    async (failed) => {
      sessionStorage.setItem(slot, JSON.stringify(['first', 'second']));
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(submit);
      const csrf = jest.mocked(verifyCsrf).mockReset();
      for (let i = 0; i < 4; i++) csrf.mockReturnValueOnce({ ok: true });
      const retry = { kind: 'RETRY', confirmation: failed } as const;
      const check = jest
        .mocked(confirmInsuranceSimulation)
        .mockReset()
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(failed === 'second' ? retry : receipt)
        .mockResolvedValueOnce(failed === 'first' ? retry : otherReceipt)
        .mockResolvedValueOnce(failed === 'second' ? receipt : otherReceipt);
      await compareRenewals();
      const button = await screen.findByRole('button', retryMissing);
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(screen.queryByRole('group', savedDifferences)).toBeNull();
      expect(screen.getByRole('link', renewalRecord)).toHaveAttribute('href', renewalHref);
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(document.body).toHaveTextContent(
        formatMoney(failed === 'second' ? offer.premiumMinor : receipt.offer.premiumMinor),
      );
      fireEvent.click(button);
      const table = await screen.findByRole('table', savedComparison);
      expect(screen.getByRole('link', compareAgain)).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(
        within(table)
          .getAllByRole('cell')
          .slice(0, 2)
          .map((cell) => cell.textContent),
      ).toEqual([samples.sampleB, samples.sampleA]);
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        ['second', 'second', 'first', failed].map((ref) => [
          review.assetId,
          source.id,
          ref,
          'RENEWAL_STATUS',
        ]),
      );
      expect(csrf).toHaveBeenCalledTimes(4);
      expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(['first', 'second']));
    },
  );

  it('rechecks the selected renewals after history shifts and hides both on lost access', async () => {
    sessionStorage.setItem(slot, JSON.stringify(['first', 'second']));
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    action.mockImplementation(submit);
    const check = jest.mocked(confirmInsuranceSimulation).mockReset();
    const csrf = jest.mocked(verifyCsrf).mockReset();
    const refs = ['second', 'second', 'first', 'second', 'first'];
    for (let i = 0; i < refs.length; i++) csrf.mockReturnValueOnce({ ok: true });
    check
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(undefined);
    await compareRenewals();
    expect(await screen.findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
    sessionStorage.setItem(slot, JSON.stringify(['new', 'first', 'second']));
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: 'تلاش دوباره برای مقایسهٔ رسیدهای شمارهٔ ۳ و ۲ برای بیمه‌نامهٔ test-source',
      }),
    );
    expect(await screen.findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
    expect(screen.queryByRole('table', savedComparison)).toBeNull();
    expect(screen.queryByRole('button', { name: /تلاش دوباره برای مقایسه/ })).toBeNull();
    expect(screen.queryByText(formatMoney(receipt.offer.premiumMinor))).toBeNull();
    expect(sessionStorage.getItem(slot)).toBe(JSON.stringify(['new', 'second']));
    expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
      refs.map((ref) => [review.assetId, source.id, ref, 'RENEWAL_STATUS']),
    );
  });

  it.each([
    ['2027-01-11T00:00:00.000Z', '9223372036854775807', true, '۱ ریال کمتر', 'هم‌زمان'],
    ['2027-01-10T23:30:00Z', '9223372036854775805', false, '۱ ریال بیشتر', /وقفه.*۳۰ دقیقه/],
    ['2027-01-11T00:15:00Z', '9223372036854775806', true, 'برابر است', /هم‌پوشانی.*۱۵ دقیقه/],
    [
      '2027-01-11T00:00:00.001Z',
      null,
      false,
      'محاسبهٔ تفاوت ممکن نیست',
      /هم‌پوشانی.*کمتر از یک دقیقه/,
    ],
  ] as const)(
    'compares expiry %s and premium %s without fresh offers',
    async (expiry, premium, history, change, timing) => {
      sessionStorage.setItem(slot, reference);
      action.mockResolvedValueOnce(receipt);
      render(page(expiry, premium, history));
      expect(screen.queryByRole('group', renewalComparison)).toBeNull();
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole('button', history ? { name: /نمایش رسید شبیه‌سازی تمدید/ } : reopen),
      );
      const comparison = await screen.findByRole('group', renewalComparison);
      expect(comparison).toHaveTextContent(change);
      expect(comparison).toHaveTextContent(timing);
      expect(comparison).toHaveTextContent(formatJalaliDateTime(expiry));
      if (premium === null) {
        expect(comparison).not.toHaveTextContent(/ریال|برابر است/);
      } else {
        expect(comparison).toHaveTextContent(`حق بیمهٔ فعلی ${formatMoney(premium)}`);
      }
      expect(screen.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      const [asset, policy, previous, form] = reviewCall(0);
      expect([asset, policy, previous, ...form.entries()]).toEqual([
        review.assetId,
        source.id,
        { kind: 'IDLE' },
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, reference],
      ]);
      expect({ ...sessionStorage }).toEqual({ [slot]: reference });
    },
  );
});

describe('saved new-sale simulation in policy history', () => {
  const scope = { ...review, tokens: {}, renewalPolicyId: null, recoveryKey: 'new-sale' };
  const outage = { kind: 'UNAVAILABLE', status: 503, correlationId: 'test-outage' } as const;
  const slot = 'rasta:insurance:new-sale';
  const saved = slot + ':receipt';
  const reference = 'opaque-history-status';
  const receipt = {
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: preview.offers.sampleB,
  } as const;
  const show = { name: 'نمایش رسید شبیه‌سازی خرید بیمهٔ جدید' };
  const saveSale = { name: 'ذخیرهٔ شناسهٔ خرید بیمهٔ جدید در این زبانه' };
  const savedSaleMessage = 'شناسهٔ خرید آزمایشی بیمهٔ جدید در این زبانه ذخیره شد.';
  const track = { name: 'پیگیری وضعیت شبیه‌سازی خرید بیمهٔ جدید' };
  const saleLimits = { name: 'مقایسهٔ رسید خرید بیمهٔ جدید با سقف‌ها' };
  const freshSale = { name: 'مقایسهٔ تازهٔ پیشنهادهای خرید بیمهٔ جدید' };
  const earlierWindow = {
    ...coverageWindow,
    validFrom: '2027-01-10T00:00:00Z',
    validTo: '2028-01-10T00:00:00Z',
  };
  const history = () => within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
  const page = (
    quotes: InsuranceQuoteRead = { ...outage, review: scope },
    context = 'org-a',
    assetId = scope.assetId,
    requireSelection = true,
  ) => (
    <AssetRecords
      now={new Date('2027-01-10T08:00:00Z')}
      inspections={{ kind: 'OK', data: [] }}
      policies={{ kind: 'OK', data: [] }}
      quoteLinks={{ assetId, context, requireSelection }}
      quotes={quotes}
    />
  );

  beforeEach(() => {
    sessionStorage.setItem(saved, reference);
  });

  function reopenComparison(quotes: InsuranceQuoteRead): React.ReactElement {
    const link = history().getByRole<HTMLAnchorElement>('link', freshSale);
    const follow = jest.fn();
    document.addEventListener(
      'click',
      (event) => {
        if (!event.defaultPrevented) follow();
        event.preventDefault();
      },
      { once: true },
    );
    fireEvent.click(link);
    expect(follow).toHaveBeenCalledTimes(1);
    const url = new URL(link.href);
    expect(url.pathname).toBe('/assets/' + scope.assetId);
    expect(url.hash).toBe('#insurance-quotes');
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual({ ctx: 'org-a', recompare: expect.any(String) });
    const target = insuranceComparisonTarget({ kind: 'valid', params }, { kind: 'OK', data: [] });
    expect(target).toEqual({ renewal: undefined, requireSelection: true });
    return page(quotes, params.ctx, scope.assetId, target?.requireSelection);
  }

  describe('lost new-sale receipt with empty history', () => {
    const lookup = { name: 'پیگیری خرید بیمهٔ جدید بدون رسید' };
    const heading = { name: 'رسید شبیه‌سازی ' + samples.sampleB };
    const recovery = jest.mocked(submitNewSaleRecovery);

    beforeEach(() => {
      sessionStorage.removeItem(saved);
    });

    function expectNoReceipt(): void {
      expect(history().queryByRole('heading', heading)).toBeNull();
      expect(history().queryByText(/ریال/)).toBeNull();
      expect(history().queryByRole('button', saveSale)).toBeNull();
      expect(history().queryByRole('button', policyLookup)).toBeNull();
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
    }

    it('inspects an overlap before returning to fresh quotes and withdraws it on an unverified retry', async () => {
      recovery.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ kind: 'UNVERIFIED' });
      render(
        <AssetRecords
          now={new Date('2027-01-10T08:00:00Z')}
          inspections={{ kind: 'OK', data: [] }}
          policies={{
            kind: 'OK',
            data: [{ ...existingSalePolicy, historyAnchor: 'policy-other' }],
          }}
          quoteLinks={{ assetId: scope.assetId, context: 'org-a', requireSelection: true }}
          quotes={{ ...outage, review: scope }}
        />,
      );
      fireEvent.click(history().getByRole('button', lookup));
      const link = within(await history().findByRole('list', recoveredOverlaps)).getByRole('link');
      expect(link).toHaveAttribute('href', overlapHref);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      fireEvent.click(link);
      expect(history().getByRole('heading', heading)).toBeVisible();
      expect(history().getByRole('link', freshSale)).toBeVisible();
      expect(history().getByText(/هیچ پرداختی انجام نشد/)).toBeVisible();
      fireEvent.click(history().getByRole('button', lookup));
      expect(history().queryByRole('list', recoveredOverlaps)).toBeNull();
      expect(await history().findByText(/درخواست یکتایی برای این دارایی تأیید نشد/)).toBeVisible();
      expect(history().queryByRole('list', recoveredOverlaps)).toBeNull();
      expect(history().queryByRole('heading', heading)).toBeNull();
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(recovery).toHaveBeenCalledTimes(2);
      expect(action).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it('returns explicitly from a recovered simulation to an unselected fresh comparison', async () => {
      recovery.mockResolvedValueOnce(receipt);
      const view = render(page());
      expect(history().queryByRole('button', show)).toBeNull();
      expectNoReceipt();
      fireEvent.click(history().getByRole('button', lookup));
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(
        history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(sessionStorage).toHaveLength(0);
      const reopened = reopenComparison({
        kind: 'OK',
        data: currentOffers.quote,
        review: { ...scope, tokens: currentOffers.tokens },
      });
      view.unmount();
      render(reopened);
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      expect(screen.getByRole('button', reviewSecond)).toBeEnabled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(
        recovery.mock.calls.map(([asset, key, form]) => [asset, key, ...form.entries()]),
      ).toEqual([[scope.assetId, scope.recoveryKey, [CSRF_FIELD, scope.csrfToken]]]);
      expect(action).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(sessionStorage).toHaveLength(0);
    });

    it.each([
      [{ kind: 'REFUSED', reason: 'CSRF' }, /فرم معتبر نیست/],
      [{ kind: 'UNVERIFIED' }, /درخواست یکتایی برای این دارایی تأیید نشد/],
      [{ kind: 'UNAVAILABLE' }, /پیگیری فعلاً ممکن نیست/],
    ] as const)(
      'withdraws the recovered receipt and return link on retry ending in %j',
      async (result, message) => {
        recovery.mockResolvedValueOnce(receipt).mockResolvedValueOnce(result);
        render(page());
        fireEvent.click(history().getByRole('button', lookup));
        expect(await history().findByRole('link', freshSale)).toBeVisible();
        expect(history().queryByRole('button', saveSale)).toBeNull();
        fireEvent.click(history().getByRole('button', lookup));
        expectNoReceipt();
        expect(await history().findByText(message)).toBeVisible();
        expectNoReceipt();
        expect(recovery).toHaveBeenCalledTimes(2);
        expect(action).not.toHaveBeenCalled();
        expect(refreshOffers).not.toHaveBeenCalled();
        expect(sessionStorage).toHaveLength(0);
      },
    );

    it('keeps recovery read-only without an eligible comparison or after a scope change', async () => {
      recovery.mockResolvedValueOnce(receipt);
      const view = render(page({ ...outage, status: 422, review: scope }));
      fireEvent.click(history().getByRole('button', lookup));
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(history().queryByRole('link', freshSale)).toBeNull();
      view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-owner' } }, 'org-b'));
      expectNoReceipt();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(action).not.toHaveBeenCalled();
    });

    it('blocks the return if a new sale becomes pending before the click', async () => {
      recovery.mockResolvedValueOnce(receipt);
      render(page());
      fireEvent.click(history().getByRole('button', lookup));
      const link = await history().findByRole('link', freshSale);
      sessionStorage.setItem(slot, pendingSale);
      expect(fireEvent.click(link)).toBe(false);
      expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale });
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(action).not.toHaveBeenCalled();
    });
  });

  describe('known new-sale reference missing from history', () => {
    const missing = 'opaque-missing.sale';
    const enter = { name: 'پیگیری رسید خرید بیمهٔ جدید با شناسه' };
    const field = 'شناسهٔ پیگیری خرید بیمهٔ جدید';
    const lookup = { name: 'بررسی وضعیت رسید' };
    const compare = {
      name: `مقایسهٔ انتخاب رسید بازیابی‌شده (${samples.sampleB}) با پیشنهادهای تازه`,
    };
    const heading = { name: 'رسید شبیه‌سازی ' + samples.sampleB };
    const check = jest.mocked(confirmInsuranceSimulation);
    const csrf = jest.mocked(verifyCsrf);

    beforeEach(() => {
      action.mockImplementation(
        jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
      );
      check.mockReset();
      csrf.mockReset();
      jest.mocked(reviewInsuranceQuote).mockClear();
    });

    function submitReference(value: string): void {
      fireEvent.change(history().getByLabelText(field), { target: { value } });
      fireEvent.click(history().getByRole('button', lookup));
    }

    function expectOnlyStatus(...references: string[]): void {
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        references.map((ref) => [
          scope.assetId,
          null,
          { kind: 'IDLE' },
          [CSRF_FIELD, scope.csrfToken],
          [NEW_SALE_STATUS_FIELD, ref],
        ]),
      );
      expect(csrf).toHaveBeenCalledTimes(references.length);
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      expect(submitNewSaleRecovery).not.toHaveBeenCalled();
      expect(submitRenewalRecovery).not.toHaveBeenCalled();
      expect(readPolicies).not.toHaveBeenCalled();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', confirm)).toBeNull();
    }

    function expectNoReceiptEvidence(): void {
      expect(screen.queryByText(/ریال|^رسید شبیه‌سازی|هیچ پرداختی انجام نشد|صادر شده/)).toBeNull();
      expect(history().queryByRole('button', saveSale)).toBeNull();
      expect(screen.queryByRole('button', policyLookup)).toBeNull();
      expect(history().queryByRole('button', compare)).toBeNull();
      expect(history().getByRole('button', lookup)).toBeEnabled();
    }

    function expectUnverified(): void {
      expectNoReceiptEvidence();
      expect(history().queryByRole('link', freshSale)).toBeNull();
    }

    function readSavedSale(): void {
      fireEvent.click(history().getByRole('button', enter));
      fireEvent.click(history().getByRole('checkbox', { name: /فقط رسید ذخیره‌شده/ }));
      submitReference(missing);
    }

    it('reads the exact saved sale without a status lookup or changing history', async () => {
      const read = jest.mocked(submitReviewedNewSaleRecovery).mockResolvedValueOnce(receipt);
      const { container } = render(page());
      readSavedSale();
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(read).toHaveBeenCalledWith(
        scope.assetId,
        scope.recoveryKey,
        missing,
        expect.any(FormData),
        'SAVED',
      );
      expect(Array.from(read.mock.calls[0]![3].entries())).toEqual([[CSRF_FIELD, scope.csrfToken]]);
      expect(container.innerHTML).not.toContain(missing);
      expect(container).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expect(check).not.toHaveBeenCalled();
      expectOnlyStatus();
    });

    it.each([
      ['UNVERIFIED', /رسید ذخیره‌شده برای این شناسه تأیید نشد/],
      ['EXPIRED', /مهلت نمایش این رسید خرید بیمه پایان یافته است/],
      ['DENIED', /اجازهٔ پیگیری این درخواست خرید بیمه را ندارید/],
      ['TERMS_CHANGED', /شرایط پیشنهاد تغییر کرده است/],
    ] as const)('keeps %s distinct without falling back to another sale', async (kind, message) => {
      jest.mocked(submitReviewedNewSaleRecovery).mockResolvedValueOnce({ kind });
      render(page());
      readSavedSale();
      expect(await history().findByText(message)).toBeVisible();
      expectNoReceiptEvidence();
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expect(check).not.toHaveBeenCalled();
      expectOnlyStatus();
    });

    describe('comparing recovered new-sale receipts', () => {
      const recovered = {
        ...receipt,
        offer: { ...receipt.offer, premiumMinor: '9223372036854775806' },
      };
      const stored = {
        ...receipt,
        sample: 'sampleA',
        policyLookup: 'saved-lookup',
        offer: { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '0' },
      } as const;

      function statuses(
        ...results: Awaited<ReturnType<typeof confirmInsuranceSimulation>>[]
      ): void {
        for (const result of results) {
          csrf.mockReturnValueOnce({ ok: true });
          check.mockResolvedValueOnce(result);
        }
      }

      async function recoverFirst(): Promise<void> {
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        expect(await history().findByRole('heading', heading)).toBeVisible();
        expectOnlyStatus(missing);
      }

      async function startComparison(number = '۱'): Promise<void> {
        await recoverFirst();
        fireEvent.click(history().getByRole('button', { name: 'مقایسه با رسید شمارهٔ ' + number }));
      }

      function expectReads(...refs: string[]): void {
        expectOnlyStatus(...refs);
        expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
          refs.map((ref) => [scope.assetId, null, ref, 'NEW_SALE_STATUS']),
        );
        expect(document.body.innerHTML).not.toContain(missing);
        expect(localStorage).toHaveLength(0);
      }

      it('saves only the verified sale reference on request and rechecks both receipts after navigation', async () => {
        statuses(receipt, receipt, recovered, stored);
        const view = render(page());
        await recoverFirst();
        const save = history().getByRole('button', saveSale);
        expect(save).toHaveAttribute('type', 'button');
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
        fireEvent.click(save);
        expect(await history().findByText(savedSaleMessage)).toBeVisible();
        expect(history().queryByRole('button', saveSale)).toBeNull();
        const updated = { [saved]: JSON.stringify([missing, reference]) };
        expect({ ...sessionStorage }).toEqual(updated);
        expectReads(missing);

        view.unmount();
        render(page());
        expect(history().queryByText(savedSaleMessage)).toBeNull();
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expectReads(missing);
        await compareSaved();
        const table = within(await history().findByRole('table', savedComparison));
        expect(table.getByText(formatMoney(recovered.offer.premiumMinor))).toBeVisible();
        expect(table.getByText(formatMoney(stored.offer.premiumMinor))).toBeVisible();
        expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
        expect({ ...sessionStorage }).toEqual(updated);
        expectReads(missing, missing, missing, reference);
      });

      it('starts empty history with one sale and rejects a duplicate without another lookup', async () => {
        sessionStorage.removeItem(saved);
        statuses(receipt);
        render(page());
        await recoverFirst();
        fireEvent.click(history().getByRole('button', saveSale));
        expect(await history().findByText(savedSaleMessage)).toBeVisible();
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        expect(await history().findByText(/شناسهٔ خرید دیگری را وارد کنید/)).toBeVisible();
        expectUnverified();
        expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify([missing]) });
        expectReads(missing);
      });

      it('withdraws the verified sale and save control on a different asset', async () => {
        statuses(receipt);
        const view = render(page());
        await recoverFirst();
        const save = history().getByRole('button', saveSale);
        view.rerender(page({ ...outage, review: scope }, 'org-a', 'AST-OTHER'));
        expect(history().queryByRole('button', saveSale)).toBeNull();
        expect(history().queryByRole('heading', heading)).toBeNull();
        fireEvent.click(save);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
        expectReads(missing);
      });

      it('isolates a retained sale when switching organizations on the same asset', async () => {
        sessionStorage.removeItem(saved);
        statuses(receipt);
        const view = render(page());
        await recoverFirst();
        fireEvent.click(history().getByRole('button', saveSale));
        expect(await history().findByText(savedSaleMessage)).toBeVisible();
        view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
        expect(history().queryByRole('button', show)).toBeNull();
        expect(history().queryByRole('button', saveSale)).toBeNull();
        expect(history().queryByText(savedSaleMessage)).toBeNull();
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect(history().getByRole('button', enter)).toBeEnabled();
        view.rerender(page());
        expect(history().getByRole('button', show)).toBeEnabled();
        expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify([missing]) });
        expectReads(missing);
      });

      it('never retains a signed sale confirmation accepted for a status check', async () => {
        const confirmation = 'dispatch.' + 'x'.repeat(43);
        statuses(receipt);
        render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(confirmation);
        expect(await history().findByRole('heading', heading)).toBeVisible();
        expect(history().queryByRole('button', saveSale)).toBeNull();
        expect(document.body.innerHTML).not.toContain(confirmation);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
        expectReads(confirmation);
      });

      it.each(['cannot read', 'throws', 'ignores write'])(
        'allows a local retry when sale storage %s',
        async (failure) => {
          statuses(receipt);
          render(page());
          await recoverFirst();
          const save = history().getByRole('button', saveSale);
          const storage =
            failure === 'cannot read'
              ? jest.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
                  throw new Error('read error ' + missing);
                })
              : jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
                  if (failure === 'throws') throw new Error('storage error ' + missing);
                });
          try {
            fireEvent.click(save);
            expect(
              history().getByText(/ذخیرهٔ شناسهٔ خرید بیمهٔ جدید در این زبانه تأیید نشد/),
            ).toBeVisible();
            expect(history().queryByText(savedSaleMessage)).toBeNull();
            expect(history().getByRole('heading', heading)).toBeVisible();
            expect({ ...sessionStorage }).toEqual({ [saved]: reference });
            expectReads(missing);
          } finally {
            storage.mockRestore();
          }
          fireEvent.click(save);
          expect(await history().findByText(savedSaleMessage)).toBeVisible();
          expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify([missing, reference]) });
          expectReads(missing);
        },
      );

      it.each([
        [saved, JSON.stringify([missing, reference])],
        [slot, 'pending-sale'],
        [saved, JSON.stringify([reference, null])],
      ] as const)(
        'leaves duplicate, pending or malformed sale history intact (case %#)',
        async (key, value) => {
          statuses(receipt);
          render(page());
          await recoverFirst();
          const save = history().getByRole('button', saveSale);
          sessionStorage.setItem(key, value);
          const original = { ...sessionStorage };
          fireEvent.click(save);
          expect(history().queryByText(savedSaleMessage)).toBeNull();
          expect({ ...sessionStorage }).toEqual(original);
          expectReads(missing);
        },
      );

      it('never evicts a saved sale automatically to retain a recovered one', async () => {
        const full = JSON.stringify(Array.from({ length: 10 }, (_, index) => 'sale-' + index));
        sessionStorage.setItem(saved, full);
        statuses(receipt);
        render(page());
        await recoverFirst();
        expect(history().getByText(/فهرست رسیدهای خرید بیمهٔ جدید این زبانه پر است/)).toBeVisible();
        expect(history().queryByRole('button', saveSale)).toBeNull();
        expect({ ...sessionStorage }).toEqual({ [saved]: full });
        expectReads(missing);
      });

      describe('full new-sale history replacement', () => {
        const references = Array.from({ length: 10 }, (_, index) => 'opaque-saved-sale-' + index);
        const full = JSON.stringify(references);
        const afterReplacement = JSON.stringify([
          missing,
          ...references.slice(0, 3),
          ...references.slice(4),
        ]);
        const picker = { name: 'رسید خرید بیمهٔ جدید برای جایگزینی' };
        const replaceFourth = { name: 'تأیید جایگزینی رسید شمارهٔ ۴' };

        async function recoverAtCapacity(): Promise<ReturnType<typeof render>> {
          sessionStorage.setItem(saved, full);
          statuses(receipt);
          const view = render(page());
          await recoverFirst();
          return view;
        }

        function chooseFourth(): HTMLElement {
          fireEvent.change(history().getByRole('combobox', picker), { target: { value: '4' } });
          return history().getByRole('button', replaceFourth);
        }

        it('offers only receipt numbers and cancels without losing the recovered sale', async () => {
          const { container } = await recoverAtCapacity();
          const select = history().getByRole('combobox', picker);
          expect(select).toHaveValue('');
          expect(within(select).getAllByRole('option')).toHaveLength(11);
          expect(history().queryByRole('button', { name: /^تأیید جایگزینی/ })).toBeNull();
          expect(chooseFourth()).toHaveAttribute('type', 'button');
          expect(sessionStorage.getItem(saved)).toBe(full);
          for (const ref of references) expect(container.innerHTML).not.toContain(ref);
          const cancel = history().getByRole('button', { name: 'انصراف از جایگزینی' });
          expect(cancel).toHaveAttribute('type', 'button');
          fireEvent.click(cancel);
          expect(select).toHaveFocus();
          expect(select).toHaveValue('');
          expect(history().queryByRole('button', replaceFourth)).toBeNull();
          expect(history().queryByText(savedSaleMessage)).toBeNull();
          expect(history().getByRole('heading', heading)).toBeVisible();
          expect({ ...sessionStorage }).toEqual({ [saved]: full });
          expectReads(missing);
        });

        it('replaces only the final choice and rechecks the simulated sale after reload', async () => {
          const renewalSlot = 'rasta:insurance:renewal-scope:receipt';
          sessionStorage.setItem(renewalSlot, full);
          const view = await recoverAtCapacity();
          fireEvent.change(history().getByRole('combobox', picker), { target: { value: '10' } });
          expect(
            history().getByRole('button', { name: 'تأیید جایگزینی رسید شمارهٔ ۱۰' }),
          ).toBeVisible();
          const replace = chooseFourth();
          expect(sessionStorage.getItem(saved)).toBe(full);
          fireEvent.click(replace);
          expect(await history().findByText(savedSaleMessage)).toBeVisible();
          expect(history().queryByRole('combobox', picker)).toBeNull();
          const updated = { [saved]: afterReplacement, [renewalSlot]: full };
          expect({ ...sessionStorage }).toEqual(updated);
          expectReads(missing);

          view.unmount();
          statuses(recovered);
          render(page());
          expect(history().queryByText(savedSaleMessage)).toBeNull();
          expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
          expectReads(missing);
          fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۱' }));
          expect(await history().findByText(heading.name)).toBeVisible();
          expect(
            history().getByText('حق بیمهٔ نمونه ' + formatMoney(recovered.offer.premiumMinor)),
          ).toBeVisible();
          expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
          expect({ ...sessionStorage }).toEqual(updated);
          expectReads(missing, missing);
        });

        it('never offers to replace a reference with a signed confirmation', async () => {
          const confirmation = 'dispatch.' + 'x'.repeat(43);
          sessionStorage.setItem(saved, full);
          statuses(receipt);
          render(page());
          fireEvent.click(history().getByRole('button', enter));
          submitReference(confirmation);
          expect(await history().findByRole('heading', heading)).toBeVisible();
          expect(history().queryByRole('combobox', picker)).toBeNull();
          expect(document.body.innerHTML).not.toContain(confirmation);
          expect({ ...sessionStorage }).toEqual({ [saved]: full });
          expectReads(confirmation);
        });

        it('keeps recovery read-only while a different sale is unresolved', async () => {
          sessionStorage.setItem(saved, full);
          sessionStorage.setItem(slot, pendingSale);
          csrf.mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
          check.mockRejectedValueOnce(new Error('status timeout')).mockResolvedValueOnce(receipt);
          render(page());
          fireEvent.click(history().getByRole('button', track));
          fireEvent.click(await history().findByText(enter.name));
          expect(await history().findByLabelText(field)).toBeVisible();
          submitReference(missing);
          expect(await history().findByRole('heading', heading)).toBeVisible();
          expect(history().queryByRole('combobox', picker)).toBeNull();
          expect(history().queryByRole('button', saveSale)).toBeNull();
          expect({ ...sessionStorage }).toEqual({ [saved]: full, [slot]: pendingSale });
          expectReads(pendingSale, missing);
        });

        it.each([
          [slot, 'opaque-saved-sale-3'],
          [slot, missing],
          [slot, 'another-pending-sale'],
          [saved, JSON.stringify([...references].reverse())],
          [saved, JSON.stringify([...references, null])],
        ] as const)(
          'rejects a pending sale or changed list at confirmation (case %#)',
          async (key, value) => {
            await recoverAtCapacity();
            const replace = chooseFourth();
            sessionStorage.setItem(key, value);
            const original = { ...sessionStorage };
            const write = jest.spyOn(Storage.prototype, 'setItem');
            try {
              fireEvent.click(replace);
              expect(write).not.toHaveBeenCalled();
              expect(history().queryByText(savedSaleMessage)).toBeNull();
              expect({ ...sessionStorage }).toEqual(original);
              expectReads(missing);
            } finally {
              write.mockRestore();
            }
          },
        );

        it('allows a local retry only after reporting an unverified write', async () => {
          await recoverAtCapacity();
          const replace = chooseFourth();
          const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {});
          try {
            fireEvent.click(replace);
            expect(history().getByText(/جایگزینی تأیید نشد/)).toBeVisible();
            expect(history().queryByText(savedSaleMessage)).toBeNull();
            expect({ ...sessionStorage }).toEqual({ [saved]: full });
            expectReads(missing);
          } finally {
            write.mockRestore();
          }
          fireEvent.click(replace);
          expect(await history().findByText(savedSaleMessage)).toBeVisible();
          expect({ ...sessionStorage }).toEqual({ [saved]: afterReplacement });
          expectReads(missing);
        });

        it('drops the choice across tenants even with identical saved lists on the same asset', async () => {
          const other = 'rasta:insurance:other-org:receipt';
          sessionStorage.setItem(other, full);
          const view = await recoverAtCapacity();
          const replace = chooseFourth();
          view.rerender(
            page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'),
          );
          expect(history().queryByRole('combobox', picker)).toBeNull();
          expect(history().queryByRole('button', replaceFourth)).toBeNull();
          expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
          fireEvent.click(replace);
          view.rerender(page());
          expect(history().queryByRole('combobox', picker)).toBeNull();
          expect(history().queryByText(savedSaleMessage)).toBeNull();
          expect({ ...sessionStorage }).toEqual({ [saved]: full, [other]: full });
          expectReads(missing);
        });
      });

      it('reopens a fresh sale comparison on the same asset with separate selection, review and confirmation', async () => {
        statuses(receipt);
        const view = render(page());
        expect(history().queryByRole('link', freshSale)).toBeNull();
        await recoverFirst();
        const reopened = reopenComparison({
          kind: 'OK',
          data: currentOffers.quote,
          review: { ...scope, tokens: currentOffers.tokens },
        });
        view.unmount();
        render(reopened);
        expect(screen.queryByRole('radio', { checked: true })).toBeNull();
        expect(screen.queryByRole('button', reviewSecond)).toBeNull();
        expectReads(missing);
        fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
        expect(screen.queryByRole('button', confirm)).toBeNull();
        csrf.mockReturnValueOnce({ ok: true });
        jest
          .mocked(reviewInsuranceQuote)
          .mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
        fireEvent.click(screen.getByRole('button', reviewSecond));
        expect(await screen.findByRole('button', confirm)).toBeEnabled();
        expect([...reviewCall(1)[3]]).toEqual([
          [CSRF_FIELD, scope.csrfToken],
          [BASELINE_FIELD, currentOffers.tokens.sampleB],
        ]);
        expect(check).toHaveBeenCalledTimes(1);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it.each([{ ...outage, status: 401 }, { kind: 'FORBIDDEN' }] as const)(
        'withholds the receipt and sale actions when access expires on reopening (%o)',
        async (denied) => {
          statuses(receipt);
          const view = render(page());
          await recoverFirst();
          view.rerender(reopenComparison(denied));
          expect(history().queryByRole('link', freshSale)).toBeNull();
          expect(history().queryByRole('button', enter)).toBeNull();
          expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
          expect(screen.queryByRole('radio')).toBeNull();
          expectReads(missing);
        },
      );

      it('blocks stale navigation on a pending sale and drops it across organizations', async () => {
        statuses(receipt);
        const view = render(page());
        await recoverFirst();
        const link = history().getByRole('link', freshSale);
        sessionStorage.setItem(slot, pendingSale);
        expect(fireEvent.click(link)).toBe(false);
        view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
        expect(history().queryByRole('link', freshSale)).toBeNull();
        expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale, [saved]: reference });
        expectReads(missing);
      });

      it('keeps unavailable quotes read-only when reopening a recovered sale', async () => {
        statuses(receipt);
        const unavailable = { status: 'UNAVAILABLE' } as const;
        const view = render(
          page({
            kind: 'OK',
            data: {
              ...currentOffers.quote,
              offers: { sampleA: unavailable, sampleB: unavailable },
            },
            review: scope,
          }),
        );
        await recoverFirst();
        expect(history().queryByRole('button', compare)).toBeNull();
        const reopened = reopenComparison({ ...outage, review: scope });
        view.unmount();
        render(reopened);
        expect(history().queryByRole('link', freshSale)).toBeNull();
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.queryByRole('button', reviewSecond)).toBeNull();
        expectReads(missing);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      describe('two references outside saved history', () => {
        const second = 'opaque-other.sale';
        const secondField = 'شناسهٔ پیگیری رسید دوم خرید بیمهٔ جدید';
        const firstLabel = 'رسید بازیابی‌شدهٔ اول';
        const secondLabel = 'رسید بازیابی‌شدهٔ دوم';
        const firstChoice = {
          name: `مقایسهٔ انتخاب ${firstLabel} (${samples.sampleB}) با پیشنهادهای تازه`,
        };
        const secondChoice = {
          name: `مقایسهٔ انتخاب ${secondLabel} (${samples.sampleA}) با پیشنهادهای تازه`,
        };
        const compareSecond = { name: 'مقایسه با رسید دوم' };

        beforeEach(() => {
          sessionStorage.removeItem(saved);
        });

        function submitSecond(value = second): void {
          fireEvent.change(history().getByLabelText(secondField), { target: { value } });
          fireEvent.click(history().getByRole('button', compareSecond));
        }

        function expectPrivateReads(...refs: string[]): void {
          expectReads(...refs);
          expect(document.body.innerHTML).not.toContain(second);
          expect(sessionStorage).toHaveLength(0);
        }

        function expectNoTerms(): void {
          expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
          expect(history().queryByRole('table', savedComparison)).toBeNull();
          expect(history().queryByRole('group', savedDifferences)).toBeNull();
          expect(history().queryByRole('button', policyLookup)).toBeNull();
          expect(history().queryAllByRole('button', { name: /مقایسهٔ انتخاب رسید/ })).toHaveLength(
            0,
          );
        }

        it('requires fresh selection, review and explicit confirmation after comparing two recovered sales', async () => {
          statuses(receipt, recovered, stored);
          render(refreshed(preview.offers.sampleB));
          await recoverFirst();
          submitSecond();
          expect(await history().findByRole('table', savedComparison)).toBeVisible();
          expect(history().getByRole('button', secondChoice)).toBeEnabled();
          expectPrivateReads(missing, missing, second);

          refreshOffers.mockResolvedValueOnce(currentOffers);
          fireEvent.click(history().getByRole('button', firstChoice));
          const select = await screen.findByRole('button', selectFreshSecond);
          expect(
            refreshOffers.mock.calls.map(([asset, policy, key, form]) => [
              asset,
              policy,
              key,
              ...form,
            ]),
          ).toEqual([[scope.assetId, null, scope.recoveryKey, [CSRF_FIELD, scope.csrfToken]]]);
          const prior = screen.getByRole('region', previousComparison);
          expect(prior).toHaveFocus();
          expect(prior).toHaveTextContent('انتخاب ' + firstLabel);
          expect(prior).toHaveTextContent(formatMoney(recovered.offer.premiumMinor));
          expect(prior).toHaveTextContent(formatMoney(changedOffer.premiumMinor));
          expect(prior).toHaveTextContent('مبالغ پیشنهاد تازه با رسید تفاوت دارند');
          expect(screen.queryByRole('radio', { checked: true })).toBeNull();
          expect(screen.queryByRole('button', reviewSecond)).toBeNull();
          fireEvent.click(select);
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expect(action).toHaveBeenCalledTimes(3);

          csrf.mockReturnValueOnce({ ok: true });
          jest
            .mocked(reviewInsuranceQuote)
            .mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
          fireEvent.click(screen.getByRole('button', reviewSecond));
          const explicit = await screen.findByRole('button', confirm);
          expect([...reviewCall(3)[3]]).toEqual([
            [CSRF_FIELD, scope.csrfToken],
            [BASELINE_FIELD, currentOffers.tokens.sampleB],
          ]);
          expect(check).toHaveBeenCalledTimes(3);
          expect(sessionStorage).toHaveLength(0);
          csrf.mockReturnValueOnce({ ok: true });
          check.mockResolvedValueOnce({ ...receipt, offer: changedOffer });
          fireEvent.click(explicit);
          const sale = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی بیمه' }));
          expect(await sale.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
          expect(
            sale.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
          ).toBeVisible();
          expect([...reviewCall(4)[3]]).toEqual([
            [CSRF_FIELD, scope.csrfToken],
            [SUBMISSION_FIELD, freshSecond.confirmation],
          ]);
          expect(check.mock.calls.slice(3).map(([, ...args]) => args)).toEqual([
            [scope.assetId, null, freshSecond.confirmation, 'CONFIRM'],
          ]);
          expect({ ...sessionStorage }).toEqual({
            [saved]: JSON.stringify([freshSecond.recoveryReference]),
          });
          expect(localStorage).toHaveLength(0);
          expect(document.body.innerHTML).not.toContain(missing);
          expect(document.body.innerHTML).not.toContain(second);
          expect(screen.queryByRole('button', confirm)).toBeNull();
        });

        it('offers only the verified second sale after a partial read and blocks changed review terms', async () => {
          statuses(receipt, { kind: 'RETRY', confirmation: missing }, stored);
          const view = render(refreshed(preview.offers.sampleB));
          await recoverFirst();
          submitSecond();
          expect(
            await history().findByRole('button', {
              name: 'تلاش دوباره برای بررسی ' + firstLabel,
            }),
          ).toBeEnabled();
          expect(history().queryByRole('button', firstChoice)).toBeNull();
          expectPrivateReads(missing, missing, second);
          refreshOffers.mockResolvedValueOnce(currentOffers);
          fireEvent.click(history().getByRole('button', secondChoice));
          const select = await screen.findByRole('button', {
            name: `انتخاب پیشنهاد تازهٔ ${samples.sampleA} برای بررسی`,
          });
          const prior = screen.getByRole('region', previousComparison);
          expect(prior).toHaveTextContent('انتخاب ' + secondLabel);
          expect(prior).toHaveTextContent(formatMoney(stored.offer.premiumMinor));
          expect(prior).toHaveTextContent(formatMoney(offer.premiumMinor));
          expect(screen.queryByRole('radio', { checked: true })).toBeNull();
          fireEvent.click(select);
          csrf.mockReturnValueOnce({ ok: true });
          jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
            ...freshSecond,
            sample: 'sampleA',
            offer: changedOffer,
            confirmation: 'fresh-a',
            recoveryReference: 'status-a',
          });
          fireEvent.click(screen.getByRole('button', { name: `بررسی پیشنهاد ${samples.sampleA}` }));
          expect(
            await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/),
          ).toBeVisible();
          expect([...reviewCall(3)[3]]).toEqual([
            [CSRF_FIELD, scope.csrfToken],
            [BASELINE_FIELD, currentOffers.tokens.sampleA],
          ]);
          expect(screen.queryByRole('button', confirm)).toBeNull();
          expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
          expect(check).toHaveBeenCalledTimes(3);
          expect(sessionStorage).toHaveLength(0);
        });

        it('rechecks both new-sale statuses and compares exact premiums with empty history', async () => {
          statuses(receipt, recovered, stored);
          render(page());
          await recoverFirst();
          const input = history().getByLabelText(secondField);
          expect(input).toHaveAttribute('type', 'password');
          expect(input).toHaveAttribute('autocomplete', 'off');
          expect(input).toHaveAttribute('dir', 'ltr');
          expect(input).not.toHaveAttribute('name');
          submitSecond();
          const table = within(await history().findByRole('table', savedComparison));
          expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
            'مورد',
            firstLabel,
            secondLabel,
          ]);
          expect(table.getByText(formatMoney(recovered.offer.premiumMinor))).toBeVisible();
          expect(table.getByText(formatMoney(stored.offer.premiumMinor))).toBeVisible();
          expect(history().getByRole('group', savedDifferences)).toHaveTextContent(
            'حق بیمهٔ رسید بازیابی‌شدهٔ دوم، ۱ ریال بیشتر از رسید بازیابی‌شدهٔ اول است.',
          );
          expect(history().queryByRole('button', firstChoice)).toBeNull();
          expect(history().queryByRole('button', secondChoice)).toBeNull();
          expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
          fireEvent.click(history().getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
          expect(await history().findByRole('button', enter)).toBeEnabled();
          expect(history().queryByText(/ریال/)).toBeNull();
          expectPrivateReads(missing, missing, second);
        });

        it.each([
          [missing, firstLabel],
          [second, secondLabel],
        ])(
          'retries only the missing side %s and preserves comparison order',
          async (failed, label) => {
            const retry = { kind: 'RETRY', confirmation: failed } as const;
            const firstFailed = failed === missing;
            statuses(receipt, firstFailed ? retry : recovered, firstFailed ? stored : retry);
            render(page());
            await recoverFirst();
            submitSecond();
            const retryButton = await history().findByRole('button', {
              name: 'تلاش دوباره برای بررسی ' + label,
            });
            const verified = firstFailed ? stored : recovered;
            expect(
              history().getByText('حق بیمهٔ نمونه ' + formatMoney(verified.offer.premiumMinor)),
            ).toBeVisible();
            expect(
              history().queryByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
            ).toBeNull();
            expect(history().queryByRole('group', savedDifferences)).toBeNull();
            expect(history().queryByRole('table', savedComparison)).toBeNull();
            expectPrivateReads(missing, missing, second);
            statuses(firstFailed ? recovered : stored);
            fireEvent.click(retryButton);
            expect(await history().findByRole('group', savedDifferences)).toHaveTextContent(
              'حق بیمهٔ رسید بازیابی‌شدهٔ دوم، ۱ ریال بیشتر از رسید بازیابی‌شدهٔ اول است.',
            );
            expectPrivateReads(missing, missing, second, failed);
          },
        );

        it('blocks duplicate and invalid inputs locally and hides terms for a foreign second sale', async () => {
          statuses(receipt, recovered, undefined);
          render(refreshed(preview.offers.sampleB));
          await recoverFirst();
          submitSecond(missing);
          expect(history().getByText(/شناسهٔ رسید دوم باید با رسید اول متفاوت باشد/)).toBeVisible();
          for (const value of ['', 'bad reference', 'x'.repeat(2049)]) {
            submitSecond(value);
            expect(history().getByText(/شناسهٔ پیگیری رسید دوم معتبر نیست/)).toBeVisible();
          }
          expectPrivateReads(missing);
          submitSecond();
          expect(await history().findByText(/رسید در دسترس نیست/)).toBeVisible();
          expectNoTerms();
          expect(history().queryByRole('button', { name: /تلاش دوباره/ })).toBeNull();
          expectPrivateReads(missing, missing, second);
        });

        it('rejects a mismatched retry reference and requires both original statuses again', async () => {
          statuses(receipt, recovered, { kind: 'RETRY', confirmation: 'substituted' });
          render(refreshed(preview.offers.sampleB));
          await recoverFirst();
          submitSecond();
          const retry = await history().findByRole('button', {
            name: 'تلاش دوباره برای مقایسهٔ ' + firstLabel + ' با ' + secondLabel,
          });
          expectNoTerms();
          expect(document.body.innerHTML).not.toContain('substituted');
          expectPrivateReads(missing, missing, second);
          statuses(recovered, { ...stored, window: earlierWindow });
          fireEvent.click(retry);
          expect(await history().findByRole('table', savedComparison)).toBeVisible();
          expect(history().getByText(/تفاوت مبالغ محاسبه نمی‌شود/)).toBeVisible();
          expect(history().queryByRole('group', savedDifferences)).toBeNull();
          expectPrivateReads(missing, missing, second, missing, second);
        });

        it.each(['first', 'second'])(
          'discards the delayed %s read on actor change',
          async (side) => {
            let finish!: (value: typeof recovered) => void;
            statuses(receipt);
            if (side === 'second') statuses(recovered);
            csrf.mockReturnValueOnce({ ok: true });
            check.mockReturnValueOnce(
              new Promise((resolve) => {
                finish = resolve;
              }),
            );
            const view = render(page());
            await recoverFirst();
            submitSecond();
            await act(async () => {
              await Promise.resolve();
            });
            const reads = side === 'first' ? [missing, missing] : [missing, missing, second];
            expectPrivateReads(...reads);
            expectNoTerms();
            view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-actor' } }));
            await act(async () => finish(recovered));
            expectNoTerms();
            expect(history().getByRole('button', enter)).toBeEnabled();
            expect(history().queryByLabelText(secondField)).toBeNull();
            expectPrivateReads(...reads);
          },
        );
      });

      it('refuses a recovered and saved choice when another sale becomes pending', async () => {
        statuses(receipt, recovered, stored);
        render(refreshed(preview.offers.sampleB));
        await startComparison();
        expect(await history().findByRole('table', savedComparison)).toBeVisible();
        const manual = history().getByRole('button', compare);
        const savedChoice = history().getByRole('button', recentChoice);
        sessionStorage.setItem(slot, pendingSale);
        fireEvent.click(manual);
        fireEvent.click(savedChoice);
        expectReads(missing, missing, reference);
        expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale, [saved]: reference });
      });

      it('rechecks both references and compares the selected saved terms without saving the manual reference', async () => {
        sessionStorage.setItem(saved, twoReferences);
        statuses(receipt, recovered, stored);
        render(page());
        await startComparison('۲');
        const table = within(await history().findByRole('table', savedComparison));
        expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
          'مورد',
          'رسید بازیابی‌شده',
          'رسید شمارهٔ ۲',
        ]);
        expect(table.getByText(formatMoney(recovered.offer.premiumMinor))).toBeVisible();
        expect(table.getByText(formatMoney(stored.offer.premiumMinor))).toBeVisible();
        const differences = within(history().getByRole('group', savedDifferences));
        expect(
          differences.getByText('حق بیمهٔ رسید شمارهٔ ۲، ۱ ریال بیشتر از رسید بازیابی‌شده است.'),
        ).toBeVisible();
        expect(
          differences.getByText('فرانشیز رسید شمارهٔ ۲، ۳۵٬۰۰۰ ریال کمتر از رسید بازیابی‌شده است.'),
        ).toBeVisible();
        expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
        expectReads(missing, missing, 'older-reference');
        fireEvent.click(history().getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
        expect(await history().findByRole('button', enter)).toBeEnabled();
        expect(history().queryByText(/ریال/)).toBeNull();
        expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
      });

      it('rejects a duplicate before lookup and hides both receipts when the saved reference is foreign', async () => {
        statuses(receipt, recovered, undefined);
        render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(reference);
        expect(await history().findByText(/شناسهٔ خرید دیگری را وارد کنید/)).toBeVisible();
        expectUnverified();
        expectOnlyStatus();
        submitReference(missing);
        fireEvent.click(await history().findByRole('button', { name: 'مقایسه با رسید شمارهٔ ۱' }));
        expect(await history().findByText(/رسید در دسترس نیست/)).toBeVisible();
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect(history().queryByRole('button', policyLookup)).toBeNull();
        expect(history().queryByRole('button', { name: /تلاش دوباره/ })).toBeNull();
        expectReads(missing, missing, reference);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it.each([
        [missing, 'رسید بازیابی‌شده'],
        [reference, 'رسید شمارهٔ ۱'],
      ])('retains only the verified side until an explicit retry of %s', async (failed, label) => {
        const retry = { kind: 'RETRY', confirmation: failed } as const;
        const manualFailed = failed === missing;
        statuses(receipt, manualFailed ? retry : recovered, manualFailed ? stored : retry);
        render(page());
        await startComparison();
        const button = await history().findByRole('button', {
          name: 'تلاش دوباره برای بررسی ' + label,
        });
        const verified = manualFailed ? stored : recovered;
        expect(
          history().getByText('حق بیمهٔ نمونه ' + formatMoney(verified.offer.premiumMinor)),
        ).toBeVisible();
        expect(
          history().queryByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
        ).toBeNull();
        expect(history().queryByRole('table', savedComparison)).toBeNull();
        expect(history().queryByRole('group', savedDifferences)).toBeNull();
        expectReads(missing, missing, reference);
        statuses(manualFailed ? recovered : stored);
        fireEvent.click(button);
        expect(await history().findByRole('table', savedComparison)).toBeVisible();
        expect(history().getByRole('group', savedDifferences)).toBeVisible();
        expectReads(missing, missing, reference, failed);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it('rechecks both after a substituted retry and withholds differences across periods', async () => {
        statuses(receipt, recovered, { kind: 'RETRY', confirmation: 'substituted' });
        render(page());
        await startComparison();
        const retry = await history().findByRole('button', {
          name: 'تلاش دوباره برای مقایسهٔ رسید بازیابی‌شده با رسید شمارهٔ ۱',
        });
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect(history().queryByRole('button', policyLookup)).toBeNull();
        expectReads(missing, missing, reference);
        statuses(recovered, { ...stored, window: earlierWindow });
        fireEvent.click(retry);
        expect(await history().findByRole('table', savedComparison)).toBeVisible();
        expect(history().getByText(/تفاوت مبالغ محاسبه نمی‌شود/)).toBeVisible();
        expect(history().queryByRole('group', savedDifferences)).toBeNull();
        expectReads(missing, missing, reference, missing, reference);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it('discards a delayed manual recheck when the organization changes before reading the saved side', async () => {
        let finish!: (value: typeof recovered) => void;
        statuses(receipt);
        csrf.mockReturnValueOnce({ ok: true });
        check.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const view = render(page());
        await startComparison();
        await act(async () => {
          await Promise.resolve();
        });
        expectReads(missing, missing);
        expect(history().queryByText(/ریال/)).toBeNull();
        view.rerender(page({ ...outage, review: scope }, 'org-b'));
        await act(async () => finish(recovered));
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect(history().getByRole('button', enter)).toBeEnabled();
        expectReads(missing, missing);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });
    });

    it('retries only status after a timeout and a pending reply with empty history', async () => {
      sessionStorage.removeItem(saved);
      csrf
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true });
      check
        .mockRejectedValueOnce(new Error('timeout ' + missing))
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: missing })
        .mockResolvedValueOnce(receipt);
      const { container } = render(page());
      fireEvent.click(history().getByRole('button', enter));
      const input = history().getByLabelText(field);
      expect(input).toHaveAttribute('type', 'password');
      expect(input).toHaveAttribute('autocomplete', 'off');
      expect(input).toHaveAttribute('dir', 'ltr');
      expect(input).not.toHaveAttribute('name');
      submitReference(missing);
      expect(await history().findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      expectUnverified();
      expect(container.innerHTML).not.toContain(missing);
      expect(sessionStorage).toHaveLength(0);

      fireEvent.click(history().getByRole('button', lookup));
      expect(
        await history().findByText(/نتیجهٔ شبیه‌سازی خرید بیمهٔ جدید هنوز مشخص نیست/),
      ).toBeVisible();
      expectUnverified();
      expect(container.innerHTML).not.toContain(missing);
      expect(sessionStorage).toHaveLength(0);

      fireEvent.click(history().getByRole('button', lookup));
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(
        history().getByText('حق بیمهٔ نمونه ' + formatMoney(receipt.offer.premiumMinor)),
      ).toBeVisible();
      expect(
        history().getByText('فرانشیز نمونه ' + formatMoney(receipt.offer.deductibleMinor)),
      ).toBeVisible();
      expect(
        history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      expect(history().getByRole('button', policyLookup)).toBeEnabled();
      expect(history().queryByLabelText(field)).toBeNull();
      expect(history().queryByRole('button', compare)).toBeNull();
      expect(container.innerHTML).not.toContain(missing);
      expect(sessionStorage).toHaveLength(0);
      expectOnlyStatus(missing, missing, missing);
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        Array(3).fill([scope.assetId, null, missing, 'NEW_SALE_STATUS']),
      );
    });

    it('shows only the checked receipt terms in history without selecting a fresh offer', async () => {
      sessionStorage.removeItem(saved);
      const terms = { ...receipt.offer, premiumMinor: '510007', deductibleMinor: '35009' };
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce({ ...receipt, offer: terms });
      render(refreshed(preview.offers.sampleB));
      fireEvent.click(history().getByRole('button', enter));
      submitReference(missing);
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(
        history().getByText('حق بیمهٔ نمونه ' + formatMoney(terms.premiumMinor)),
      ).toBeVisible();
      expect(
        history().getByText('فرانشیز نمونه ' + formatMoney(terms.deductibleMinor)),
      ).toBeVisible();
      expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
      expect(history().getByRole('button', compare)).toBeEnabled();
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(sessionStorage).toHaveLength(0);
      expectOnlyStatus(missing);
    });

    it('requires a matching authorized quote and checks for a pending sale again on click', async () => {
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(receipt);
      render(
        <VerificationProvider>
          <section aria-label="بیمه‌نامه‌ها">
            <HistoryReceipt
              {...choiceProps}
              allowPending
              review={scope}
              recoveryKey={scope.recoveryKey}
            />
          </section>
        </VerificationProvider>,
      );
      fireEvent.click(history().getByRole('button', enter));
      submitReference(missing);
      expect(await history().findByRole('heading', heading)).toBeVisible();
      const binding = { ...scope, tokens: review.tokens };
      const form = render(<InsuranceReview {...choiceProps} requireSelection review={scope} />);
      expect(history().queryByRole('button', compare)).toBeNull();
      for (const mismatch of [
        { assetId: 'AST-OTHER' },
        { recoveryKey: 'other-org' },
        { csrfToken: 'another-session' },
      ]) {
        form.rerender(
          <InsuranceReview
            {...choiceProps}
            requireSelection
            review={{ ...binding, ...mismatch }}
          />,
        );
        expect(history().queryByRole('button', compare)).toBeNull();
      }
      form.rerender(
        <InsuranceReview
          samples={samples}
          newSale={currentOffers.quote}
          requireSelection
          review={binding}
        />,
      );
      expect(history().queryByRole('button', compare)).toBeNull();
      form.rerender(<InsuranceReview {...choiceProps} requireSelection review={binding} />);
      const button = history().getByRole('button', compare);
      expect(button).toBeEnabled();
      sessionStorage.setItem(slot, pendingSale);
      fireEvent.click(button);
      expect(sessionStorage.getItem(slot)).toBe(pendingSale);
      expectOnlyStatus(missing);
    });

    async function compareRecoveredReceipt(): Promise<ReturnType<typeof render>> {
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(receipt);
      refreshOffers.mockResolvedValueOnce(currentOffers);
      const view = render(refreshed(preview.offers.sampleB));
      fireEvent.click(history().getByRole('button', enter));
      submitReference(missing);
      const button = await history().findByRole('button', compare);
      expectOnlyStatus(missing);
      fireEvent.click(button);
      await screen.findByRole('button', selectFreshSecond);
      return view;
    }

    it('reviews only an explicitly selected fresh baseline after manual recovery', async () => {
      const { container } = await compareRecoveredReceipt();
      expect(
        refreshOffers.mock.calls.map(([asset, policy, key, form]) => [asset, policy, key, ...form]),
      ).toEqual([[scope.assetId, null, scope.recoveryKey, [CSRF_FIELD, scope.csrfToken]]]);
      const prior = screen.getByRole('region', previousComparison);
      expect(prior).toHaveFocus();
      expect(prior).toHaveTextContent('انتخاب رسید بازیابی‌شده');
      expect(prior).toHaveTextContent('مبالغ پیشنهاد تازه با رسید تفاوت دارند');
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      fireEvent.click(screen.getByRole('button', selectFreshSecond));
      expect(screen.queryByRole('button', confirm)).toBeNull();
      csrf.mockReturnValueOnce({ ok: true });
      jest
        .mocked(reviewInsuranceQuote)
        .mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(await screen.findByRole('button', confirm)).toBeEnabled();
      expect([...reviewCall(1)[3]]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [BASELINE_FIELD, currentOffers.tokens.sampleB],
      ]);
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
        [scope.assetId, null, missing, 'NEW_SALE_STATUS'],
      ]);
      expect(container.innerHTML).not.toContain(missing);
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
    });

    it.each([
      ['expired', undefined, /بررسی این پیشنهاد در دسترس نیست/],
      ['changed', freshSecond, /اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/],
    ] as const)(
      'requires revalidation when the fresh offer is %s',
      async (_reason, result, message) => {
        const { container } = await compareRecoveredReceipt();
        fireEvent.click(screen.getByRole('button', selectFreshSecond));
        csrf.mockReturnValueOnce({ ok: true });
        jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce(result);
        fireEvent.click(screen.getByRole('button', reviewSecond));
        expect(await screen.findByText(message)).toBeVisible();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(screen.queryByRole('button', reviewSecond)).toBeNull();
        expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
        refreshOffers.mockResolvedValueOnce(currentOffers);
        fireEvent.click(screen.getByRole('button', refreshComparison));
        expect(await screen.findByRole('button', selectFreshSecond)).toBeEnabled();
        expect(screen.queryByRole('radio', { checked: true })).toBeNull();
        expect(refreshOffers).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenCalledTimes(1);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      },
    );

    it('keeps pending and refused manual lookups status-only with live offers', async () => {
      csrf.mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      check.mockResolvedValueOnce({ kind: 'RETRY', confirmation: missing });
      const { container } = render(refreshed(preview.offers.sampleB));
      fireEvent.click(history().getByRole('button', enter));
      for (const message of [/هنوز مشخص نیست/, /فرم معتبر نیست/]) {
        submitReference(missing);
        expect(await history().findByText(message)).toBeVisible();
        expect(history().queryByRole('button', compare)).toBeNull();
        expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
        expect(screen.queryByRole('radio', { checked: true })).toBeNull();
        expect(container.innerHTML).not.toContain(missing);
      }
      expectOnlyStatus(missing, missing);
      expect(check).toHaveBeenCalledTimes(1);
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
    });

    describe('changed terms for a manually entered sale', () => {
      const changed = { kind: 'STATUS_TERMS_CHANGED', confirmation: missing } as const;
      const warning = /شرایط پیشنهاد تغییر کرده است/;

      beforeEach(() => {
        csrf.mockReturnValueOnce({ ok: true });
      });

      it('opens a fresh comparison only for the matching reference without carrying a choice', async () => {
        check.mockResolvedValueOnce(changed);
        sessionStorage.setItem(slot + ':comparison', 'previous-choice');
        const view = render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);

        expect(await history().findByText(warning)).toBeVisible();
        expectNoReceiptEvidence();
        expect(view.container.innerHTML).not.toContain(missing);
        const reopened = reopenComparison({
          kind: 'OK',
          data: currentOffers.quote,
          review: { ...scope, tokens: currentOffers.tokens },
        });
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
        view.unmount();
        render(reopened);
        expect(screen.getByRole('radio', { name: samples.sampleB })).toBeVisible();
        expect(screen.queryByRole('radio', { checked: true })).toBeNull();
        expect(screen.queryByRole('button', reviewSecond)).toBeNull();
        expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
          [scope.assetId, null, missing, 'NEW_SALE_STATUS'],
        ]);
        expectOnlyStatus(missing);
      });

      it('requires a new check after editing the reference, even if the original text returns', async () => {
        check.mockResolvedValueOnce(changed);
        render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        expect(await history().findByRole('link', freshSale)).toBeVisible();
        for (const value of ['edited-sale', missing]) {
          fireEvent.change(history().getByLabelText(field), { target: { value } });
          expect(history().queryByText(warning)).toBeNull();
          expectUnverified();
        }
        expectOnlyStatus(missing);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it('withholds the changed-terms action for a confirmation belonging to another receipt', async () => {
        check.mockResolvedValueOnce({ ...changed, confirmation: reference });
        render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        expect(await history().findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
        expect(history().queryByText(warning)).toBeNull();
        expectUnverified();
        expectOnlyStatus(missing);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });

      it('blocks the fresh link if a sale becomes pending before the click', async () => {
        sessionStorage.removeItem(saved);
        check.mockResolvedValueOnce(changed);
        render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        const link = await history().findByRole('link', freshSale);
        sessionStorage.setItem(slot, pendingSale);
        expect(fireEvent.click(link)).toBe(false);
        expectNoReceiptEvidence();
        expectOnlyStatus(missing);
        expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale });
      });

      it('drops a delayed matching confirmation when the asset changes with the same history', async () => {
        let finish!: (value: typeof changed) => void;
        check.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const view = render(page());
        fireEvent.click(history().getByRole('button', enter));
        submitReference(missing);
        await act(async () => {
          await Promise.resolve();
        });
        expect(check).toHaveBeenCalledTimes(1);
        const other = { ...scope, assetId: 'another-asset' };
        view.rerender(page({ ...outage, review: other }, 'org-a', other.assetId));
        fireEvent.click(history().getByRole('button', enter));
        await act(async () => finish(changed));
        expect(history().getByLabelText(field)).toHaveValue('');
        expect(history().queryByText(warning)).toBeNull();
        expectUnverified();
        expectOnlyStatus(missing);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      });
    });

    it.each([422, outage.status])('hides sale evidence on refusals (HTTP %i)', async (status) => {
      csrf
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      check
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'wrong-quote' })
        .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: 'unverified-sale' });
      const { container } = render(page({ ...outage, status, review: scope }));
      fireEvent.click(history().getByRole('button', enter));
      const failures = [
        ['foreign-sale', /رسید در دسترس نیست/],
        ['wrong-quote', /شرایط پیشنهاد تغییر کرده است/],
        ['unverified-sale', /پاسخ شبیه‌ساز تأیید نشد/],
        ['invalid-csrf', /فرم معتبر نیست/],
      ] as const;
      for (const [value, message] of failures) {
        submitReference(value);
        expect(await history().findByText(message)).toBeVisible();
        if (status === outage.status && value === 'wrong-quote') {
          expectNoReceiptEvidence();
          expect(history().getByRole('link', freshSale)).toBeVisible();
        } else expectUnverified();
        expect(container.innerHTML).not.toContain(value);
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      }
      expectOnlyStatus(...failures.map(([ref]) => ref));
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        failures.slice(0, 3).map(([ref]) => [scope.assetId, null, ref, 'NEW_SALE_STATUS']),
      );
      fireEvent.click(history().getByRole('button', { name: 'بازگشت به رسیدهای ذخیره‌شده' }));
      expect(history().getByRole('button', show)).toBeEnabled();
    });

    it('keeps an unresolved sale and saved history separate from a manually checked sale', async () => {
      sessionStorage.setItem(slot, pendingSale);
      csrf.mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
      check.mockRejectedValueOnce(new Error('status timeout')).mockResolvedValueOnce(receipt);
      render(page());
      expect(history().queryByText(enter.name)).toBeNull();
      fireEvent.click(history().getByRole('button', track));
      fireEvent.click(await history().findByText(enter.name));
      expect(await history().findByLabelText(field)).toBeVisible();
      for (const value of [pendingSale, 'bad reference', reference]) {
        submitReference(value);
        const message =
          value === 'bad reference'
            ? /شناسهٔ پیگیری خرید بیمهٔ جدید معتبر نیست/
            : /شناسهٔ خرید دیگری را وارد کنید/;
        expect(await history().findByText(message)).toBeVisible();
        expectUnverified();
      }
      expectOnlyStatus(pendingSale);
      submitReference(missing);
      expect(await history().findByRole('heading', heading)).toBeVisible();
      expect(history().getByText(/نتیجهٔ درخواست در انتظار هنوز مشخص نیست/)).toBeVisible();
      expect(history().queryByRole('button', compare)).toBeNull();
      expect(history().queryByRole('button', saveSale)).toBeNull();
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(history().getByRole('button', track)).toBeEnabled();
      expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale, [saved]: reference });
      expectOnlyStatus(pendingSale, missing);
      for (const value of [pendingSale, reference]) {
        fireEvent.change(history().getByLabelText('شناسهٔ پیگیری رسید دوم خرید بیمهٔ جدید'), {
          target: { value },
        });
        fireEvent.click(history().getByRole('button', { name: 'مقایسه با رسید دوم' }));
        expect(history().getByText(/شناسهٔ خرید دیگری را وارد کنید/)).toBeVisible();
        expectOnlyStatus(pendingSale, missing);
      }
      csrf.mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(receipt).mockResolvedValueOnce(olderReceipt);
      fireEvent.click(history().getByRole('button', { name: 'مقایسه با رسید شمارهٔ ۱' }));
      expect(await history().findByRole('table', savedComparison)).toBeVisible();
      expect(history().getByText(/نتیجهٔ درخواست در انتظار هنوز مشخص نیست/)).toBeVisible();
      expect(history().queryAllByRole('button', { name: /مقایسهٔ انتخاب رسید/ })).toHaveLength(0);
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(history().getByRole('button', track)).toBeEnabled();
      expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale, [saved]: reference });
      expectOnlyStatus(pendingSale, missing, missing, reference);
    });

    it('drops a delayed receipt on an organization change even with identical local history', async () => {
      let finish!: (value: typeof receipt) => void;
      csrf.mockReturnValueOnce({ ok: true });
      check.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const view = render(page());
      fireEvent.click(history().getByRole('button', enter));
      submitReference(missing);
      expect(history().getByLabelText(field)).toBeDisabled();
      expect(history().getByRole('button', { name: 'در حال بررسی وضعیت…' })).toBeDisabled();
      await act(async () => {
        await Promise.resolve();
      });
      expect(check).toHaveBeenCalledTimes(1);
      view.rerender(page({ ...outage, review: scope }, 'org-b'));
      await act(async () => finish(receipt));
      expect(history().getByRole('button', enter)).toBeEnabled();
      expect(history().queryByLabelText(field)).toBeNull();
      expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expectOnlyStatus(missing);
    });
  });

  it('compares the saved sale with current limits independently of fresh prices', async () => {
    action.mockResolvedValueOnce({
      ...receipt,
      offer: { ...receipt.offer, premiumMinor: '510007', deductibleMinor: '35009' },
    });
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...scope, tokens: review.tokens }}
      />,
    );
    setCeiling(premiumLabel, '۵۱۰٬۰۰۶');
    setCeiling(deductibleLabel, '35008');
    fireEvent.click(screen.getByRole('button', reopen));
    const limits = await screen.findByRole('group', saleLimits);
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۱ ریال');
    expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۱ ریال');
    expect(limits).toHaveTextContent('بیشتر است');
    const fresh = screen.getByRole('table', receiptComparison);
    expect(fresh).toHaveTextContent('۷ ریال کاهش');
    expect(fresh).toHaveTextContent('۹ ریال کاهش');
    setCeiling(premiumLabel, '510007');
    setCeiling(deductibleLabel, '۳۵٬۰۰۹');
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۰ ریال');
    expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۰ ریال');
    expect(limits).toHaveTextContent('در محدودهٔ سقف‌های واردشده');
    expect(fresh).toHaveTextContent('۷ ریال کاهش');
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' }));
    expect(screen.queryByRole('group', saleLimits)).toBeNull();
    expect(screen.getByRole('textbox', { name: premiumLabel })).toHaveValue('510007');
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect([...reviewCall(0)[3].entries()]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [NEW_SALE_STATUS_FIELD, reference],
    ]);
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
  });

  it('handles absent, invalid and large limits exactly in history without fresh prices', async () => {
    action.mockResolvedValueOnce({
      ...receipt,
      offer: { ...receipt.offer, premiumMinor: '9223372036854775807' },
    });
    render(page());
    fireEvent.click(history().getByRole('button', show));
    const limits = await history().findByRole('group', saleLimits);
    expect(limits).not.toHaveTextContent(/مازاد|در محدوده/);
    expect(within(limits).queryByRole('button', usePremium)).toBeNull();
    setCeiling(premiumLabel, '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶');
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۱ ریال');
    expect(limits).toHaveTextContent('مازاد فرانشیز رسید بدون سقف');
    setCeiling(premiumLabel, '0');
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال');
    setCeiling(deductibleLabel, '٣٥٠٠٠');
    setCeiling(premiumLabel, '9223372036854775808');
    expect(limits).not.toHaveTextContent(/مازاد|در محدوده/);
    setCeiling(premiumLabel, '');
    expect(limits).toHaveTextContent('مازاد حق بیمهٔ رسید بدون سقف');
    expect(limits).toHaveTextContent('در محدودهٔ سقف‌های واردشده');
    setCeiling(deductibleLabel, '');
    expect(limits).not.toHaveTextContent(/مازاد|در محدوده/);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
  });

  it('requires a new status check if a removed history reference reappears', async () => {
    action.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(page());
    fireEvent.click(history().getByRole('button', show));
    const limits = await history().findByRole('group', saleLimits);
    setCeiling(deductibleLabel, '0');
    expect(limits).toHaveTextContent('مازاد فرانشیز رسید ۳۵٬۰۰۰ ریال');
    sessionStorage.removeItem(saved);
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().queryByRole('group', saleLimits)).toBeNull();
    sessionStorage.setItem(saved, reference);
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    fireEvent.click(await history().findByRole('button', show));
    expect(await history().findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem(saved)).toBeNull();
  });

  it('reopens two sales independently through authenticated status checks without replaying either sale', async () => {
    sessionStorage.removeItem(saved);
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    action.mockImplementation(submit);
    const check = jest.mocked(confirmInsuranceSimulation).mockClear();
    const csrf = jest.mocked(verifyCsrf).mockClear();
    const session = jest.mocked(currentSession).mockClear();
    const sales = [{ ...receipt, sample: 'sampleA', offer }, receipt] as const;
    for (const sale of sales) {
      const { sample } = sale;
      csrf.mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: true });
      jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
        ...sale,
        kind: 'REVIEWED',
        confirmation: 'dispatch-' + sample,
        recoveryReference: 'status-' + sample,
      });
      check.mockResolvedValueOnce(sale);
      const view = render(refreshed(preview.offers.sampleB));
      fireEvent.click(screen.getByRole('radio', { name: samples[sample] }));
      fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples[sample] }));
      fireEvent.click(await screen.findByRole('button', confirm));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples[sample])).toBeVisible();
      view.unmount();
    }
    const stored = { [saved]: JSON.stringify(['status-sampleB', 'status-sampleA']) };
    expect({ ...sessionStorage }).toEqual(stored);
    const view = render(page());
    expect(action).toHaveBeenCalledTimes(4);
    expect(view.container.innerHTML).not.toContain('status-sample');
    expect(history().queryByText(/ریال/)).toBeNull();
    for (const [index, sale] of sales.entries()) {
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(sale);
      const number = index === 0 ? '۲' : '۱';
      fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ' + number }));
      expect(await history().findByText('رسید شبیه‌سازی ' + samples[sale.sample])).toBeVisible();
      expect(
        history().getByText('حق بیمهٔ نمونه ' + formatMoney(sale.offer.premiumMinor)),
      ).toBeVisible();
      expect(history().getAllByText(/^رسید شبیه‌سازی/)).toHaveLength(1);
      expect([...reviewCall(4 + index)[3].entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, 'status-' + sale.sample],
      ]);
    }
    expect(
      check.mock.calls.map(([, asset, policy, token, operation]) => [
        asset,
        policy,
        token,
        operation,
      ]),
    ).toEqual([
      [scope.assetId, null, 'dispatch-sampleA', 'CONFIRM'],
      [scope.assetId, null, 'dispatch-sampleB', 'CONFIRM'],
      [scope.assetId, null, 'status-sampleA', 'NEW_SALE_STATUS'],
      [scope.assetId, null, 'status-sampleB', 'NEW_SALE_STATUS'],
    ]);
    expect(session).toHaveBeenCalledTimes(6);
    expect(csrf).toHaveBeenCalledTimes(6);
    expect({ ...sessionStorage }).toEqual(stored);
    const other = { ...scope, assetId: 'AST-OTHER', recoveryKey: 'other-asset' };
    view.rerender(page({ ...outage, review: other }, 'org-a', other.assetId));
    expect(history().queryByRole('button', { name: /نمایش رسید/ })).toBeNull();
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(6);

    // Even a copied reference needs a fresh status check against the active asset.
    sessionStorage.setItem(
      'rasta:insurance:other-asset:receipt',
      JSON.stringify(['status-sampleB']),
    );
    view.rerender(page({ ...outage, review: other }, 'org-a', other.assetId));
    csrf.mockReturnValueOnce({ ok: true });
    check.mockResolvedValueOnce(undefined);
    await act(async () => {
      fireEvent.click(history().getByRole('button', show));
    });
    expect(await history().findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
    expect(check).toHaveBeenLastCalledWith(
      expect.anything(),
      other.assetId,
      null,
      'status-sampleB',
      'NEW_SALE_STATUS',
    );
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect({ ...sessionStorage }).toEqual(stored);
  });

  const olderReceipt = {
    ...receipt,
    sample: 'sampleA',
    window: earlierWindow,
    offer: { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '0' },
  } as const;
  const twoReferences = JSON.stringify([reference, 'older-reference']);
  const retryComparison = { name: 'تلاش دوباره برای مقایسهٔ رسیدهای شمارهٔ ۱ و ۲' };

  describe('refreshing outstanding saved sales', () => {
    const refresh = { name: /^بررسی وضعیت رسیدهای باقی‌ماندهٔ خرید بیمهٔ جدید/ };
    const retry = { name: /^بررسی دوبارهٔ رسیدهای ناموفق خرید بیمهٔ جدید/ };
    const row = (number: string): { name: string } => ({ name: 'وضعیت رسید شمارهٔ ' + number });

    function holdSaleRead(): () => void {
      let finish!: () => void;
      const pending = new Promise<typeof olderReceipt>((resolve) => {
        finish = () => resolve(olderReceipt);
      });
      action.mockReturnValueOnce(pending);
      return finish;
    }

    function expectSaleReads(references: string[]): void {
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        references.map((ref) => [
          scope.assetId,
          null,
          { kind: 'IDLE' },
          [CSRF_FIELD, scope.csrfToken],
          [NEW_SALE_STATUS_FIELD, ref],
        ]),
      );
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(submitNewSaleRecovery).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(readPolicies).not.toHaveBeenCalled();
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(verifyPolicies).not.toHaveBeenCalled();
    }

    it('opens fresh offers from changed saved terms without selecting or submitting a sale', async () => {
      const refs = [reference, 'older-sale'];
      sessionStorage.setItem(saved, JSON.stringify(refs));
      action
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference })
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference });
      const view = render(page());

      fireEvent.click(history().getByRole('button', refresh));
      const changed = await history().findByRole('group', row('۱'));
      expect(changed).toHaveTextContent('شرایط پیشنهاد تغییر کرده است');
      expect(changed).not.toHaveTextContent('ریال');
      expect(within(changed).getByRole('link', freshSale)).toBeVisible();
      const unverified = await history().findByRole('group', row('۲'));
      expect(unverified).toHaveTextContent('وضعیت این رسید تأیید نشد');
      expect(within(unverified).queryByRole('link', freshSale)).toBeNull();

      const reopened = reopenComparison({
        kind: 'OK',
        data: currentOffers.quote,
        review: { ...scope, tokens: currentOffers.tokens },
      });
      view.unmount();
      render(reopened);
      expect(screen.getByRole('radio', { name: samples.sampleB })).toBeVisible();
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryByRole('button', reviewSecond)).toBeNull();
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expectSaleReads(refs);
      expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(refs));
    });

    it('withholds fresh comparison when valid saved terms lack a matching comparison context', async () => {
      const refs = [reference, 'older-sale'];
      sessionStorage.setItem(saved, JSON.stringify(refs));
      action
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference })
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      const signedQuote = {
        kind: 'OK',
        data: currentOffers.quote,
        review: { ...scope, tokens: currentOffers.tokens },
      } as const;
      const view = render(page(signedQuote));

      fireEvent.click(history().getByRole('button', refresh));
      expect(await history().findByRole('group', row('۱'))).toHaveTextContent(
        'شرایط پیشنهاد تغییر کرده است',
      );
      expect(history().queryByRole('link', freshSale)).toBeNull();

      view.rerender(page({ ...signedQuote, review: scope }, 'org-a', 'another-asset'));
      expect(history().queryByRole('link', freshSale)).toBeNull();
      expect(history().queryByRole('group', row('۱'))).toBeNull();
      expectSaleReads(refs);
      expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(refs));
    });

    it('retries only failed reads and discloses terms only for verified simulations', async () => {
      const refs = [reference, 'busy', 'expired', 'changed', 'offline', 'mismatch', 'write'];
      sessionStorage.setItem(saved, JSON.stringify(refs));
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'busy' })
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'changed' })
        .mockRejectedValueOnce(new Error('private-error'))
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'wrong-reference' })
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'write', retryConfirmation: true });
      const finish = holdSaleRead();
      action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      render(page());
      expect(action).not.toHaveBeenCalled();
      fireEvent.click(history().getByRole('button', refresh));
      const again = await history().findByRole('button', retry);
      expect(again).toHaveTextContent('(۲)');
      expectSaleReads(refs);
      const first = history().getByRole('group', row('۱'));
      expect(first).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(first).toHaveTextContent(formatMoney(receipt.offer.deductibleMinor));
      for (const number of ['۲', '۵'])
        expect(history().getByRole('group', row(number))).toHaveTextContent(
          'تأیید رسید فعلاً ممکن نیست',
        );
      expect(history().getByRole('group', row('۳'))).toHaveTextContent('رسید در دسترس نیست');
      expect(history().getByRole('group', row('۴'))).toHaveTextContent(
        'شرایط پیشنهاد تغییر کرده است',
      );
      for (const number of ['۶', '۷'])
        expect(history().getByRole('group', row(number))).toHaveTextContent(
          'وضعیت این رسید تأیید نشد',
        );
      for (const number of ['۲', '۳', '۴', '۵', '۶', '۷'])
        expect(history().getByRole('group', row(number))).not.toHaveTextContent('ریال');
      fireEvent.click(again);
      expect(again).toBeDisabled();
      expect(first).toBeVisible();
      expectSaleReads([...refs, 'busy']);
      await act(async () => finish());
      expectSaleReads([...refs, 'busy', 'offline']);
      expect(history().getByRole('group', row('۲'))).toHaveTextContent(
        formatMoney(olderReceipt.offer.premiumMinor),
      );
      expect(history().getByRole('group', row('۵'))).toHaveTextContent('رسید در دسترس نیست');
      expect(history().queryByRole('button', retry)).toBeNull();
      expect(history().queryByRole('button', refresh)).toBeNull();
      expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(refs));
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(document.body.innerHTML).not.toMatch(
        /opaque-history-status|private-error|wrong-reference|verified-lookup/,
      );
      expect(document.body).toHaveTextContent(
        'هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.',
      );
      expect(document.body).not.toHaveTextContent('بیمه‌نامهٔ فعلی تمدید نشد.');
      expect(document.body).not.toHaveTextContent(issued);
    });

    it('keeps the verified pair and reads only the rest of ten distinct valid sales', async () => {
      const refs = [
        reference,
        'older-reference',
        ...Array.from({ length: 8 }, (_, i) => 'ref-' + i),
      ];
      const raw = JSON.stringify([null, 'bad ref', reference, ...refs, 'too-old']);
      sessionStorage.setItem(saved, raw);
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce(olderReceipt)
        .mockResolvedValue({ kind: 'UNAVAILABLE' });
      render(page());
      fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۱' }));
      fireEvent.click(await history().findByRole('button', { name: 'مقایسه با رسید شمارهٔ ۲' }));
      expect(await history().findByRole('table', savedComparison)).toBeVisible();
      const remaining = history().getByRole('button', refresh);
      expect(remaining).toHaveTextContent('(۸)');
      fireEvent.click(remaining);
      expect(await history().findByRole('group', row('۱۰'))).toHaveTextContent(
        'رسید در دسترس نیست',
      );
      expect(history().getByRole('group', row('۱'))).toHaveTextContent(samples.sampleB);
      expect(history().getByRole('group', row('۲'))).toHaveTextContent(samples.sampleA);
      expectSaleReads([reference, ...refs]);
      expect(sessionStorage.getItem(saved)).toBe(raw);
    });

    it.each(['asset', 'organization'])(
      'discards a late sale and stops the retry queue on %s change with identical references',
      async (change) => {
        const refs = [reference, 'busy', 'offline'];
        sessionStorage.setItem(saved, JSON.stringify(refs));
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'busy' })
          .mockRejectedValueOnce(new Error('offline'));
        const finish = holdSaleRead();
        action.mockResolvedValue({ kind: 'UNAVAILABLE' });
        const view = render(page());
        fireEvent.click(history().getByRole('button', refresh));
        fireEvent.click(await history().findByRole('button', retry));
        expectSaleReads([...refs, 'busy']);
        const assetId = change === 'asset' ? 'AST-OTHER' : scope.assetId;
        const context = change === 'organization' ? 'org-b' : 'org-a';
        view.rerender(page({ ...outage, review: { ...scope, assetId } }, context, assetId));
        expect(history().queryByRole('group', row('۱'))).toBeNull();
        fireEvent.click(history().getByRole('button', refresh));
        expect(await history().findByRole('group', row('۳'))).toBeVisible();
        await act(async () => finish());
        expect(history().getByRole('group', row('۲'))).toHaveTextContent('رسید در دسترس نیست');
        expect(history().queryByText(/ریال/)).toBeNull();
        expect(
          action.mock.calls.slice(4).map(([id, , , form]) => [id, form.get(NEW_SALE_STATUS_FIELD)]),
        ).toEqual(refs.map((ref) => [assetId, ref]));
        expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(refs));
      },
    );

    it('retires the batch when a pending sale briefly takes precedence over saved history', async () => {
      const raw = JSON.stringify([reference, 'later']);
      sessionStorage.setItem(saved, raw);
      const finish = holdSaleRead();
      render(page());
      fireEvent.click(history().getByRole('button', refresh));
      sessionStorage.setItem(slot, pendingSale);
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(history().queryByRole('button', refresh)).toBeNull();
      expect(history().getByRole('button', track)).toBeEnabled();
      sessionStorage.removeItem(slot);
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      await act(async () => finish());
      expectSaleReads([reference]);
      expect(history().getByRole('button', refresh)).toBeEnabled();
      expect(history().queryByRole('group', row('۱'))).toBeNull();
      expect(sessionStorage.getItem(saved)).toBe(raw);
    });

    it('stops at a CSRF refusal without exposing earlier terms or confirming a sale', async () => {
      sessionStorage.setItem(saved, JSON.stringify([reference, 'denied', 'later']));
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(submit);
      const csrf = jest
        .mocked(verifyCsrf)
        .mockReset()
        .mockReturnValueOnce({ ok: true })
        .mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      const check = jest
        .mocked(confirmInsuranceSimulation)
        .mockReset()
        .mockResolvedValueOnce(receipt);
      render(page());
      fireEvent.click(history().getByRole('button', refresh));
      expect(await history().findByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
      expectSaleReads([reference, 'denied']);
      expect(csrf).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith(
        expect.anything(),
        scope.assetId,
        null,
        reference,
        'NEW_SALE_STATUS',
      );
      expect(history().queryByText(/ریال/)).toBeNull();
      expect(history().queryByRole('button', retry)).toBeNull();
    });
  });

  async function compareSaved(): Promise<void> {
    fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۱' }));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().getAllByRole('button', { name: /مقایسه با رسید/ })).toHaveLength(1);
    await act(async () => {
      fireEvent.click(history().getByRole('button', { name: 'مقایسه با رسید شمارهٔ ۲' }));
    });
  }

  it('rechecks both sales and aligns premiums, deductibles and dates without comparing shifted periods', async () => {
    sessionStorage.setItem(saved, twoReferences);
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    action.mockImplementation(submit);
    const check = jest.mocked(confirmInsuranceSimulation).mockClear();
    const csrf = jest.mocked(verifyCsrf).mockClear();
    for (const sale of [receipt, receipt, olderReceipt]) {
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(sale);
    }
    const view = render(page());
    expect(action).not.toHaveBeenCalled();
    await compareSaved();
    const table = await history().findByRole('table', savedComparison);
    const rows = within(table).getAllByRole('row');
    expect(rows.map((row) => Array.from(row.children, (cell) => cell.textContent))).toEqual([
      ['مورد', 'رسید شمارهٔ ۱', 'رسید شمارهٔ ۲'],
      ['پیشنهاد', samples.sampleB, samples.sampleA],
      ['پوشش پیشنهادی', expect.any(String), expect.any(String)],
      [
        'حق بیمهٔ نمونه',
        formatMoney(receipt.offer.premiumMinor),
        formatMoney(olderReceipt.offer.premiumMinor),
      ],
      ['فرانشیز نمونه', formatMoney(receipt.offer.deductibleMinor), '۰ ریال'],
      [
        'شروع پوشش',
        formatJalaliDateTime(coverageWindow.validFrom),
        formatJalaliDateTime(earlierWindow.validFrom),
      ],
      [
        'پایان پوشش',
        formatJalaliDateTime(coverageWindow.validTo),
        formatJalaliDateTime(earlierWindow.validTo),
      ],
    ]);
    expect(history().queryByRole('group', savedDifferences)).toBeNull();
    expect(history().getByText(/تفاوت مبالغ محاسبه نمی‌شود/)).toBeVisible();
    expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
    expect(history().queryByRole('button', { name: /مقایسهٔ انتخاب رسید/ })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.innerHTML).not.toMatch(/opaque-history-status|older-reference/);
    expect(csrf).toHaveBeenCalledTimes(3);
    expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
      [reference, reference, 'older-reference'].map((ref) => [
        scope.assetId,
        null,
        ref,
        'NEW_SALE_STATUS',
      ]),
    );
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    fireEvent.click(history().getByRole('button', { name: 'بستن مقایسهٔ رسیدها' }));
    expect(await history().findByRole('button', { name: show.name + ' شمارهٔ ۱' })).toBeEnabled();
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
  });

  describe('policy verification in a receipt comparison', () => {
    const snapshot = 'scoped-policy-snapshot';
    const firstView = { ...policyRefresh, receiptSnapshot: snapshot };
    const secondView = { ...firstView, token: 'signed-other-receipt-view' };
    const firstMatch = { ...matchedPolicy, verificationRefresh: firstView };
    const secondMatch = { ...matchedPolicy, verificationRefresh: secondView };
    const recoverMatch = { name: 'بازیابی امکان بررسی از رسید برای بیمه‌نامهٔ POL-15' };
    const recovered = 'امکان بررسی بازیابی شد. برای دیدن نتیجه، صدور را دوباره بررسی کنید.';
    const freshView = { ...firstView, token: 'signed-fresh-check' };
    const first = () => within(history().getByRole('group', firstPeriod));
    const second = () => within(history().getByRole('group', secondPeriod));

    async function openPair(
      left: InsuranceActions.ReceiptPolicyMatch[] = [firstMatch],
      right: InsuranceActions.ReceiptPolicyMatch[] = [secondMatch],
    ): Promise<ReturnType<typeof render>> {
      sessionStorage.setItem(saved, twoReferences);
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ ...receipt, policyLookup: 'signed-first-window' })
        .mockResolvedValueOnce({
          ...olderReceipt,
          window: receipt.window,
          policyLookup: 'signed-second-window',
        });
      readPolicies
        .mockResolvedValueOnce({ ...foundPolicies, policies: left })
        .mockResolvedValueOnce({ ...foundPolicies, policies: right });
      const view = render(page());
      await compareSaved();
      await history().findByRole('table', savedComparison);
      fireEvent.click(first().getByRole('button', policyLookup));
      await first().findByRole('link', policyHistory);
      expect(second().queryByRole('link')).toBeNull();
      fireEvent.click(second().getByRole('button', policyLookup));
      await second().findByRole('link', policyHistory);
      return view;
    }

    it('restores only the saved receipt check and waits for an explicit recheck of local evidence', async () => {
      let finish!: (value: InsuranceActions.ReceiptVerificationState) => void;
      recoverPolicy.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      verifyPolicy
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ ...datedMatch, issuance: 'ISSUED' });
      const view = await openPair();
      expect(first().queryByRole('button', recoverMatch)).toBeNull();
      fireEvent.click(first().getByRole('button', checkMatch));
      fireEvent.click(await first().findByRole('button', recoverMatch));
      expect(first().getByRole('button', checkMatch)).toBeDisabled();
      expect(second().getByRole('button', checkMatch)).toBeDisabled();
      expect(second().getByRole('button', recoverMatch)).toBeDisabled();
      expect(first().getByText('در حال بازیابی امکان بررسی از روی رسید…')).toBeVisible();
      expect(recoverPolicy).toHaveBeenCalledTimes(1);
      expect(recoverPolicy).toHaveBeenCalledWith(
        scope.assetId,
        null,
        'signed-first-window',
        { policyId: firstView.policyId, receiptSnapshot: snapshot },
        expect.any(FormData),
      );
      expect([...recoverPolicy.mock.calls[0]![4].entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
      ]);
      await act(async () => finish({ kind: 'READY', refresh: freshView }));
      expect(first().getByText(recovered)).toBeVisible();
      expect(first().getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
      expect(first().queryByRole('button', recoverMatch)).toBeNull();
      expect(second().queryByText(recovered)).toBeNull();
      expect(second().getByRole('button', checkMatch)).toBeEnabled();
      expect(history().queryByText(issued)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      fireEvent.click(first().getByRole('button', checkMatch));
      await first().findByText(issued);
      expect(second().getByText(issued)).toBeVisible();
      expect(first().queryByText(recovered)).toBeNull();
      expect(verifyPolicy.mock.calls.map(([, , token]) => token)).toEqual([
        firstView.token,
        freshView.token,
      ]);
      expect(readPolicies).toHaveBeenCalledTimes(2);
      expect(action).toHaveBeenCalledTimes(3);
      expect(view.container.innerHTML).not.toMatch(/scoped-policy-snapshot|signed-/);
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    });

    it('uses the restored token in an explicit batch and never offers recovery for form-only dates', async () => {
      const formDates = {
        ...receiptMatch(1),
        verificationRefresh: {
          ...firstView,
          ...receiptTarget(1),
          receiptSnapshot: 'other-snapshot',
        },
        period: {
          kind: 'FORM_DATES' as const,
          validFrom: '2027-01-10T20:30:00Z',
          validTo: '2028-01-10T20:30:00Z',
        },
      };
      verifyPolicies.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce({
        kind: 'RESULTS',
        checks: [
          { policyId, state: { ...datedMatch, issuance: 'ISSUED' } },
          { policyId: receiptTarget(1).policyId, state: { kind: 'UNAVAILABLE' } },
        ],
      });
      recoverPolicy.mockResolvedValueOnce({ kind: 'READY', refresh: freshView });
      await openPair([firstMatch, formDates]);
      fireEvent.click(first().getByRole('button', checkMatches));
      await first().findByRole('button', recoverMatch);
      expect(first().getAllByRole('button', { name: /بازیابی امکان بررسی از رسید/ })).toHaveLength(
        1,
      );
      fireEvent.click(first().getByRole('button', recoverMatch));
      await first().findByText(recovered);
      expect(verifyPolicies).toHaveBeenCalledTimes(1);
      fireEvent.click(first().getByRole('button', checkMatches));
      await first().findByText(issued);
      expect(verifyPolicies.mock.calls[1]![1]).toEqual([
        { policyId, token: freshView.token },
        receiptTarget(1),
      ]);
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledTimes(3);
    });

    it('fails closed on denied ownership, a changed snapshot or a refused session', async () => {
      verifyPolicy.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      recoverPolicy
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({
          kind: 'READY',
          refresh: { ...freshView, receiptSnapshot: 'changed' },
        })
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      await openPair();
      fireEvent.click(first().getByRole('button', checkMatch));
      for (let attempt = 0; attempt < 2; attempt++) {
        fireEvent.click(await first().findByRole('button', recoverMatch));
        await first().findByText(/بازیابی ممکن نشد/);
        expect(first().queryByText(recovered)).toBeNull();
      }
      fireEvent.click(first().getByRole('button', recoverMatch));
      await first().findByText('بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید.');
      expect(first().queryByRole('button', recoverMatch)).toBeNull();
      expect(history().queryByText(issued)).toBeNull();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(3);
    });

    it('discards a late recovery after the owner replaces the lookup, even for the same row', async () => {
      let finish!: (value: InsuranceActions.ReceiptVerificationState) => void;
      recoverPolicy.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      verifyPolicy.mockResolvedValue({ kind: 'UNAVAILABLE' });
      await openPair();
      fireEvent.click(first().getByRole('button', checkMatch));
      fireEvent.click(await first().findByRole('button', recoverMatch));
      readPolicies.mockResolvedValueOnce({ ...foundPolicies, policies: [firstMatch] });
      fireEvent.click(first().getByRole('button', policyLookup));
      await first().findByRole('link', policyHistory);
      await act(async () => finish({ kind: 'READY', refresh: freshView }));
      expect(first().queryByText(recovered)).toBeNull();
      fireEvent.click(first().getByRole('button', checkMatch));
      await first().findByRole('button', recoverMatch);
      expect(verifyPolicy.mock.calls.map(([, , token]) => token)).toEqual([
        firstView.token,
        firstView.token,
      ]);
    });

    it('shares one in-flight check and its dated verdict only with the matching policy', async () => {
      let finish!: (value: InsuranceActions.VerificationState) => void;
      verifyPolicy.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const view = await openPair([firstMatch], [secondMatch, receiptMatch(1, firstView)]);
      const terms = history().getByRole('table', savedComparison).textContent;
      fireEvent.click(first().getByRole('button', checkMatch));
      for (const period of [first(), second()]) {
        expect(period.getByRole('button', checkMatch)).toBeDisabled();
        expect(period.getByText('در حال بررسی مدرک صدور…')).toBeVisible();
      }
      fireEvent.click(second().getByRole('button', checkMatch));
      expect(second().getByRole('button', { name: /MATCH-1/ })).toBeEnabled();
      expect(verifyPolicy).toHaveBeenCalledTimes(1);
      expect(verifyPolicy).toHaveBeenCalledWith(
        scope.assetId,
        policyId,
        firstView.token,
        expect.any(FormData),
      );
      expect([...verifyPolicy.mock.calls[0]![3].entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
      ]);
      await act(async () => finish({ ...datedMatch, issuance: 'ISSUED' }));
      for (const period of [first(), second()]) {
        expect(period.getByText(issued)).toBeVisible();
        expect(period.getByText(datedMatch.message)).toBeVisible();
        expect(period.getByRole('button', checkMatch)).toBeEnabled();
      }
      expect(first().queryByText(/MATCH-1/)).toBeNull();
      expect(second().getByText(unavailableIssuance)).toBeVisible();
      expect(second().queryByRole('button', checkMatches)).toBeNull();
      expect(history().getByRole('table', savedComparison).textContent).toBe(terms);
      expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
      expect(readPolicies.mock.calls.map(([, , token]) => token)).toEqual([
        'signed-first-window',
        'signed-second-window',
      ]);
      expect(view.container.innerHTML).not.toMatch(/scoped-policy-snapshot|signed-/);
      expect(sessionStorage.getItem(saved)).toBe(twoReferences);

      view.rerender(page({ ...outage, review: scope }, 'org-b'));
      expect(history().queryByText(issued)).toBeNull();
      expect(history().queryByText(datedMatch.message)).toBeNull();
      expect(history().queryByRole('button', checkMatch)).toBeNull();
    });

    it('retires stale evidence in both views on failure and retries with the other view’s token', async () => {
      verifyPolicy
        .mockResolvedValueOnce({ ...datedMatch, issuance: 'ISSUED' })
        .mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValueOnce({ ...datedMatch, issuance: 'REVOKED' });
      await openPair();
      fireEvent.click(first().getByRole('button', checkMatch));
      await second().findByText(issued);
      fireEvent.click(first().getByRole('button', checkMatch));
      await second().findByText(unavailableIssuance);
      for (const period of [first(), second()]) {
        expect(period.queryByText(issued)).toBeNull();
        expect(period.queryByText(datedMatch.message)).toBeNull();
        expect(period.getByRole('button', checkMatch)).toBeEnabled();
      }
      fireEvent.click(second().getByRole('button', checkMatch));
      await first().findByText(/صدور این بیمه‌نامه لغو شده است/);
      expect(second().getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
      expect(verifyPolicy.mock.calls.map(([, , token]) => token)).toEqual([
        firstView.token,
        firstView.token,
        secondView.token,
      ]);
      expect(readPolicies).toHaveBeenCalledTimes(2);
    });

    it('keeps a changed snapshot separate even with the same policy identifier and label', async () => {
      verifyPolicy.mockResolvedValueOnce({ ...datedMatch, issuance: 'ISSUED' });
      await openPair(
        [firstMatch],
        [
          {
            ...secondMatch,
            verificationRefresh: { ...secondView, receiptSnapshot: 'updated-policy' },
          },
        ],
      );
      fireEvent.click(second().getByRole('button', checkMatch));
      await second().findByText(issued);
      expect(first().getByText(unavailableIssuance)).toBeVisible();
      expect(first().queryByText(datedMatch.message)).toBeNull();
    });

    it('mirrors batch outcomes without adding the other receipt’s policies to the request', async () => {
      verifyPolicies.mockResolvedValueOnce({
        kind: 'RESULTS',
        checks: [
          { policyId, state: { ...datedMatch, issuance: 'ISSUED' } },
          { policyId: receiptTarget(1).policyId, state: { kind: 'UNAVAILABLE' } },
        ],
      });
      await openPair([firstMatch, receiptMatch(1)], [secondMatch, receiptMatch(2)]);
      fireEvent.click(first().getByRole('button', checkMatches));
      await second().findByText(issued);
      expect(first().getByText(issued)).toBeVisible();
      expect(verifyPolicies).toHaveBeenCalledTimes(1);
      expect(verifyPolicies).toHaveBeenCalledWith(
        scope.assetId,
        [{ policyId, token: firstView.token }, receiptTarget(1)],
        expect.any(FormData),
      );
      expect(verifyPolicy).not.toHaveBeenCalled();
      expect(first().getByRole('button', { name: /MATCH-1/ })).toBeEnabled();
      expect(second().getByRole('button', { name: /MATCH-2/ })).toBeEnabled();
      expect(second().getByText(unavailableIssuance)).toBeVisible();
    });

    it('retires the verdict and action in both views when access is refused', async () => {
      verifyPolicy
        .mockResolvedValueOnce({ ...datedMatch, issuance: 'ISSUED' })
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      await openPair();
      fireEvent.click(first().getByRole('button', checkMatch));
      await second().findByText(issued);
      fireEvent.click(second().getByRole('button', checkMatch));
      const refusal = 'بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید.';
      await first().findByText(refusal);
      for (const period of [first(), second()]) {
        expect(period.getByText(refusal)).toBeVisible();
        expect(period.queryByText(issued)).toBeNull();
        expect(period.queryByText(datedMatch.message)).toBeNull();
        expect(period.queryByRole('button', checkMatch)).toBeNull();
      }
    });

    it.each([
      ['fresh', 'signed-fresh-view'],
      ['repeated', secondView.token],
    ] as const)(
      'protects a new lookup with a %s token from the previous check',
      async (_, token) => {
        let finish!: (value: InsuranceActions.VerificationState) => void;
        verifyPolicy.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        await openPair();
        fireEvent.click(first().getByRole('button', checkMatch));
        readPolicies.mockResolvedValueOnce({
          ...foundPolicies,
          policies: [
            {
              ...secondMatch,
              issuance: 'REVOKED',
              verificationRefresh: { ...secondView, token },
            },
          ],
        });
        fireEvent.click(second().getByRole('button', policyLookup));
        await second().findByText(/صدور این بیمه‌نامه لغو شده است/);
        await act(async () => finish({ ...datedMatch, issuance: 'ISSUED' }));
        expect(first().getByText(issued)).toBeVisible();
        expect(second().getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
        expect(second().queryByText(datedMatch.message)).toBeNull();
      },
    );
  });

  it('checks each recovered period on demand and retries only the failed policy lookup', async () => {
    sessionStorage.setItem(saved, twoReferences);
    const current = { ...receipt, policyLookup: 'signed-current-window' };
    const earlier = { ...olderReceipt, policyLookup: 'signed-earlier-window' };
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce(earlier);
    readPolicies
      .mockResolvedValueOnce(foundPolicies)
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockResolvedValueOnce({
        ...foundPolicies,
        policies: [
          {
            ...foundPolicy,
            policyNumber: 'POL-14',
            href: '/assets/current?ctx=buyer&policyFocus=policy-def#policy-def',
            status: 'CANCELLED',
            issuance: 'REVOKED',
          },
        ],
      });
    const view = render(page());
    await compareSaved();
    const table = await history().findByRole('table', savedComparison);
    const terms = table.textContent;
    expect(table).toHaveTextContent(formatJalaliDateTime(current.window.validFrom));
    expect(table).toHaveTextContent(formatJalaliDateTime(earlier.window.validFrom));
    const first = within(history().getByRole('group', firstPeriod));
    const second = within(history().getByRole('group', secondPeriod));
    expect(readPolicies).not.toHaveBeenCalled();
    fireEvent.click(first.getByRole('button', policyLookup));
    expect(await first.findByRole('link', { name: /POL-15/ })).toHaveAttribute(
      'href',
      foundPolicy.href,
    );
    expect(first.getByText(/مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند/)).toBeVisible();
    expect(
      first.getByText(/ارتباط آن با شبیه‌سازی، پرداخت یا اعتبار فعلی پوشش را ثابت نمی‌کند/),
    ).toBeVisible();
    expect(second.queryByRole('link')).toBeNull();
    const retry = second.getByRole('button', policyLookup);
    fireEvent.click(retry);
    expect(await second.findByText(/بررسی سوابق ممکن نشد/)).toBeVisible();
    expect(second.queryByRole('link')).toBeNull();
    expect(first.getByRole('link', policyHistory)).toBeVisible();
    fireEvent.click(retry);
    expect(await second.findByRole('link', { name: /POL-14/ })).toBeVisible();
    expect(second.getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
    expect(second.queryByText(/بررسی سوابق ممکن نشد/)).toBeNull();
    expect(second.queryByText(/صدور این بیمه‌نامه را تأیید می‌کند/)).toBeNull();
    expect(first.getByRole('link', { name: /POL-15/ })).toBeVisible();
    expect(first.queryByText(/لغو شده است/)).toBeNull();
    expect(
      readPolicies.mock.calls.map(([asset, policy, token, form]) => [
        asset,
        policy,
        token,
        ...form.entries(),
      ]),
    ).toEqual(
      [current, earlier, earlier].map(({ policyLookup }) => [
        scope.assetId,
        null,
        policyLookup,
        [CSRF_FIELD, scope.csrfToken],
      ]),
    );
    expect(history().getByRole('table', savedComparison).textContent).toBe(terms);
    expect(history().queryByRole('group', savedDifferences)).toBeNull();
    expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
    expect(view.container.innerHTML).not.toMatch(/signed-current-window|signed-earlier-window/);
    expect(sessionStorage.getItem(saved)).toBe(twoReferences);
    expect(action).toHaveBeenCalledTimes(3);
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(verifyPolicy).not.toHaveBeenCalled();

    view.rerender(page({ ...outage, review: scope }, 'org-b'));
    expect(history().queryByRole('button', policyLookup)).toBeNull();
    expect(history().queryByRole('link', policyHistory)).toBeNull();
    expect(history().queryByText(/POL-1[45]/)).toBeNull();
  });

  it('distinguishes equal premiums from a one-rial deductible difference on equivalent UTC dates', async () => {
    sessionStorage.setItem(saved, twoReferences);
    const first = {
      ...receipt,
      offer: { ...receipt.offer, deductibleMinor: '9223372036854775806' },
    };
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({
        ...olderReceipt,
        window: {
          ...coverageWindow,
          validFrom: '2027-01-11T00:00:00.000Z',
          validTo: '2028-01-11T00:00:00.000Z',
        },
        offer: { ...receipt.offer, deductibleMinor: '9223372036854775807' },
      });
    render(page());
    await compareSaved();
    const table = within(await history().findByRole('table', savedComparison));
    const premiums = within(table.getByRole('row', { name: /حق بیمهٔ نمونه/ }));
    expect(premiums.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      formatMoney(first.offer.premiumMinor),
      formatMoney(first.offer.premiumMinor),
    ]);
    const row = table.getByRole('row', { name: /فرانشیز نمونه/ });
    expect(
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال', '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال']);
    const differences = within(history().getByRole('group', savedDifferences));
    expect(differences.getByText('حق بیمهٔ دو رسید برابر است.')).toBeVisible();
    expect(
      differences.getByText('فرانشیز رسید شمارهٔ ۲، ۱ ریال بیشتر از رسید شمارهٔ ۱ است.'),
    ).toBeVisible();
    expect(differences.getAllByText(/حق بیمه/)).toHaveLength(1);
    expect(history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action.mock.calls.map(([, , , form]) => [...form.entries()])).toEqual(
      [reference, reference, 'older-reference'].map((ref) => [
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, ref],
      ]),
    );
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it.each([
    ['start', { validFrom: earlierWindow.validFrom }],
    ['end', { validTo: earlierWindow.validTo }],
    ['coverage', { coverage: otherCoverage }],
  ] as const)('withholds both differences when only the %s differs', async (_, change) => {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({
        ...olderReceipt,
        window: { ...coverageWindow, ...change },
      });
    render(page());
    await compareSaved();
    expect(await history().findByRole('table', savedComparison)).toBeVisible();
    expect(history().getByText(/تفاوت مبالغ محاسبه نمی‌شود/)).toBeVisible();
    expect(history().queryByRole('group', savedDifferences)).toBeNull();
    expect(history().queryByText(/بیشتر از رسید|کمتر از رسید|دو رسید برابر/)).toBeNull();
  });

  it.each([1, 2])(
    'withdraws both receipts when access is revoked at status check %i',
    async (step) => {
      sessionStorage.setItem(saved, twoReferences);
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(submit);
      const check = jest.mocked(confirmInsuranceSimulation).mockClear();
      const csrf = jest.mocked(verifyCsrf).mockClear();
      for (let i = 0; i <= step; i++) {
        csrf.mockReturnValueOnce({ ok: true });
        // The scoped status reader returns undefined on lost write permission or FORBIDDEN.
        check.mockResolvedValueOnce(i === step ? undefined : receipt);
      }
      render(page());
      await compareSaved();
      expect(await history().findByText(/مهلت نمایش/)).toBeVisible();
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByRole('group', savedDifferences)).toBeNull();
      expect(history().queryByRole('button', policyLookup)).toBeNull();
      expect(readPolicies).not.toHaveBeenCalled();
      expect(history().queryByText(/ریال|^رسید شبیه‌سازی|دو رسید برابر/)).toBeNull();
      expect(check.mock.calls.map(([, , , ref, operation]) => [ref, operation])).toEqual(
        [reference, reference, 'older-reference']
          .slice(0, step + 1)
          .map((ref) => [ref, 'NEW_SALE_STATUS']),
      );
      expect(csrf).toHaveBeenCalledTimes(step + 1);
      expect(sessionStorage.getItem(saved)).toBe(
        JSON.stringify([step === 1 ? 'older-reference' : reference]),
      );
    },
  );

  it.each([
    ['expired first', { kind: 'UNAVAILABLE' }, undefined, /مهلت نمایش/, ['older-reference']],
    ['expired second', receipt, { kind: 'UNAVAILABLE' }, /مهلت نمایش/, [reference]],
    [
      'CSRF',
      receipt,
      { kind: 'REFUSED', reason: 'CSRF' },
      /فرم معتبر نیست/,
      [reference, 'older-reference'],
    ],
    [
      'unverified',
      receipt,
      { kind: 'RETRY', confirmation: 'opaque' },
      /تأیید رسید فعلاً ممکن نیست/,
      [reference, 'older-reference'],
    ],
  ] as const)(
    'withdraws both sides when verification fails (%s)',
    async (_, first, second, message, kept) => {
      sessionStorage.setItem(saved, twoReferences);
      action.mockResolvedValueOnce(receipt).mockResolvedValueOnce(first);
      if (second) action.mockResolvedValueOnce(second);
      render(page());
      await compareSaved();
      expect(await history().findByText(message)).toBeVisible();
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify(kept) });
      expect(action).toHaveBeenCalledTimes(second ? 3 : 2);
    },
  );

  it.each([1, 2])(
    'rechecks both statuses after lookup %i fails and shows only newly verified terms',
    async (step) => {
      sessionStorage.setItem(saved, twoReferences);
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(submit);
      const check = jest.mocked(confirmInsuranceSimulation).mockReset();
      const csrf = jest.mocked(verifyCsrf).mockReset();
      for (let i = 0; i < step + 3; i++) csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(receipt);
      if (step === 1) check.mockRejectedValueOnce(new Error('offline'));
      else {
        check.mockResolvedValueOnce(receipt).mockResolvedValueOnce({
          kind: 'UNVERIFIED',
          confirmation: 'opaque-provider-response',
        });
      }
      const fresh = { ...receipt, offer: { ...receipt.offer, premiumMinor: '525000' } };
      let finish!: (value: typeof olderReceipt) => void;
      check.mockResolvedValueOnce(fresh).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const view = render(page());
      await compareSaved();
      const retry = await history().findByRole('button', retryComparison);
      expect(history().queryByText(/ریال|^رسید شبیه‌سازی|ابتدا یکی از رسیدها/)).toBeNull();
      expect(view.container.innerHTML).not.toMatch(/opaque-|older-reference/);
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
      await act(async () => {
        fireEvent.click(retry);
      });
      expect(history().getByText(/در حال بررسی رسید/)).toBeVisible();
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByText(/ریال/)).toBeNull();
      await act(async () => {
        finish(olderReceipt);
      });
      const table = history().getByRole('table', savedComparison);
      expect(table).toHaveTextContent(formatMoney(fresh.offer.premiumMinor));
      expect(table).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect(table).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(history().queryByRole('button', retryComparison)).toBeNull();
      const refs = [reference, reference, 'older-reference'].slice(0, step + 1);
      refs.push(reference, 'older-reference');
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        refs.map((ref) => [scope.assetId, null, ref, 'NEW_SALE_STATUS']),
      );
      expect(csrf).toHaveBeenCalledTimes(refs.length);
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    },
  );

  it.each([1, 2])('ends the retry if receipt %i expires during recheck', async (step) => {
    sessionStorage.setItem(saved, twoReferences);
    action.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('offline'));
    if (step === 2) action.mockResolvedValueOnce(receipt);
    action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(page());
    await compareSaved();
    fireEvent.click(await history().findByRole('button', retryComparison));
    expect(await history().findByText(/مهلت نمایش/)).toBeVisible();
    expect(history().queryByRole('button', retryComparison)).toBeNull();
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(step + 2);
    expect(sessionStorage.getItem(saved)).toBe(
      JSON.stringify([step === 1 ? 'older-reference' : reference]),
    );
  });

  it.each(['buyer change', 'expiry'])(
    'withdraws a partially verified sale pair on %s',
    async (scenario) => {
      sessionStorage.setItem(saved, twoReferences);
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference })
        .mockResolvedValueOnce(olderReceipt);
      const view = render(page());
      await compareSaved();
      const missing = { name: /^تلاش دوباره برای بررسی رسید شمارهٔ ۱/ };
      const button = await history().findByRole('button', missing);
      expect(view.container).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByRole('button', olderChoice)).toBeNull();
      expect(refreshOffers).not.toHaveBeenCalled();
      if (scenario === 'buyer change') {
        view.rerender(page({ ...outage, review: scope }, 'org-b'));
        view.rerender(page());
        expect(action).toHaveBeenCalledTimes(3);
      } else {
        action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
        fireEvent.click(button);
        expect(await history().findByText(/مهلت نمایش/)).toBeVisible();
        expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(['older-reference']));
        expect(action.mock.calls.map(([, , , form]) => [...form.entries()])).toEqual(
          [reference, reference, 'older-reference', reference].map((ref) => [
            [CSRF_FIELD, review.csrfToken],
            [NEW_SALE_STATUS_FIELD, ref],
          ]),
        );
      }
      expect(history().queryByRole('button', missing)).toBeNull();
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByRole('group', savedDifferences)).toBeNull();
      expect(history().queryByText(/ریال/)).toBeNull();
    },
  );

  it.each([receipt, { kind: 'UNAVAILABLE' }] as const)(
    'ignores a late $kind retry when the verified sale receipt disappeared and returned mid-read',
    async (result) => {
      sessionStorage.setItem(saved, twoReferences);
      let finish!: (value: typeof result) => void;
      action
        .mockResolvedValueOnce(receipt)
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference })
        .mockResolvedValueOnce(olderReceipt)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
      render(page());
      await compareSaved();
      const missing = { name: /^تلاش دوباره برای بررسی رسید شمارهٔ ۱/ };
      fireEvent.click(await history().findByRole('button', missing));
      expect(await history().findByText(/در حال بررسی رسید/)).toBeVisible();
      for (const refs of [reference, twoReferences]) {
        sessionStorage.setItem(saved, refs);
        act(() => {
          window.dispatchEvent(new Event('pageshow'));
        });
      }
      await act(async () => {
        finish(result);
      });
      expect(sessionStorage.getItem(saved)).toBe(twoReferences);
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByRole('group', savedDifferences)).toBeNull();
      expect(history().queryByRole('button', missing)).toBeNull();
      expect(history().queryByText(/ریال/)).toBeNull();
      expect(action).toHaveBeenCalledTimes(4);
    },
  );

  it('forgets a failed selection on organization change even with identical saved references', async () => {
    sessionStorage.setItem(saved, twoReferences);
    action.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('offline'));
    const view = render(page());
    await compareSaved();
    expect(await history().findByRole('button', retryComparison)).toBeEnabled();
    view.rerender(page({ ...outage, review: scope }, 'org-b'));
    expect(history().getAllByRole('button', { name: /نمایش رسید/ })).toHaveLength(2);
    expect(history().queryByRole('button', retryComparison)).toBeNull();
    expect(history().queryByText(/ریال|تأیید رسید فعلاً ممکن نیست/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('discards both sets of terms when one reference disappears and returns', async () => {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(olderReceipt);
    render(page());
    await compareSaved();
    expect(await history().findByRole('table', savedComparison)).toBeVisible();
    sessionStorage.setItem(saved, reference);
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    sessionStorage.setItem(saved, twoReferences);
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().getAllByRole('button', { name: /نمایش رسید/ })).toHaveLength(2);
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('drops the comparison during pending recovery and does not restore stale terms afterward', async () => {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(olderReceipt);
    render(page());
    await compareSaved();
    expect(await history().findByRole('table', savedComparison)).toBeVisible();
    sessionStorage.setItem(slot, 'pending-request');
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    expect(history().queryByRole('button', { name: /نمایش رسید/ })).toBeNull();
    sessionStorage.removeItem(slot);
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(history().getAllByRole('button', { name: /نمایش رسید/ })).toHaveLength(2);
    expect(history().queryByText(/ریال/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
  });

  it.each([1, 2])(
    'ignores a late reply at step %i after switching organizations with copied references',
    async (step) => {
      sessionStorage.setItem(saved, twoReferences);
      sessionStorage.setItem('rasta:insurance:other-org:receipt', twoReferences);
      let resolve!: (value: typeof olderReceipt) => void;
      action.mockResolvedValueOnce(receipt);
      if (step === 2) action.mockResolvedValueOnce(receipt);
      action.mockReturnValueOnce(
        new Promise((complete) => {
          resolve = complete;
        }),
      );
      const view = render(page());
      await compareSaved();
      expect(await history().findByText(/در حال بررسی رسید/)).toBeVisible();
      expect(action).toHaveBeenCalledTimes(step + 1);
      expect(history().queryByText(/ریال/)).toBeNull();
      view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
      await act(async () => {
        resolve(olderReceipt);
      });
      expect(history().queryByRole('table', savedComparison)).toBeNull();
      expect(history().queryByText(/ریال/)).toBeNull();
      expect(history().getAllByRole('button', { name: /نمایش رسید/ })).toHaveLength(2);
      expect(action).toHaveBeenCalledTimes(step + 1);
      expect(sessionStorage.getItem(saved)).toBe(twoReferences);
    },
  );

  it('expires only the selected entry and filters duplicate and malformed references', async () => {
    sessionStorage.setItem(
      saved,
      JSON.stringify(['new', 'old', 'old', {}, null, '', 'x'.repeat(2049)]),
    );
    action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce(receipt);
    render(page());
    const buttons = history().getAllByRole('button', { name: /نمایش رسید/ });
    expect(buttons).toHaveLength(2);
    await act(async () => {
      fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۲' }));
    });
    expect(await history().findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
    expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(['new']));
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(action.mock.calls.map(([, , , form]) => form.get(NEW_SALE_STATUS_FIELD))).toEqual([
      'old',
      'new',
    ]);
  });

  it('promotes pending status once and retains at most ten newest distinct references', async () => {
    const previous = Array.from({ length: 10 }, (_, index) => 'ref-' + index);
    sessionStorage.setItem(saved, JSON.stringify(previous));
    for (const pending of ['latest', 'ref-5']) {
      sessionStorage.setItem(slot, pending);
      action.mockResolvedValueOnce(receipt);
      const view = render(page());
      expect(history().queryByRole('button', { name: /نمایش رسید/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' }));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      expect(history().getAllByRole('button', { name: /نمایش رسید/ })).toHaveLength(10);
      view.unmount();
    }
    expect({ ...sessionStorage }).toEqual({
      [saved]: JSON.stringify([
        'ref-5',
        'latest',
        ...previous.slice(0, 9).filter((ref) => ref !== 'ref-5'),
      ]),
    });
  });

  it('only reads status on demand after reload with no policies or fresh offers', async () => {
    action.mockResolvedValueOnce(receipt);
    render(page()).unmount();
    const view = render(page());
    expect(history().getByText('بیمه‌نامه‌ای ثبت نشده')).toBeVisible();
    expect(screen.queryByText(/ریال/)).toBeNull();
    expect(view.container.innerHTML).not.toContain(reference);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().getByRole('link', freshSale)).toBeVisible();
    expect(screen.queryByRole('group', renewalComparison)).toBeNull();
    expect(history().getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(
      history().getByText('هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(
      action.mock.calls.map(([asset, id, previous, form]) => [
        asset,
        id,
        previous,
        ...form.entries(),
      ]),
    ).toEqual([
      [
        scope.assetId,
        null,
        { kind: 'IDLE' },
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, reference],
      ],
    ]);
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
    view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
  });

  const refreshed = (sampleB: SaleOffers['sampleB'], window: CoverageWindow = coverageWindow) =>
    page({
      kind: 'OK',
      data: { source: 'FIXTURE', window, offers: { sampleA: offer, sampleB } },
      review: { ...scope, tokens: review.tokens },
    });

  const recentChoice = { name: /مقایسهٔ انتخاب رسید شمارهٔ ۱ / };
  const olderChoice = { name: /مقایسهٔ انتخاب رسید شمارهٔ ۲ / };
  const bothChoice = { name: /^مقایسهٔ هر دو رسید با پیشنهادهای تازه$/ };
  const changedOffer = { ...offer, premiumMinor: '510001', deductibleMinor: '35001' };
  const currentOffers = {
    kind: 'COMPARISON',
    quote: {
      source: 'FIXTURE',
      window: coverageWindow,
      offers: { sampleA: offer, sampleB: changedOffer },
    },
    tokens: { sampleA: 'current-a', sampleB: 'current-b' },
  } as const;

  async function openSaleComparison(): Promise<ReturnType<typeof render>> {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(olderReceipt);
    const view = render(refreshed(preview.offers.sampleB));
    await compareSaved();
    expect(await history().findByRole('table', savedComparison)).toBeVisible();
    expect(history().getByRole('button', recentChoice)).toHaveTextContent(samples.sampleB);
    expect(history().getByRole('button', olderChoice)).toHaveTextContent(samples.sampleA);
    expect(refreshOffers).not.toHaveBeenCalled();
    return view;
  }

  async function openPartialSale(missing: 'recent' | 'older'): Promise<ReturnType<typeof render>> {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(
        missing === 'recent' ? { kind: 'RETRY', confirmation: reference } : receipt,
      )
      .mockResolvedValueOnce(
        missing === 'older' ? { kind: 'RETRY', confirmation: 'older-reference' } : olderReceipt,
      );
    const view = render(refreshed(preview.offers.sampleB));
    await compareSaved();
    const verified = missing === 'recent' ? olderChoice : recentChoice;
    expect(history().queryByRole('button', bothChoice)).toBeNull();
    expect(history().getByRole('button', verified)).toHaveTextContent(
      missing === 'recent' ? samples.sampleA : samples.sampleB,
    );
    expect(
      history().queryByRole('button', missing === 'recent' ? recentChoice : olderChoice),
    ).toBeNull();
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    expect(
      history().getByRole('button', { name: /^تلاش دوباره برای بررسی رسید شمارهٔ/ }),
    ).toHaveTextContent(missing === 'recent' ? 'شمارهٔ ۱' : 'شمارهٔ ۲');
    expect(refreshOffers).not.toHaveBeenCalled();
    return view;
  }

  it('reopens only the verified older sale and simulates only after a fresh review and explicit confirmation', async () => {
    const view = await openPartialSale('recent');
    refreshOffers.mockResolvedValueOnce(currentOffers);
    const fresh = {
      ...freshSecond,
      sample: 'sampleA',
      offer,
      confirmation: 'fresh-a',
      recoveryReference: 'status-a',
    } as const;
    action
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...receipt, sample: 'sampleA', offer });
    fireEvent.click(history().getByRole('button', olderChoice));
    const select = await screen.findByRole('button', {
      name: 'انتخاب پیشنهاد تازهٔ ' + samples.sampleA + ' برای بررسی',
    });
    expect(
      refreshOffers.mock.calls.map(([asset, policy, key, form]) => [asset, policy, key, ...form]),
    ).toEqual([[scope.assetId, null, scope.recoveryKey, [CSRF_FIELD, scope.csrfToken]]]);
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveFocus();
    expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۲');
    expect(prior).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
    expect(prior).toHaveTextContent(formatMoney(offer.premiumMinor));
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(select);
    expect(action).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
    const explicit = await screen.findByRole('button', confirm);
    expect(action).toHaveBeenCalledTimes(4);
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, currentOffers.tokens.sampleA],
    ]);
    expect(
      history().getByRole('button', { name: /^تلاش دوباره برای بررسی رسید شمارهٔ ۱/ }),
    ).toBeEnabled();
    expect(view.container.innerHTML).not.toMatch(/opaque-history-status|older-reference|status-a/);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    await act(async () => {
      fireEvent.click(explicit);
    });
    expect(action).toHaveBeenCalledTimes(5);
    expect([...reviewCall(4)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [SUBMISSION_FIELD, fresh.confirmation],
    ]);
    const sale = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی بیمه' }));
    expect(sale.getByText('رسید شبیه‌سازی ' + samples.sampleA)).toBeVisible();
    expect(
      sale.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect({ ...sessionStorage }).toEqual({
      [saved]: JSON.stringify([fresh.recoveryReference, reference, 'older-reference']),
    });
    expect(screen.queryByRole('button', confirm)).toBeNull();
  });

  it.each([
    ['amounts', freshSecond],
    ['period', { ...freshSecond, offer: changedOffer, window: shiftedWindow }],
  ] as const)(
    'rejects stale %s on a partial sale and retries only the missing receipt',
    async (_, stale) => {
      const view = await openPartialSale('older');
      refreshOffers.mockResolvedValueOnce(currentOffers);
      action.mockResolvedValueOnce(stale).mockResolvedValueOnce(olderReceipt);
      fireEvent.click(history().getByRole('button', recentChoice));
      fireEvent.click(await screen.findByRole('button', selectFreshSecond));
      fireEvent.click(screen.getByRole('button', reviewSecond));
      expect(
        await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/),
      ).toBeVisible();
      expect([...reviewCall(3)[3]]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [BASELINE_FIELD, currentOffers.tokens.sampleB],
      ]);
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
      fireEvent.click(
        history().getByRole('button', { name: /^تلاش دوباره برای بررسی رسید شمارهٔ ۲/ }),
      );
      expect(await history().findByRole('table', savedComparison)).toBeVisible();
      expect(action).toHaveBeenCalledTimes(5);
      expect([...reviewCall(4)[3]]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, 'older-reference'],
      ]);
      expect(refreshOffers).toHaveBeenCalledTimes(1);
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    },
  );

  it('refuses a partial sale when the missing reference disappears before the refresh click', async () => {
    await openPartialSale('recent');
    const choice = history().getByRole('button', olderChoice);
    sessionStorage.setItem(saved, JSON.stringify(['older-reference']));
    await act(async () => {
      fireEvent.click(choice);
    });
    expect(history().queryByRole('button', olderChoice)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(sessionStorage.getItem(saved)).toBe(JSON.stringify(['older-reference']));
  });

  it('closes the partial sale on CSRF denial while preserving the missing status retry', async () => {
    const view = await openPartialSale('recent');
    const actual = jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    refreshOffers.mockImplementationOnce(actual.refreshInsuranceComparison);
    jest.mocked(verifyCsrf).mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
    fireEvent.click(history().getByRole('button', olderChoice));
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(history().queryByRole('button', olderChoice)).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(
      history().getByRole('button', { name: /^تلاش دوباره برای بررسی رسید شمارهٔ ۱/ }),
    ).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(3);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  async function confirmFreshSale(choice: typeof recentChoice): Promise<void> {
    const view = await openSaleComparison();
    const original = history().getByRole('table', savedComparison).textContent;
    refreshOffers.mockResolvedValueOnce(currentOffers);
    action
      .mockResolvedValueOnce({ ...freshSecond, offer: changedOffer })
      .mockResolvedValueOnce({ ...receipt, offer: changedOffer });
    fireEvent.click(history().getByRole('button', choice));
    const select = await screen.findByRole('button', selectFreshSecond);
    expect(
      refreshOffers.mock.calls.map(([asset, policy, key, form]) => [asset, policy, key, ...form]),
    ).toEqual([[scope.assetId, null, scope.recoveryKey, [CSRF_FIELD, scope.csrfToken]]]);
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveFocus();
    expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۱');
    expect(prior).toHaveTextContent('مبالغ پیشنهاد تازه با رسید تفاوت دارند');
    if (choice === bothChoice) {
      const recent = within(prior).getByRole('group', { name: 'انتخاب رسید شمارهٔ ۱' });
      const older = within(prior).getByRole('group', { name: 'انتخاب رسید شمارهٔ ۲' });
      expect(recent).toHaveTextContent(formatJalaliDateTime(coverageWindow.validFrom));
      expect(within(recent).getByRole('table')).toBeVisible();
      expect(older).toHaveTextContent(formatJalaliDateTime(earlierWindow.validFrom));
      expect(older).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect(older).toHaveTextContent(formatMoney(offer.premiumMinor));
      expect(older).toHaveTextContent('مبالغ این دو پوشش را نمی‌توان مستقیم مقایسه کرد');
      expect(within(older).queryByRole('table')).toBeNull();
      expect(within(prior).getByText(/پوشش تازهٔ پیشنهادی/)).toBeVisible();
    }
    expect(
      within(prior)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual([
      '۵۱۰٬۰۰۰ ریال',
      '۵۱۰٬۰۰۱ ریال',
      '۱ ریال افزایش',
      '۳۵٬۰۰۰ ریال',
      '۳۵٬۰۰۱ ریال',
      '۱ ریال افزایش',
    ]);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(select);
    expect(screen.getByRole('radio', { name: samples.sampleB })).toHaveFocus();
    expect(action).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewSecond));
    const explicit = await screen.findByRole('button', confirm);
    expect(action).toHaveBeenCalledTimes(4);
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, currentOffers.tokens.sampleB],
    ]);
    expect(history().getByRole('table', savedComparison).textContent).toBe(original);
    expect(view.container.innerHTML).not.toMatch(/opaque-history-status|older-reference|status-b/);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    fireEvent.click(explicit);
    expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect([...reviewCall(4)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [SUBMISSION_FIELD, freshSecond.confirmation],
    ]);
    expect({ ...sessionStorage }).toEqual({
      [saved]: JSON.stringify([freshSecond.recoveryReference, reference, 'older-reference']),
    });
    expect(screen.queryByRole('button', confirm)).toBeNull();
  }

  it('reopens the first sale at fresh prices and requires a separate review and explicit simulation confirmation', () =>
    confirmFreshSale(recentChoice));

  it('compares both receipts with one fresh quote, then requires selection, review and confirmation', () =>
    confirmFreshSale(bothChoice));

  it('keeps both baselines through expiry and a failed refresh, discarding the old selection and tokens', async () => {
    const view = await openSaleComparison();
    refreshOffers
      .mockResolvedValueOnce(currentOffers)
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce({
        ...currentOffers,
        tokens: { sampleA: 'replacement-a', sampleB: 'replacement-b' },
      });
    action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce({
      ...freshSecond,
      sample: 'sampleA',
      offer,
      confirmation: 'fresh-a',
    });
    fireEvent.click(history().getByRole('button', bothChoice));
    fireEvent.click(await screen.findByRole('button', selectFreshSecond));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByText(/بررسی این پیشنهاد در دسترس نیست/)).toBeVisible();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, currentOffers.tokens.sampleB],
    ]);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
    expect(prior).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(prior).not.toHaveTextContent(formatMoney(changedOffer.premiumMinor));
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.innerHTML).not.toMatch(/private-error|current-b|baseline-a|baseline-b/);
    expect(action).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole('button', refreshComparison));
    const chooseFirst = await screen.findByRole('button', {
      name: 'انتخاب پیشنهاد تازهٔ ' + samples.sampleA + ' برای بررسی',
    });
    const retried = within(screen.getByRole('region', previousComparison));
    expect(retried.getByRole('group', { name: 'انتخاب رسید شمارهٔ ۱' })).toHaveTextContent(
      formatMoney(receipt.offer.premiumMinor),
    );
    expect(retried.getByRole('group', { name: 'انتخاب رسید شمارهٔ ۲' })).toHaveTextContent(
      formatMoney(olderReceipt.offer.premiumMinor),
    );
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(chooseFirst);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect([...reviewCall(4)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, 'replacement-a'],
    ]);
    expect(refreshOffers).toHaveBeenCalledTimes(3);
    expect(action).toHaveBeenCalledTimes(5);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it('offers one fresh choice for two receipts from the same insurer', async () => {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ ...olderReceipt, sample: 'sampleB', window: coverageWindow });
    refreshOffers.mockResolvedValueOnce(currentOffers);
    render(refreshed(preview.offers.sampleB));
    await compareSaved();
    fireEvent.click(await history().findByRole('button', bothChoice));
    expect(await screen.findByRole('button', selectFreshSecond)).toBeEnabled();
    const prior = within(screen.getByRole('region', previousComparison));
    expect(prior.getAllByRole('table')).toHaveLength(2);
    expect(prior.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).toHaveBeenCalledTimes(1);
  });

  it('keeps both receipts when a repriced offer leads to fresh alternative terms', async () => {
    await openSaleComparison();
    refreshOffers.mockResolvedValueOnce(currentOffers).mockResolvedValueOnce(currentOffers);
    action.mockResolvedValueOnce({
      kind: 'CHANGED',
      restartToken: 'changed-b',
      repricing: { sample: 'sampleB', original: changedOffer, fresh: receipt.offer },
    });
    fireEvent.click(history().getByRole('button', bothChoice));
    fireEvent.click(await screen.findByRole('button', selectFreshSecond));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'دریافت شرایط تازهٔ پیشنهاد جایگزین ' + samples.sampleA,
      }),
    );
    expect(await screen.findByRole('button', selectFreshSecond)).toBeEnabled();
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
    expect(prior).toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
    expect(within(prior).getAllByRole('button')).toHaveLength(2);
    expect(screen.queryByText(/بررسی پیشنهاد تازهٔ .* در دسترس نیست/)).toBeNull();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(4);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it('rejects a reordered receipt list before reading fresh terms for both', async () => {
    await openSaleComparison();
    const compare = history().getByRole('button', bothChoice);
    sessionStorage.setItem(saved, JSON.stringify(['older-reference', reference]));
    await act(async () => {
      fireEvent.click(compare);
    });
    expect(refreshOffers).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('table', savedComparison)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('retries the older sale without old tokens and lets the buyer review an alternative after withdrawal', async () => {
    const view = await openSaleComparison();
    refreshOffers.mockRejectedValueOnce(new Error('private-error')).mockResolvedValueOnce({
      ...currentOffers,
      quote: {
        ...currentOffers.quote,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: changedOffer },
      },
      tokens: { sampleB: 'only-b' },
    });
    fireEvent.click(history().getByRole('button', olderChoice));
    expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
    expect(screen.getByRole('region', previousComparison)).toHaveTextContent(
      formatMoney(olderReceipt.offer.premiumMinor),
    );
    expect(view.container.innerHTML).not.toMatch(/private-error|baseline-a|baseline-b/);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', refreshComparison));
    const alternative = await screen.findByRole('button', {
      name: 'انتخاب پیشنهاد جایگزین ' + samples.sampleB + ' برای بررسی',
    });
    expect(screen.getByRole('region', previousComparison)).toHaveTextContent(
      'انتخاب رسید شمارهٔ ۲',
    );
    expect(screen.queryByRole('radio', { name: samples.sampleA })).toBeNull();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', reviewSecond)).toBeNull();
    expect(refreshOffers).toHaveBeenCalledTimes(2);
    fireEvent.click(alternative);
    expect(screen.getByRole('radio', { name: samples.sampleB })).toHaveFocus();
    action.mockResolvedValueOnce(freshSecond);
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByText(/اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده/)).toBeVisible();
    expect([...reviewCall(3)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, 'only-b'],
    ]);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    expect(history().getByRole('table', savedComparison)).toBeVisible();
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it('keeps both withdrawn offers read-only and retries only a freshly selected baseline', async () => {
    const view = await openSaleComparison();
    refreshOffers
      .mockResolvedValueOnce({
        ...currentOffers,
        quote: {
          ...currentOffers.quote,
          offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: { status: 'UNAVAILABLE' } },
        },
        tokens: {},
      })
      .mockResolvedValueOnce(currentOffers);
    fireEvent.click(history().getByRole('button', recentChoice));
    expect(await screen.findAllByText(/پیشنهاد تازهٔ .* در دسترس نیست/)).toHaveLength(2);
    expect(screen.queryByRole('button', selectFreshSecond)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole('button', refreshComparison));
    fireEvent.click(await screen.findByRole('button', selectFreshSecond));
    let rejectReview!: (reason: Error) => void;
    action
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectReview = reject;
          }),
      )
      .mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(history().queryByRole('button', recentChoice)).toBeNull();
    expect(history().queryByRole('button', olderChoice)).toBeNull();
    expect(history().queryByRole('link', freshSale)).toBeNull();
    await act(async () => rejectReview(new Error('private-error')));
    const retry = await screen.findByRole('button', retrySecond);
    expect(history().getByRole('button', olderChoice)).toBeEnabled();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.innerHTML).not.toContain('private-error');
    expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    for (const index of [3, 4]) {
      expect([...reviewCall(index)[3]]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [BASELINE_FIELD, currentOffers.tokens.sampleB],
      ]);
    }
    expect(refreshOffers).toHaveBeenCalledTimes(2);
    expect(action).toHaveBeenCalledTimes(5);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it('keeps verified history read-only without a signed new-sale offer', async () => {
    sessionStorage.setItem(saved, twoReferences);
    action
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(olderReceipt);
    render(
      page({
        kind: 'OK',
        data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
        review: scope,
      }),
    );
    await compareSaved();
    expect(await history().findByRole('table', savedComparison)).toBeVisible();
    expect(history().queryByRole('button', recentChoice)).toBeNull();
    expect(history().queryByRole('button', olderChoice)).toBeNull();
    expect(history().getByRole('link', freshSale)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(refreshOffers).not.toHaveBeenCalled();
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
    const link = history().getByRole('link', olderChoice);
    sessionStorage.setItem(saved, reference);
    await act(async () => {
      expect(fireEvent.click(link)).toBe(false);
    });
    expect(history().queryByRole('table', savedComparison)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
  });

  describe('reopening a saved sale comparison without a signed review', () => {
    const originalUrl = window.location.href;
    const older = 'older-reference';
    const check = jest.mocked(confirmInsuranceSimulation);
    const csrf = jest.mocked(verifyCsrf);

    afterEach(() => {
      window.history.replaceState(null, '', originalUrl);
    });

    it.each(['pageshow', 'click'])(
      'discards the verified pair if saved receipt numbers change before choosing (%s)',
      async (trigger) => {
        sessionStorage.setItem(saved, twoReferences);
        action
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(receipt)
          .mockResolvedValueOnce(olderReceipt);
        render(page());
        await compareSaved();
        expect(await history().findByRole('link', olderChoice)).toBeVisible();
        const both = history().getByRole('link', bothChoice);
        const reordered = JSON.stringify([older, reference]);
        sessionStorage.setItem(saved, reordered);
        await act(async () => {
          if (trigger === 'click') expect(fireEvent.click(both)).toBe(false);
          else window.dispatchEvent(new Event('pageshow'));
        });
        expect(history().queryByRole('link', olderChoice)).toBeNull();
        expect(history().queryByRole('link', recentChoice)).toBeNull();
        expect(history().queryByRole('link', bothChoice)).toBeNull();
        expect(history().queryByRole('table', savedComparison)).toBeNull();
        expect({ ...sessionStorage }).toEqual({ [saved]: reordered });
      },
    );

    function openHistory(
      ...results: (typeof receipt | typeof olderReceipt)[]
    ): ReturnType<typeof render> {
      action.mockImplementation(
        jest.requireActual<typeof InsuranceActions>('./insurance-actions').submitInsuranceReview,
      );
      check.mockReset();
      csrf.mockReset();
      jest.mocked(reviewInsuranceQuote).mockClear();
      for (const result of results) {
        csrf.mockReturnValueOnce({ ok: true });
        check.mockResolvedValueOnce(result);
      }
      return render(page());
    }

    async function followChoice(
      view: ReturnType<typeof render>,
      linkName: typeof recentChoice,
      stored: string,
      references: string[],
      positions: number[],
    ): Promise<void> {
      const link = await history().findByRole<HTMLAnchorElement>('link', linkName);
      const href = link.href;
      const url = new URL(href);
      expect(url.pathname).toBe('/assets/' + scope.assetId);
      expect(url.hash).toBe('#insurance-quotes');
      expect([...url.searchParams]).toEqual([
        ['recompare', expect.stringMatching(/^[a-f0-9-]{36}$/)],
        ['ctx', 'org-a'],
      ]);
      expect(history().getByRole<HTMLAnchorElement>('link', freshSale).href).toBe(href);
      const follow = jest.fn();
      document.addEventListener(
        'click',
        (event) => {
          if (!event.defaultPrevented) follow();
          event.preventDefault();
        },
        { once: true },
      );
      fireEvent.click(link);
      expect(follow).toHaveBeenCalledTimes(1);
      expect({ ...sessionStorage }).toEqual({
        [saved]: stored,
        [slot + ':comparison']: JSON.stringify({
          href: url.pathname + url.search + url.hash,
          references,
          positions,
          ...(linkName === bothChoice && { both: true }),
        }),
      });
      expect(localStorage).toHaveLength(0);
      view.unmount();
      window.history.replaceState(null, '', href);
    }

    async function choose(linkName = olderChoice): Promise<void> {
      sessionStorage.setItem(saved, twoReferences);
      const view = openHistory(receipt, receipt, olderReceipt);
      await compareSaved();
      await followChoice(
        view,
        linkName,
        twoReferences,
        [reference, older],
        linkName === olderChoice ? [1, 0] : [0, 1],
      );
    }

    async function chooseSingle(): Promise<void> {
      const view = openHistory(receipt);
      fireEvent.click(history().getByRole('button', show));
      await followChoice(view, recentChoice, reference, [reference], [0]);
    }

    const retrySale = { name: 'بررسی دوبارهٔ رسید برای مقایسه' };
    const comparisonSlot = slot + ':comparison';

    function sessionOutage(): void {
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
    }

    async function pauseSingle(): Promise<ReturnType<typeof render>> {
      await chooseSingle();
      jest.mocked(currentSession).mockClear();
      sessionOutage();
      const view = render(refreshed(changedOffer));
      expect(await screen.findByText(/نشست شما فعلاً در دسترس نیست/)).toBeVisible();
      expect(screen.getByRole('button', retrySale)).toHaveAttribute('type', 'button');
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect(action).toHaveBeenCalledTimes(2);
      expect([...reviewCall(1)[3].entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, reference],
      ]);
      expect(currentSession).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledTimes(1);
      expect({ ...sessionStorage }).toEqual({
        [saved]: reference,
        [comparisonSlot]: JSON.stringify({
          href: location.pathname + location.search + location.hash,
          references: [reference],
          positions: [0],
          retryOnly: true,
        }),
      });
      expect(localStorage).toHaveLength(0);
      return view;
    }

    function expectStatusOnly(...rechecks: string[]): void {
      expectStatusReads(reference, reference, older, ...rechecks);
    }

    function expectStatusReads(...refs: string[]): void {
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        refs.map((ref) => [
          scope.assetId,
          null,
          { kind: 'IDLE' },
          [CSRF_FIELD, scope.csrfToken],
          [NEW_SALE_STATUS_FIELD, ref],
        ]),
      );
      expect(check.mock.calls.map(([, ...args]) => args)).toEqual(
        refs.map((ref) => [scope.assetId, null, ref, 'NEW_SALE_STATUS']),
      );
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      expect(refreshOffers).not.toHaveBeenCalled();
      expect(submitNewSaleRecovery).not.toHaveBeenCalled();
      expect(screen.queryByRole('radio', { checked: true })).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(document.body.innerHTML).not.toMatch(
        /opaque-history-status|older-reference|verified-lookup/,
      );
    }

    it.each(['same page', 'refreshed credentials'])(
      'rechecks only the chosen status after an explicit session retry (%s)',
      async (where) => {
        const view = await pauseSingle();
        const csrfToken = where === 'same page' ? scope.csrfToken : 'refreshed-csrf';
        const updated = page({
          kind: 'OK',
          data: currentOffers.quote,
          review: { ...scope, tokens: currentOffers.tokens, csrfToken },
        });
        if (where === 'refreshed credentials') view.rerender(updated);
        const retry = screen.getByRole('button', retrySale);
        expect(currentSession).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledTimes(2);
        const owner = {
          subject: 'USR_1',
          username: 'owner',
          organizationId: 'ORG_1',
          accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']),
          accessTokenExpiresAt: 2_000_000_000,
          refreshToken: 'test-refresh',
          csrfToken,
          issuedAt: 1_900_000_000,
        };
        jest.mocked(currentSession).mockResolvedValueOnce(owner);
        csrf.mockReturnValueOnce({ ok: true });
        check.mockResolvedValueOnce(receipt);
        fireEvent.click(retry);
        expect(screen.queryByRole('button', retrySale)).toBeNull();
        const prior = await screen.findByRole('region', previousComparison);
        expect(prior).toHaveFocus();
        expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۱');
        for (const terms of [receipt.offer, changedOffer]) {
          expect(prior).toHaveTextContent(formatMoney(terms.premiumMinor));
          expect(prior).toHaveTextContent(formatMoney(terms.deductibleMinor));
        }
        expect(currentSession).toHaveBeenCalledTimes(2);
        expect(csrf).toHaveBeenLastCalledWith(owner, reviewCall(2)[3]);
        expect([...reviewCall(2)[3]]).toEqual([
          [CSRF_FIELD, csrfToken],
          [NEW_SALE_STATUS_FIELD, reference],
        ]);
        expect(check).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenLastCalledWith(
          owner,
          scope.assetId,
          null,
          reference,
          'NEW_SALE_STATUS',
        );
        expect({ ...sessionStorage }).toEqual({ [saved]: reference });
        expect(localStorage).toHaveLength(0);
        expect(document.body.innerHTML).not.toMatch(/opaque-history-status|verified-lookup/);
        expect(screen.queryByRole('radio', { checked: true })).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        view.unmount();
        render(updated);
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(screen.queryByRole('button', retrySale)).toBeNull();
        expect(action).toHaveBeenCalledTimes(3);
        expect(reviewInsuranceQuote).not.toHaveBeenCalled();
        expect(submitNewSaleRecovery).not.toHaveBeenCalled();
        expect(refreshOffers).not.toHaveBeenCalled();
      },
    );

    it.each(['replaced receipt', 'pending sale', 'different link', 'newer choice', 'pageshow'])(
      'discards the paused retry before reading a stale status (%s)',
      async (change) => {
        await pauseSingle();
        if (change === 'replaced receipt') sessionStorage.setItem(saved, older);
        if (change === 'pending sale') sessionStorage.setItem(slot, 'pending-sale');
        if (change === 'different link') window.history.replaceState(null, '', originalUrl);
        if (change === 'newer choice') sessionStorage.setItem(comparisonSlot, 'new-choice');
        if (change === 'pageshow') {
          act(() => {
            sessionStorage.setItem(saved, older);
            window.dispatchEvent(new Event('pageshow'));
            sessionStorage.setItem(saved, reference);
          });
        } else {
          fireEvent.click(screen.getByRole('button', retrySale));
        }
        expect(await screen.findByText(/رسید دوباره تأیید نشد/)).toBeVisible();
        expect(screen.queryByRole('button', retrySale)).toBeNull();
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(sessionStorage.getItem(comparisonSlot)).toBe(
          change === 'newer choice' ? 'new-choice' : null,
        );
        expect(currentSession).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenCalledTimes(1);
      },
    );

    it.each(['before retry', 'during retry', 'history replaced and restored', 'newer choice'])(
      'never shows a stale choice across organization or history changes (%s)',
      async (when) => {
        const view = await pauseSingle();
        let finish!: (value: typeof receipt) => void;
        if (when !== 'before retry') {
          csrf.mockReturnValueOnce({ ok: true });
          check.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          );
          fireEvent.click(screen.getByRole('button', retrySale));
          await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
        }
        if (when === 'newer choice') {
          sessionStorage.setItem(comparisonSlot, 'new-choice');
        } else if (when === 'history replaced and restored') {
          act(() => {
            sessionStorage.setItem(saved, older);
            window.dispatchEvent(new Event('pageshow'));
            sessionStorage.setItem(saved, reference);
            window.dispatchEvent(new Event('pageshow'));
          });
        } else {
          view.rerender(
            page(
              {
                kind: 'OK',
                data: currentOffers.quote,
                review: { ...scope, tokens: currentOffers.tokens, recoveryKey: 'other-org' },
              },
              'org-b',
            ),
          );
        }
        if (when !== 'before retry') await act(async () => finish(receipt));
        if (when === 'newer choice') {
          expect(sessionStorage.getItem(comparisonSlot)).toBe('new-choice');
        }
        expect(screen.queryByRole('button', retrySale)).toBeNull();
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(screen.queryByRole('button', confirm)).toBeNull();
        expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(action).toHaveBeenCalledTimes(when === 'before retry' ? 2 : 3);
        expect(reviewInsuranceQuote).not.toHaveBeenCalled();
      },
    );

    it('drops changed terms on retry without keeping a dispatch credential', async () => {
      await pauseSingle();
      const confirmation = 'dispatch.' + 'x'.repeat(43);
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation });
      fireEvent.click(screen.getByRole('button', retrySale));
      expect(await screen.findByText(/رسید دوباره تأیید نشد/)).toBeVisible();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(screen.queryByRole('button', retrySale)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(document.body.innerHTML).not.toContain(confirmation);
      expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expect(localStorage).toHaveLength(0);
      expect(action).toHaveBeenCalledTimes(3);
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
    });

    it('never copies a signed confirmation from history into a comparison', async () => {
      const confirmation = 'dispatch.' + 'x'.repeat(43);
      sessionStorage.setItem(saved, confirmation);
      openHistory(receipt);
      fireEvent.click(history().getByRole('button', show));
      const link = await history().findByRole('link', recentChoice);
      expect(fireEvent.click(link)).toBe(false);
      expect(await screen.findByText(/انتخاب رسید در این برگه ذخیره نشد/)).toBeVisible();
      expect(sessionStorage.getItem(comparisonSlot)).toBeNull();
      expect(localStorage).toHaveLength(0);
      expect(document.body.innerHTML).not.toContain(confirmation);
      expect(action).toHaveBeenCalledTimes(1);
      expect(reviewInsuranceQuote).not.toHaveBeenCalled();
    });

    it('requires a new click for each outage and retires the retry on CSRF refusal', async () => {
      await pauseSingle();
      sessionOutage();
      fireEvent.click(screen.getByRole('button', retrySale));
      const retry = await screen.findByRole('button', retrySale);
      expect(action).toHaveBeenCalledTimes(3);
      csrf.mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
      fireEvent.click(retry);
      expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
      expect(screen.queryByRole('button', retrySale)).toBeNull();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expect(action).toHaveBeenCalledTimes(4);
      expect(check).toHaveBeenCalledTimes(1);
    });

    it('does not resume a pair as a single receipt after a session outage', async () => {
      await choose();
      sessionOutage();
      render(refreshed(changedOffer));
      expect(await screen.findByText(/نشست شما فعلاً در دسترس نیست/)).toBeVisible();
      expect(screen.queryByRole('button', retrySale)).toBeNull();
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
      expect(action).toHaveBeenCalledTimes(4);
      expect(check).toHaveBeenCalledTimes(3);
    });

    it('rechecks one saved sale after a quote outage and compares both amounts only once', async () => {
      await chooseSingle();
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(receipt);
      const view = render(refreshed(changedOffer));
      const prior = await screen.findByRole('region', previousComparison);
      expect(prior).toHaveFocus();
      expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۱');
      for (const terms of [receipt.offer, changedOffer]) {
        expect(prior).toHaveTextContent(formatMoney(terms.premiumMinor));
        expect(prior).toHaveTextContent(formatMoney(terms.deductibleMinor));
      }
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
      expectStatusReads(reference, reference);
      view.unmount();
      render(refreshed(changedOffer));
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expectStatusReads(reference, reference);
    });

    it('rechecks only the opened sale in a longer history and retires it when the list changes', async () => {
      sessionStorage.setItem(saved, twoReferences);
      const view = openHistory(olderReceipt);
      fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۲' }));
      await followChoice(view, olderChoice, twoReferences, [reference, older], [1]);
      csrf.mockReturnValueOnce({ ok: true });
      check.mockResolvedValueOnce(olderReceipt);
      render(refreshed(changedOffer));
      const prior = await screen.findByRole('region', previousComparison);
      expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۲');
      expect(prior).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      act(() => {
        sessionStorage.setItem(saved, reference);
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expectStatusReads(older, older);
    });

    it('discards an open sale if its saved number changes before choosing', async () => {
      sessionStorage.setItem(saved, twoReferences);
      openHistory(olderReceipt);
      fireEvent.click(history().getByRole('button', { name: show.name + ' شمارهٔ ۲' }));
      const link = await history().findByRole('link', olderChoice);
      const reordered = JSON.stringify([older, reference]);
      sessionStorage.setItem(saved, reordered);
      expect(fireEvent.click(link)).toBe(false);
      await act(async () => {
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(history().queryByRole('link', recentChoice)).toBeNull();
      expect(history().queryByRole('link', olderChoice)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect({ ...sessionStorage }).toEqual({ [saved]: reordered });
      expectStatusReads(older);
    });

    it.each(['replaced', 'pending', 'another organization'])(
      'does not read a single saved sale after its scope changes (%s)',
      async (change) => {
        await chooseSingle();
        if (change === 'replaced') sessionStorage.setItem(saved, older);
        if (change === 'pending') sessionStorage.setItem(slot, 'pending-sale');
        render(
          change === 'another organization'
            ? page(
                {
                  kind: 'OK',
                  data: currentOffers.quote,
                  review: { ...scope, tokens: review.tokens, recoveryKey: 'other-org' },
                },
                'org-b',
              )
            : refreshed(changedOffer),
        );
        await waitFor(() => expect(screen.queryByText(/در حال بررسی دوبارهٔ/)).toBeNull());
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expectStatusReads(reference);
      },
    );

    it.each(['changed terms', 'foreign reference'])(
      'discards a single sale rejected by the scoped status action (%s)',
      async (reason) => {
        await chooseSingle();
        const selected = reason === 'foreign reference' ? 'foreign-sale' : reference;
        if (selected !== reference) {
          sessionStorage.setItem(saved, selected);
          sessionStorage.setItem(
            slot + ':comparison',
            JSON.stringify({
              href: location.pathname + location.search + location.hash,
              references: [selected],
              positions: [0],
            }),
          );
        }
        csrf.mockReturnValueOnce({ ok: true });
        check.mockResolvedValueOnce(
          selected === reference
            ? { kind: 'STATUS_TERMS_CHANGED', confirmation: selected }
            : undefined,
        );
        render(refreshed(changedOffer));
        expect(await screen.findByText(/رسید دوباره تأیید نشد/)).toBeVisible();
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(document.body).not.toHaveTextContent(formatMoney(receipt.offer.premiumMinor));
        expect(document.body.innerHTML).not.toContain('foreign-sale');
        expect({ ...sessionStorage }).toEqual({ [saved]: selected });
        expectStatusReads(reference, selected);
      },
    );

    it('rechecks both saved terms once on reopening and uses the verified amounts and dates', async () => {
      await choose(bothChoice);
      for (const result of [receipt, { ...olderReceipt, window: coverageWindow }]) {
        csrf.mockReturnValueOnce({ ok: true });
        check.mockResolvedValueOnce(result);
      }
      const view = render(refreshed(changedOffer));
      const prior = await screen.findByRole('region', previousComparison);
      expectStatusOnly(reference, older);
      expect(within(prior).getAllByRole('table')).toHaveLength(2);
      expect(within(prior).getByRole('group', { name: 'انتخاب رسید شمارهٔ ۲' })).toHaveTextContent(
        formatMoney('9223372036854275807') + ' کاهش',
      );
      expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
      view.unmount();
      render(refreshed(changedOffer));
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expectStatusOnly(reference, older);
    });

    it.each([
      [recentChoice, '۱', reference, older, receipt, olderReceipt],
      [olderChoice, '۲', older, reference, olderReceipt, receipt],
    ] as const)(
      'rechecks the pair and restores only baseline %s %s once',
      async (link, number, first, second, chosen, other) => {
        await choose(link);
        for (const result of [chosen, other]) {
          csrf.mockReturnValueOnce({ ok: true });
          check.mockResolvedValueOnce(result);
        }
        const view = render(refreshed(changedOffer));
        const prior = await screen.findByRole('region', previousComparison);
        expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ' + number);
        expect(prior).toHaveTextContent(formatMoney(chosen.offer.premiumMinor));
        expect(prior).toHaveTextContent(formatMoney(chosen.offer.deductibleMinor));
        expect(prior).not.toHaveTextContent(formatMoney(other.offer.premiumMinor));
        expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
        expectStatusOnly(first, second);
        view.unmount();
        render(refreshed(changedOffer));
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expectStatusOnly(first, second);
      },
    );

    it.each(['reordered', 'duplicate', 'pending', 'organization', 'different link'])(
      'rejects a stale choice before reading statuses after %s',
      async (change) => {
        await choose();
        if (change === 'reordered')
          sessionStorage.setItem(saved, JSON.stringify([older, reference]));
        if (change === 'duplicate')
          sessionStorage.setItem(
            slot + ':comparison',
            JSON.stringify({
              href: location.pathname + location.search + location.hash,
              references: [reference, older],
              positions: [0, 0],
            }),
          );
        if (change === 'pending') sessionStorage.setItem(slot, 'pending-sale');
        if (change === 'different link')
          window.history.replaceState(
            null,
            '',
            freshInsuranceComparisonHref('org-a', scope.assetId, null),
          );
        render(
          change === 'organization'
            ? page(
                {
                  kind: 'OK',
                  data: currentOffers.quote,
                  review: { ...scope, tokens: review.tokens, recoveryKey: 'other-org' },
                },
                'org-b',
              )
            : refreshed(changedOffer),
        );
        await waitFor(() => expect(screen.queryByText(/در حال بررسی دوبارهٔ دو رسید/)).toBeNull());
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expectStatusOnly();
      },
    );

    it('retires the pair when history changes and returns during a status check', async () => {
      await choose();
      let finish!: (value: typeof olderReceipt) => void;
      csrf.mockReturnValueOnce({ ok: true });
      check.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      render(refreshed(changedOffer));
      await waitFor(() => expect(check).toHaveBeenCalledTimes(4));
      act(() => {
        sessionStorage.setItem(saved, reference);
        window.dispatchEvent(new Event('pageshow'));
        sessionStorage.setItem(saved, twoReferences);
        window.dispatchEvent(new Event('pageshow'));
      });
      await act(async () => finish(olderReceipt));
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(document.body).not.toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expectStatusOnly(older);
    });

    it.each([olderChoice, bothChoice])(
      'drops the first status if the other receipt is refused (%o)',
      async (choice) => {
        await choose(choice);
        csrf
          .mockReturnValueOnce({ ok: true })
          .mockReturnValueOnce({ ok: false, reason: 'MISMATCH' });
        check.mockResolvedValueOnce(olderReceipt);
        render(refreshed(changedOffer));
        expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
        expect(screen.queryByRole('region', previousComparison)).toBeNull();
        expect(document.body).not.toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
        expect(check).toHaveBeenCalledTimes(4);
        expect(action).toHaveBeenCalledTimes(5);
        expect(screen.queryByRole('button', confirm)).toBeNull();
      },
    );
  });

  it('discards an existing confirmation when the buyer chooses the other saved sale', async () => {
    const view = await openSaleComparison();
    refreshOffers.mockResolvedValueOnce(currentOffers).mockResolvedValueOnce({
      ...currentOffers,
      quote: { ...currentOffers.quote, window: earlierWindow },
      tokens: { sampleA: 'latest-a', sampleB: 'latest-b' },
    });
    action.mockResolvedValueOnce({ ...freshSecond, offer: changedOffer });
    fireEvent.click(history().getByRole('button', recentChoice));
    fireEvent.click(await screen.findByRole('button', selectFreshSecond));
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    fireEvent.click(history().getByRole('button', olderChoice));
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.innerHTML).not.toContain(freshSecond.confirmation);
    const selectOlder = await screen.findByRole('button', {
      name: 'انتخاب پیشنهاد تازهٔ ' + samples.sampleA + ' برای بررسی',
    });
    const prior = screen.getByRole('region', previousComparison);
    expect(prior).toHaveTextContent('انتخاب رسید شمارهٔ ۲');
    expect(prior).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
    expect(prior).toHaveTextContent(
      formatMoney(
        (BigInt(olderReceipt.offer.premiumMinor) - BigInt(offer.premiumMinor)).toString(),
      ),
    );
    fireEvent.click(selectOlder);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    action.mockResolvedValueOnce({
      ...freshSecond,
      sample: 'sampleA',
      window: earlierWindow,
      offer,
      confirmation: 'new-confirmation',
    });
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
    expect(await screen.findByRole('button', confirm)).toBeEnabled();
    expect([...reviewCall(4)[3]]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [BASELINE_FIELD, 'latest-a'],
    ]);
    expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(
      'new-confirmation',
    );
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it.each([
    ['session', olderChoice],
    ['organization', olderChoice],
    ['receipts', olderChoice],
    ['session', bothChoice],
    ['organization', bothChoice],
    ['receipts', bothChoice],
    ['silent receipt list', bothChoice],
  ] as const)(
    'drops an outstanding sale comparison when the %s changes (%o)',
    async (change, choice) => {
      let resolve!: (value: InsuranceActions.ComparisonState) => void;
      refreshOffers.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const view = await openSaleComparison();
      fireEvent.click(history().getByRole('button', choice));
      expect(screen.getByText('در حال دریافت پیشنهادهای تازه…')).toBeVisible();
      if (choice === bothChoice) {
        expect(
          within(screen.getByRole('region', previousComparison)).getAllByRole('group'),
        ).toHaveLength(2);
      }
      expect(history().queryByRole('button', recentChoice)).toBeNull();
      const changedList = change === 'receipts' || change === 'silent receipt list';
      if (changedList) {
        sessionStorage.setItem(saved, reference);
        if (change === 'receipts') {
          act(() => {
            window.dispatchEvent(new Event('pageshow'));
          });
        }
      } else if (change === 'session') {
        view.rerender(
          page({
            kind: 'OK',
            data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
            review: { ...scope, csrfToken: 'changed-csrf-token', tokens: review.tokens },
          }),
        );
      } else {
        view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
      }
      await act(async () => resolve(currentOffers));
      expect(screen.queryByRole('region', previousComparison)).toBeNull();
      expect(screen.queryByRole('table', savedComparison)).toBeNull();
      expect(view.container.textContent).not.toContain(
        formatMoney(olderReceipt.offer.premiumMinor),
      );
      expect(view.container.textContent).not.toContain(formatMoney(changedOffer.premiumMinor));
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(action).toHaveBeenCalledTimes(3);
      expect(refreshOffers).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem(saved)).toBe(changedList ? reference : twoReferences);
    },
  );

  it('closes the sale form on a refused comparison without reusing page tokens', async () => {
    const view = await openSaleComparison();
    refreshOffers.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
    fireEvent.click(history().getByRole('button', olderChoice));
    expect(await screen.findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(history().queryByRole('button', recentChoice)).toBeNull();
    expect(history().queryByRole('link', freshSale)).toBeNull();
    expect(screen.queryByRole('region', previousComparison)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
    expect({ ...sessionStorage }).toEqual({ [saved]: twoReferences });
  });

  it('recovers one sale from history after a lost reply and quote outage without redispatch', async () => {
    sessionStorage.removeItem(saved);
    const { submitInsuranceReview: submit } =
      jest.requireActual<typeof InsuranceActions>('./insurance-actions');
    action.mockImplementation(async (...args) => {
      const result = await submit(...args);
      if (args[3].has(SUBMISSION_FIELD)) throw new Error('lost reply');
      return result;
    });
    const session = jest.mocked(currentSession).mockClear();
    const csrf = jest.mocked(verifyCsrf).mockClear();
    const check = jest.mocked(confirmInsuranceSimulation).mockClear();
    csrf
      .mockReturnValueOnce({ ok: true })
      .mockReturnValueOnce({ ok: true })
      .mockReturnValueOnce({ ok: true });
    jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
      ...receipt,
      kind: 'REVIEWED',
      confirmation: 'dispatch',
      recoveryReference: reference,
    });
    check.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt);

    const sale = render(refreshed(preview.offers.sampleB));
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    fireEvent.click(await screen.findByRole('button', confirm));
    const status = { name: 'بررسی وضعیت شبیه‌سازی' };
    expect(await screen.findByRole('button', status)).toBeEnabled();
    expect({ ...sessionStorage }).toEqual({ [slot]: reference });
    sale.unmount();

    const view = render(page());
    expect(action).toHaveBeenCalledTimes(2);
    expect(history().queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect(history().getByText(/نتیجهٔ شبیه‌سازی خرید بیمهٔ جدید مشخص نیست/)).toBeVisible();
    expect(history().queryByRole('link', freshSale)).toBeNull();
    expect(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }).innerHTML).not.toContain(reference);
    fireEvent.click(history().getByRole('button', track));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().getByRole('link', freshSale)).toBeVisible();
    expect(screen.getAllByText(/^رسید شبیه‌سازی/)).toHaveLength(1);
    expect(history().getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(
      history().getByText('هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', status)).toBeNull();
    expect(screen.queryByRole('button', track)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify([reference]) });
    expect([...reviewCall(2)[3].entries()]).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [NEW_SALE_STATUS_FIELD, reference],
    ]);
    expect(check.mock.calls.map(([, ...args]) => args)).toEqual([
      [scope.assetId, null, 'dispatch', 'CONFIRM'],
      [scope.assetId, null, reference, 'NEW_SALE_STATUS'],
    ]);
    expect(session).toHaveBeenCalledTimes(3);
    expect(csrf).toHaveBeenCalledTimes(3);

    view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect(screen.queryByRole('button', track)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
  });

  const pendingSale = 'pending-sale';
  const saleStatus = { name: 'بررسی وضعیت شبیه‌سازی' };
  const priorSale = { name: /^مشاهدهٔ رسید قبلی خرید بیمهٔ جدید شمارهٔ / };
  const secondSale = { name: 'مشاهدهٔ رسید قبلی خرید بیمهٔ جدید شمارهٔ ۲' };

  it.each([track, saleStatus])(
    'lets the owner inspect an earlier sale after a timeout and retry only status via $name',
    async ({ name }) => {
      sessionStorage.setItem(saved, twoReferences);
      const owner = {
        subject: 'USR_1',
        username: 'owner',
        organizationId: 'ORG_1',
        accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']),
        accessTokenExpiresAt: 2_000_000_000,
        refreshToken: 'test-refresh',
        csrfToken: scope.csrfToken,
        issuedAt: 1_900_000_000,
      };
      const requests = [
        [BASELINE_FIELD, review.tokens.sampleB],
        [SUBMISSION_FIELD, 'dispatch'],
        [NEW_SALE_STATUS_FIELD, pendingSale],
        [NEW_SALE_STATUS_FIELD, 'older-reference'],
        [NEW_SALE_STATUS_FIELD, pendingSale],
      ];
      const session = jest.mocked(currentSession).mockClear();
      const csrf = jest.mocked(verifyCsrf).mockClear();
      const { submitInsuranceReview: submit } =
        jest.requireActual<typeof InsuranceActions>('./insurance-actions');
      action.mockImplementation(async (...args) => {
        session.mockResolvedValueOnce(owner);
        csrf.mockReturnValueOnce({ ok: true });
        return submit(...args);
      });
      jest.mocked(reviewInsuranceQuote).mockResolvedValueOnce({
        ...receipt,
        kind: 'REVIEWED',
        confirmation: 'dispatch',
        recoveryReference: pendingSale,
      });
      const check = jest.mocked(confirmInsuranceSimulation).mockReset();
      check
        .mockRejectedValueOnce(new Error('confirmation timeout'))
        .mockRejectedValueOnce(new Error('status timeout'))
        .mockResolvedValueOnce(olderReceipt)
        .mockResolvedValueOnce(receipt);

      const sale = render(refreshed(preview.offers.sampleB));
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
      fireEvent.click(await screen.findByRole('button', confirm));
      expect(await screen.findByRole('button', saleStatus)).toBeEnabled();
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      const unresolved = { [slot]: pendingSale, [saved]: twoReferences };
      expect({ ...sessionStorage }).toEqual(unresolved);
      sale.unmount();

      const { container } = render(page());
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name }));
      const earlier = await screen.findByRole('button', secondSale);
      expect(screen.getAllByRole('button', priorSale)).toHaveLength(2);
      expect(screen.getByText(/نتیجهٔ درخواست در انتظار هنوز مشخص نیست/)).toBeVisible();
      expect(action).toHaveBeenCalledTimes(3);
      expect(container).not.toHaveTextContent(/ریال|رسید شبیه‌سازی/);
      fireEvent.click(earlier);
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleA)).toBeVisible();
      expect(container).toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect(
        screen.getByText('هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.'),
      ).toBeVisible();
      expect(container.innerHTML).not.toMatch(/older-reference|opaque-history-status/);
      expect(screen.queryByRole('link', renewalRecord)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(screen.queryByRole('radio')).toBeNull();
      expect({ ...sessionStorage }).toEqual(unresolved);

      fireEvent.click(screen.getByRole('button', { name }));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      expect(container).not.toHaveTextContent(formatMoney(olderReceipt.offer.premiumMinor));
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      expect(screen.queryByRole('button', track)).toBeNull();
      expect(screen.queryByRole('button', saleStatus)).toBeNull();
      expect({ ...sessionStorage }).toEqual({
        [saved]: JSON.stringify([pendingSale, reference, 'older-reference']),
      });
      expect(
        action.mock.calls.map(([asset, policy, previous, form]) => [
          asset,
          policy,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        requests.map((entry) => [
          scope.assetId,
          null,
          { kind: 'IDLE' },
          [CSRF_FIELD, scope.csrfToken],
          entry,
        ]),
      );
      expect(session).toHaveBeenCalledTimes(requests.length);
      expect(csrf).toHaveBeenCalledTimes(requests.length);
      expect(check.mock.calls).toEqual([
        [owner, scope.assetId, null, 'dispatch', 'CONFIRM'],
        [owner, scope.assetId, null, pendingSale, 'NEW_SALE_STATUS'],
        [owner, scope.assetId, null, 'older-reference', 'NEW_SALE_STATUS'],
        [owner, scope.assetId, null, pendingSale, 'NEW_SALE_STATUS'],
      ]);
    },
  );

  it.each([track, saleStatus])(
    'hides stale and foreign sale terms while $name remains pending',
    async ({ name }) => {
      const foreign = 'opaque-foreign-sale';
      sessionStorage.setItem(slot, pendingSale);
      sessionStorage.setItem(
        saved,
        JSON.stringify([pendingSale, foreign, 'older-reference', foreign]),
      );
      const stored = { ...sessionStorage };
      let finish!: (value: typeof olderReceipt) => void;
      action
        .mockRejectedValueOnce(new Error('status timeout'))
        .mockResolvedValueOnce(olderReceipt)
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' })
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
      const view = render(page());
      fireEvent.click(screen.getByRole('button', { name }));
      fireEvent.click(await screen.findByRole('button', secondSale));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleA)).toBeVisible();
      const buttons = screen.getAllByRole('button', priorSale);
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]!);
      expect(await screen.findByText(/رسید در دسترس نیست/)).toBeVisible();
      expect(view.container.innerHTML).not.toContain(foreign);
      expect(view.container).not.toHaveTextContent(/ریال|رسید شبیه‌سازی/);
      expect({ ...sessionStorage }).toEqual(stored);
      fireEvent.click(screen.getByRole('button', secondSale));
      expect(await screen.findByText(/برای این ورود هیچ سازمانی انتخاب نشده است/)).toBeVisible();
      expect(view.container).not.toHaveTextContent(/ریال|رسید شبیه‌سازی/);
      expect(screen.getByRole('button', { name })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', secondSale));
      expect(await screen.findByText('در حال بررسی رسید قبلی…')).toBeVisible();
      view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
      await act(async () => finish(olderReceipt));
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      expect(view.container).not.toHaveTextContent(/ریال|رسید شبیه‌سازی/);
      expect({ ...sessionStorage }).toEqual(stored);
      expect(action.mock.calls.map(([, , , form]) => form.get(NEW_SALE_STATUS_FIELD))).toEqual([
        pendingSale,
        'older-reference',
        foreign,
        'older-reference',
        'older-reference',
      ]);
    },
  );

  it.each([track, saleStatus])(
    'keeps one earlier sale optional and clears it when removed during $name',
    async ({ name }) => {
      sessionStorage.setItem(slot, pendingSale);
      action
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: pendingSale })
        .mockResolvedValueOnce(receipt);
      render(page());
      fireEvent.click(screen.getByRole('button', { name }));
      const summary = await screen.findByText('رسید قبلی خرید بیمهٔ جدید');
      expect(screen.queryByText(/^پیگیری رسید تمدید با شناسه/)).toBeNull();
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      fireEvent.click(summary);
      const earlier = await screen.findByRole('button', priorSale);
      expect(action).toHaveBeenCalledTimes(1);
      fireEvent.click(earlier);
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      act(() => {
        sessionStorage.removeItem(saved);
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
      expect(screen.getByRole('button', { name })).toBeEnabled();
      expect({ ...sessionStorage }).toEqual({ [slot]: pendingSale });
      expect(action).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { kind: 'UNVERIFIED', confirmation: 'pending' },
    { kind: 'STATUS_TERMS_CHANGED', confirmation: 'pending' },
    { kind: 'UNAVAILABLE' },
    { kind: 'REFUSED', reason: 'CSRF' },
  ] as const)(
    'keeps the original sale pending after $kind without exposing older terms',
    async (result) => {
      sessionStorage.setItem(slot, 'pending');
      action.mockResolvedValueOnce(result);
      render(page());
      fireEvent.click(history().getByRole('button', track));
      const message = result.kind === 'REFUSED' ? /فرم معتبر نیست/ : /تأیید رسید فعلاً ممکن نیست/;
      expect(await history().findByText(message)).toBeVisible();
      expect(history().getByRole('button', track)).toBeEnabled();
      expect(history().queryByRole('button', show)).toBeNull();
      expect(screen.queryByRole('button', priorSale)).toBeNull();
      expect(screen.queryByText('رسید قبلی خرید بیمهٔ جدید')).toBeNull();
      expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect({ ...sessionStorage }).toEqual({ [slot]: 'pending', [saved]: reference });
      expect(action).toHaveBeenCalledTimes(1);
      expect([...reviewCall(0)[3].entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, 'pending'],
      ]);
    },
  );

  it('returns to fresh offers after history resolves the pending sale without selecting one', async () => {
    sessionStorage.setItem(slot, reference);
    action.mockResolvedValueOnce(receipt);
    render(refreshed(preview.offers.sampleB));
    fireEvent.click(history().getByRole('button', track));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
    expect(screen.getByRole('radio', { name: samples.sampleB })).not.toBeChecked();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.getAllByText(/^رسید شبیه‌سازی/)).toHaveLength(1);
    expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify([reference]) });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('drops pending sale access and ignores a late status reply after switching tenants', async () => {
    sessionStorage.setItem(slot, 'pending');
    let resolve!: (value: InsuranceActions.InsuranceReviewState) => void;
    action.mockReturnValueOnce(
      new Promise((complete) => {
        resolve = complete;
      }),
    );
    const view = render(page());
    fireEvent.click(history().getByRole('button', track));
    expect(history().getByRole('button', track)).toBeDisabled();
    view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
    expect(screen.queryByRole('button', track)).toBeNull();
    expect(screen.queryByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeNull();
    await act(async () => {
      resolve(receipt);
    });
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [slot]: 'pending', [saved]: reference });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([show, reopen])(
    'links only visible active policies intersecting the verified sale via $name',
    async ({ name }) => {
      const policy = (id: string, validFrom: string, validTo: string) => ({
        ...preview.current,
        id,
        validFrom,
        validTo,
        status: 'ACTIVE' as const,
        policyNumber: 'number-' + id,
        insurerName: 'بیمهٔ نمونه',
        historyAnchor: 'policy-opaque-' + id,
        daysUntilExpiry: 1,
      });
      const { validFrom, validTo } = earlierWindow;
      const inside = policy('inside', validFrom, coverageWindow.validFrom);
      const rows = [
        inside,
        policy('partial', '2028-01-09T23:59:59Z', coverageWindow.validTo),
        policy('before', preview.current.validFrom, validFrom),
        policy('fresh', validTo, coverageWindow.validTo),
        { ...policy('body', validFrom, validTo), coverage: 'BODY' },
        { ...policy('cancelled', validFrom, validTo), status: 'CANCELLED' as const },
        { ...policy('expired', validFrom, validTo), status: 'EXPIRED' as const },
      ];
      const withPolicies = (data: typeof rows) => (
        <AssetRecords
          now={new Date('2027-01-10T08:00:00Z')}
          inspections={{ kind: 'OK', data: [] }}
          policies={{ kind: 'OK', data }}
          quoteLinks={{ assetId: scope.assetId, context: 'org-a', requireSelection: true }}
          quotes={{
            kind: 'OK',
            data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
            review: { ...scope, tokens: review.tokens },
          }}
        />
      );
      action.mockResolvedValueOnce({ ...receipt, window: earlierWindow });
      const view = render(withPolicies(rows));
      const overlaps = { name: 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ رسید شبیه‌سازی' };
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name }));
      expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      expectShiftedPeriods(
        screen.getByRole('group', proposedPeriods),
        earlierWindow,
        coverageWindow,
      );
      const list = within(screen.getByRole('list', overlaps));
      expect(list.getAllByRole('listitem')).toHaveLength(2);
      for (const id of ['inside', 'partial']) {
        expect(list.getByRole('link', { name: new RegExp('number-' + id) })).toHaveAttribute(
          'href',
          `/assets/AST-TEST?policyFocus=policy-opaque-${id}&ctx=org-a#policy-opaque-${id}`,
        );
      }
      expect(
        screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();

      const sharedNumber = 'number-shared';
      const reordered = rows
        .map((row) =>
          row.id === 'inside' || row.id === 'partial'
            ? { ...row, policyNumber: sharedNumber }
            : row,
        )
        .reverse();
      const sharedLink = { name: new RegExp(`شمارهٔ ${sharedNumber}$`) };
      const insideHref =
        '/assets/AST-TEST?policyFocus=policy-opaque-inside&ctx=org-a#policy-opaque-inside';
      const partialHref =
        '/assets/AST-TEST?policyFocus=policy-opaque-partial&ctx=org-a#policy-opaque-partial';

      view.rerender(withPolicies(reordered));
      const refreshedList = within(screen.getByRole('list', overlaps));
      expect(refreshedList.getAllByRole('link')).toHaveLength(2);
      expect(
        refreshedList
          .getAllByRole('link', sharedLink)
          .map((link) => link.getAttribute('href'))
          .sort(),
      ).toEqual([insideHref, partialHref]);

      view.rerender(withPolicies(reordered.filter((row) => row.id !== 'inside')));
      const remainingList = within(screen.getByRole('list', overlaps));
      expect(remainingList.getAllByRole('link')).toHaveLength(1);
      expect(remainingList.getByRole('link', sharedLink)).toHaveAttribute('href', partialHref);

      view.rerender(withPolicies(rows.slice(2)));
      expect(screen.queryByRole('list', overlaps)).toBeNull();
      expect(screen.getByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
      expect(screen.queryByRole('button', confirm)).toBeNull();
      expect(confirmInsuranceSimulation).not.toHaveBeenCalled();
      expect(action.mock.calls.map(([, , , form]) => [...form.entries()])).toEqual([
        [
          [CSRF_FIELD, scope.csrfToken],
          [NEW_SALE_STATUS_FIELD, reference],
        ],
      ]);
      expect({ ...sessionStorage }).toEqual({ [saved]: reference });
    },
  );

  it('explains shifted new-sale periods even when only the alternative is available', async () => {
    action.mockResolvedValueOnce({ ...receipt, window: earlierWindow });
    const view = render(page());
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().queryByRole('group', proposedPeriods)).toBeNull();

    view.rerender(refreshed({ ...offer, premiumMinor: '510001' }));
    expectShiftedPeriods(
      history().getByRole('group', proposedPeriods),
      earlierWindow,
      coverageWindow,
    );
    expect(history().queryByRole('table', receiptComparison)).toBeNull();
    expect(history().queryByText(/افزایش|کاهش|۵۱۰٬۰۰۱/)).toBeNull();
    expect(history().getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(
      history().getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();

    view.rerender(refreshed({ status: 'UNAVAILABLE' }));
    expectShiftedPeriods(
      history().getByRole('group', proposedPeriods),
      earlierWindow,
      coverageWindow,
    );
    expect(history().queryByRole('table', receiptComparison)).toBeNull();
    expect(history().getByText(formatJalaliDateTime(earlierWindow.validFrom))).toBeVisible();
    expect(action.mock.calls.map(([, , , form]) => [...form.entries()])).toEqual([
      [
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, reference],
      ],
    ]);
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
  });

  it('compares each available sample with equivalent dates without changing the receipt', async () => {
    action.mockResolvedValueOnce({
      ...receipt,
      window: {
        ...coverageWindow,
        validFrom: '2027-01-11T00:00:00.000Z',
        validTo: '2028-01-11T00:00:00.000Z',
      },
    });
    const view = render(page());
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().queryByRole('table', receiptComparison)).toBeNull();

    view.rerender(refreshed({ ...offer, premiumMinor: '510001', deductibleMinor: '0' }));
    expect(history().queryByRole('group', proposedPeriods)).toBeNull();
    const table = within(history().getByRole('table', receiptComparison));
    const amounts = (name: RegExp) =>
      within(table.getByRole('row', { name }))
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(amounts(/حق بیمه/)).toEqual(['۵۱۰٬۰۰۰ ریال', '۵۱۰٬۰۰۱ ریال', '۱ ریال افزایش']);
    expect(amounts(/فرانشیز/)).toEqual(['۳۵٬۰۰۰ ریال', '۰ ریال', '۳۵٬۰۰۰ ریال کاهش']);
    const alternative = history().getByRole('table', alternativeComparison);
    expect(alternative).toHaveAccessibleName(
      `مقایسهٔ رسید شبیه‌سازی ${samples.sampleB} با پیشنهاد جایگزین ${samples.sampleA} در همان دورهٔ پوشش`,
    );
    expect(within(alternative).getByRole('row', { name: /حق بیمه/ })).toHaveTextContent(
      '۱۰٬۰۰۰ ریال کاهش',
    );
    expect(within(alternative).getByRole('row', { name: /فرانشیز/ })).toHaveTextContent(
      'بدون تغییر',
    );
    expect(history().getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(history().getByText('فرانشیز نمونه ۳۵٬۰۰۰ ریال')).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    for (const choice of screen.getAllByRole('radio')) expect(choice).not.toBeChecked();

    view.rerender(refreshed({ status: 'UNAVAILABLE' }));
    expect(history().queryByRole('table', receiptComparison)).toBeNull();
    expect(history().getByRole('table', alternativeComparison)).toHaveTextContent(
      '۱۰٬۰۰۰ ریال کاهش',
    );
    expect(history().getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    view.rerender(refreshed(offer, { ...coverageWindow, coverage: otherCoverage }));
    expect(history().queryByRole('table', receiptComparison)).toBeNull();
    expect(history().queryByRole('table', alternativeComparison)).toBeNull();
    expect(action.mock.calls.map(([, , , form]) => [...form.entries()])).toEqual([
      [
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, reference],
      ],
    ]);
    expect({ ...sessionStorage }).toEqual({ [saved]: reference });
  });

  it('keeps fresh offers unselected and withholds history amounts on CSRF refusal', async () => {
    action
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' })
      .mockResolvedValueOnce({ ...receipt, window: earlierWindow });
    render(
      page({
        kind: 'OK',
        data: { source: 'FIXTURE', window: coverageWindow, offers: preview.offers },
        review: { ...scope, tokens: review.tokens },
      }),
    );
    const choices = screen.getAllByRole('radio');
    expect(choices).toHaveLength(2);
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText(/فرم معتبر نیست/)).toBeVisible();
    expect(history().queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
    expect(history().queryByRole('group', proposedPeriods)).toBeNull();
    expect(history().queryByText(formatJalaliDateTime(earlierWindow.validFrom))).toBeNull();
    fireEvent.click(history().getByRole('button', show));
    expect(await history().findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    expect(history().getByRole('group', proposedPeriods)).toBeVisible();
    for (const choice of choices) expect(choice).not.toBeChecked();
    expect(action).toHaveBeenCalledTimes(2);
    for (const [, , , form] of action.mock.calls) {
      expect([...form.entries()]).toEqual([
        [CSRF_FIELD, scope.csrfToken],
        [NEW_SALE_STATUS_FIELD, reference],
      ]);
    }
  });

  it('forgets only the expired reference and withdraws its terms from comparison', async () => {
    const other = 'rasta:insurance:other-org:receipt';
    sessionStorage.setItem(other, 'other-reference');
    action.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(page());
    fireEvent.click(screen.getByRole('button', reopen));
    expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
    await act(async () => {
      fireEvent.click(history().getByRole('button', show));
    });
    expect(await history().findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    expect(screen.queryByRole('button', reopen)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [other]: 'other-reference' });
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('discards a late reply even if the new organization has the same untrusted reference', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof submitInsuranceReview>>) => void;
    action.mockReturnValueOnce(
      new Promise((complete) => {
        resolve = complete;
      }),
    );
    const view = render(page());
    fireEvent.click(history().getByRole('button', show));
    expect(action).toHaveBeenCalledTimes(1);
    sessionStorage.setItem('rasta:insurance:other-org:receipt', reference);
    view.rerender(page({ ...outage, review: { ...scope, recoveryKey: 'other-org' } }, 'org-b'));
    await act(async () => {
      resolve(receipt);
    });
    expect(history().getByRole('button', show)).toBeEnabled();
    expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('requires a matching buyer scope and gives pending requests priority', () => {
    const manual = { name: 'پیگیری رسید خرید بیمهٔ جدید با شناسه' };
    const view = render(page(outage));
    expect(history().queryByRole('button', show)).toBeNull();
    expect(history().queryByRole('button', manual)).toBeNull();
    view.rerender(page({ ...outage, review: { ...scope, assetId: 'AST-OTHER' } }));
    expect(history().queryByRole('button', show)).toBeNull();
    expect(history().queryByRole('button', manual)).toBeNull();
    view.rerender(page({ ...outage, review: { ...scope, renewalPolicyId: policyId } }));
    expect(history().queryByRole('button', show)).toBeNull();
    expect(history().queryByRole('button', manual)).toBeNull();
    sessionStorage.setItem(slot, 'pending-request');
    view.rerender(page(outage));
    expect(history().queryByRole('button', track)).toBeNull();
    view.rerender(page({ ...outage, review: { ...scope, assetId: 'AST-OTHER' } }));
    expect(history().queryByRole('button', track)).toBeNull();
    view.rerender(page({ ...outage, review: { ...scope, renewalPolicyId: policyId } }));
    expect(history().queryByRole('button', track)).toBeNull();
    view.rerender(page());
    expect(history().queryByRole('button', show)).toBeNull();
    expect(history().getByRole('button', track)).toBeEnabled();
    expect(action).not.toHaveBeenCalled();
  });
});

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  [policyId, RENEWAL_STATUS_FIELD],
] as const)(
  'rechecks the last confirmed receipt after reload (policy %s)',
  async (renewalPolicyId, field) => {
    const recoveryKey = 'scope';
    const reference = 'opaque-status';
    const scope = { ...review, recoveryKey, renewalPolicyId, ...(renewalPolicyId && { preview }) };
    const page = <InsuranceReview {...receiptProps} requireSelection review={scope} />;
    const terms = {
      sample: 'sampleB',
      window: coverageWindow,
      offer: preview.offers.sampleB,
    } as const;
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        ...terms,
        confirmation: 'dispatch',
        recoveryReference: reference,
      })
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms })
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
    const first = render(page);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    fireEvent.click(await screen.findByRole('button', confirm));
    const receipt = 'رسید شبیه‌سازی ' + samples.sampleB;
    expect(await screen.findByText(receipt)).toBeVisible();
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    expectReceiptRecord(renewalPolicyId);
    first.unmount();
    expect({ ...sessionStorage }).toEqual({
      'rasta:insurance:scope:receipt': JSON.stringify([reference]),
    });

    const next = render(page);
    expectNoReceipt(renewalPolicyId);
    expect(screen.queryByRole('link')).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('radio', { name: samples.sampleA })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', reopen));
    expect(await screen.findByText(receipt)).toBeVisible();
    expectReceiptRecord(renewalPolicyId);
    const table = within(screen.getByRole('table', receiptComparison));
    expect(table.getAllByText('بدون تغییر')).toHaveLength(2);
    expect(screen.getByRole('table', alternativeComparison)).toHaveTextContent('۱۰٬۰۰۰ ریال کاهش');
    expect(screen.getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
    expect(screen.getByText('فرانشیز نمونه ۳۵٬۰۰۰ ریال')).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    if (renewalPolicyId) expect(screen.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(action).toHaveBeenCalledTimes(3);
    expect(Array.from(action.mock.calls[2]?.[3].entries() ?? [])).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [field, reference],
    ]);
    next.rerender(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...scope, recoveryKey: 'other-org' }}
      />,
    );
    expectNoReceipt(renewalPolicyId);
  },
);

it('shows recovered renewal dates instead of price deltas when either coverage date shifts', async () => {
  const reference = 'opaque-renewal-status';
  const slot = 'rasta:insurance:scope:receipt';
  sessionStorage.setItem(slot, reference);
  action.mockResolvedValueOnce({
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: { ...offer, premiumMinor: '9223372036854775807' },
  });
  const offers = { sampleA: offer, sampleB: { ...offer, premiumMinor: '9223372036854775806' } };
  const page = (window?: CoverageWindow, available = true) => (
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{
        ...review,
        recoveryKey: 'scope',
        renewalPolicyId: policyId,
        tokens: !window ? {} : available ? review.tokens : { sampleA: review.tokens.sampleA },
        ...(window && {
          preview: {
            ...preview,
            window,
            offers: available ? offers : { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } },
          },
        }),
      }}
    />
  );
  const view = render(
    page({
      ...coverageWindow,
      validFrom: '2027-01-11T00:00:00.000Z',
      validTo: '2028-01-11T00:00:00.000Z',
    }),
  );
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', reopen));
  const table = within(await screen.findByRole('table', receiptComparison));
  expect(screen.queryByRole('group', proposedPeriods)).toBeNull();
  expect(table.getByText('۱ ریال کاهش')).toBeVisible();
  expect(screen.getByRole('group', renewalComparison)).toHaveTextContent('هم‌زمان');
  expect(table.getByText('بدون تغییر')).toBeVisible();
  const shiftedStart = { ...coverageWindow, validFrom: '2027-01-12T00:00:00Z' };
  const shiftedExpiry = { ...coverageWindow, validTo: '2028-01-12T00:00:00Z' };
  for (const [window, change] of [
    [shiftedStart, 'تاریخ شروع پوشش تغییر کرده است'],
    [shiftedExpiry, 'تاریخ پایان پوشش تغییر کرده است'],
    [{ ...shiftedStart, validTo: shiftedExpiry.validTo }, 'تاریخ شروع و پایان پوشش تغییر کرده است'],
  ] as const) {
    view.rerender(page(window));
    expectShiftedPeriods(screen.getByRole('group', proposedPeriods), coverageWindow, window);
    expect(screen.getByRole('group', proposedPeriods)).toHaveTextContent(change);
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(screen.queryByText(/افزایش|کاهش|بدون تغییر|۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶/)).toBeNull();
    expect(screen.getByRole('group', renewalComparison)).toHaveTextContent('هم‌زمان');
    expect(screen.getByText('حق بیمهٔ نمونه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
  }
  view.rerender(page(shiftedExpiry, false));
  expectShiftedPeriods(screen.getByRole('group', proposedPeriods), coverageWindow, shiftedExpiry);
  view.rerender(page());
  expect(screen.queryByRole('group', proposedPeriods)).toBeNull();
  expect(screen.queryByRole('table', receiptComparison)).toBeNull();
  expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
  expect(screen.queryByText(formatJalaliDateTime(shiftedExpiry.validTo))).toBeNull();
  expect(screen.getByText(formatJalaliDateTime(coverageWindow.validTo))).toBeVisible();
  expect(screen.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(action).toHaveBeenCalledTimes(1);
  const [asset, policy, previous, form] = reviewCall(0);
  expect([asset, policy, previous, ...form.entries()]).toEqual([
    review.assetId,
    policyId,
    { kind: 'IDLE' },
    [CSRF_FIELD, review.csrfToken],
    [RENEWAL_STATUS_FIELD, reference],
  ]);
  expect({ ...sessionStorage }).toEqual({ [slot]: reference });
});

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  [policyId, RENEWAL_STATUS_FIELD],
] as const)(
  'compares only the available alternative after retry and requires fresh review (policy %s)',
  async (renewalPolicyId, field) => {
    const slot = 'rasta:insurance:scope:receipt';
    sessionStorage.setItem(slot, 'reference');
    const high = '9223372036854775807';
    const low = '9223372036854775806';
    const alternative = { ...offer, premiumMinor: low, deductibleMinor: high };
    const offers = { sampleA: { status: 'UNAVAILABLE' }, sampleB: alternative } as const;
    action
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        kind: 'SIMULATED',
        policyLookup: 'verified-lookup',
        sample: 'sampleA',
        window: coverageWindow,
        offer: { ...offer, premiumMinor: high, deductibleMinor: low },
      })
      .mockResolvedValueOnce({ ...freshSecond, offer: alternative });
    render(
      <InsuranceReview
        samples={samples}
        requireSelection
        newSale={renewalPolicyId ? undefined : { window: coverageWindow, offers }}
        review={{
          ...review,
          recoveryKey: 'scope',
          renewalPolicyId,
          tokens: { sampleB: review.tokens.sampleB },
          ...(renewalPolicyId && { preview: { ...preview, offers } }),
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', reopen));
    expect(await screen.findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reopen));
    const table = within(await screen.findByRole('table', alternativeComparison));
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(table.getByRole('row', { name: /حق بیمه/ })).toHaveTextContent('۱ ریال کاهش');
    expect(table.getByRole('row', { name: /فرانشیز/ })).toHaveTextContent('۱ ریال افزایش');
    expect(screen.getByText(/هیچ پرداختی انجام نشد.*پوششی ایجاد نشد/)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [slot]: 'reference' });
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' }));
    const choice = screen.getByRole('radio', { name: samples.sampleB });
    expect(choice).not.toBeChecked();
    fireEvent.click(choice);
    expect(screen.queryByRole('button', confirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', reviewSecond));
    expect(await screen.findByRole('button', confirm)).toBeVisible();
    const csrf = [CSRF_FIELD, review.csrfToken];
    const lookup = [review.assetId, renewalPolicyId, csrf, [field, 'reference']];
    expect(
      action.mock.calls.map(([asset, policy, , form]) => [asset, policy, ...form.entries()]),
    ).toEqual([
      lookup,
      lookup,
      [review.assetId, renewalPolicyId, csrf, [BASELINE_FIELD, review.tokens.sampleB]],
    ]);
  },
);

it.each([
  ['sampleA', 'sampleB', '۱ ریال افزایش', '۱ ریال کاهش'],
  ['sampleB', 'sampleA', '۱ ریال کاهش', '۱ ریال افزایش'],
] as const)(
  'compares recovered %s with %s only while available and the receipt is current',
  async (sample, alternative, premium, deductible) => {
    const slot = 'rasta:insurance:scope';
    const saved = slot + ':receipt';
    const high = '9223372036854775807';
    const low = '9223372036854775806';
    const offers = {
      sampleA: { ...offer, premiumMinor: low, deductibleMinor: high },
      sampleB: { ...offer, premiumMinor: high, deductibleMinor: low },
    };
    sessionStorage.setItem(slot, 'pending');
    action.mockResolvedValueOnce({
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample,
      window: coverageWindow,
      offer: offers[sample],
    });
    const page = (available: boolean) => (
      <InsuranceReview
        samples={samples}
        newSale={undefined}
        requireSelection={false}
        review={{
          ...review,
          recoveryKey: 'scope',
          renewalPolicyId: policyId,
          tokens: available ? review.tokens : { [sample]: review.tokens[sample] },
          preview: {
            ...preview,
            offers: available ? offers : { ...offers, [alternative]: { status: 'UNAVAILABLE' } },
          },
        }}
      />
    );
    function expectComparisonAmounts(
      comparison: HTMLElement,
      caption: string,
      currentOffer: (typeof offers)[keyof typeof offers],
      differences: readonly [string, string],
    ): void {
      expect(comparison).toHaveAccessibleName(caption);
      const contents = within(comparison);
      expect(contents.getByText(caption, { selector: 'caption' })).toBeVisible();
      expect(
        contents
          .getAllByRole('columnheader')
          .map((header) => [header.textContent, header.getAttribute('scope')]),
      ).toEqual([
        ['مورد', 'col'],
        ['مبلغ روی رسید', 'col'],
        ['پیشنهاد تازه', 'col'],
        ['تفاوت', 'col'],
      ]);
      for (const [label, field, difference] of [
        ['حق بیمه', 'premiumMinor', differences[0]],
        ['فرانشیز', 'deductibleMinor', differences[1]],
      ] as const) {
        const header = contents.getByRole('rowheader', { name: label });
        expect(header).toHaveAttribute('scope', 'row');
        const row = contents.getByRole('row', { name: new RegExp(`^${label} `) });
        expect(row.firstElementChild).toBe(header);
        expect(
          within(row)
            .getAllByRole('cell')
            .map((cell) => cell.textContent),
        ).toEqual([
          formatMoney(offers[sample][field]),
          formatMoney(currentOffer[field]),
          difference,
        ]);
      }
    }
    const view = render(page(true));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' }));
    const table = await screen.findByRole('table', alternativeComparison);
    expect(table).toHaveAccessibleName(
      `مقایسهٔ رسید شبیه‌سازی ${samples[sample]} با پیشنهاد جایگزین ${samples[alternative]} در همان دورهٔ پوشش`,
    );
    expect(within(table).getByRole('row', { name: /حق بیمه/ })).toHaveTextContent(premium);
    expect(within(table).getByRole('row', { name: /فرانشیز/ })).toHaveTextContent(deductible);
    view.rerender(page(false));
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    expect(screen.getByRole('table', receiptComparison)).toBeVisible();
    expectComparisonAmounts(
      screen.getByRole('table', receiptComparison),
      `مقایسهٔ رسید شبیه‌سازی با پیشنهاد تازهٔ ${samples[sample]} در همان دورهٔ پوشش`,
      offers[sample],
      ['بدون تغییر', 'بدون تغییر'],
    );
    view.rerender(page(true));
    expect(screen.getByRole('table', alternativeComparison)).toBeVisible();
    expectComparisonAmounts(
      screen.getByRole('table', alternativeComparison),
      `مقایسهٔ رسید شبیه‌سازی ${samples[sample]} با پیشنهاد جایگزین ${samples[alternative]} در همان دورهٔ پوشش`,
      offers[alternative],
      [premium, deductible],
    );
    const updated = JSON.stringify(['newer', 'pending']);
    sessionStorage.setItem(saved, updated);
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(screen.queryByRole('table', alternativeComparison)).toBeNull();
    expect(screen.queryByRole('table', receiptComparison)).toBeNull();
    expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
    sessionStorage.setItem(saved, JSON.stringify(['pending']));
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(screen.queryByText(/ریال|^رسید شبیه‌سازی/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به بررسی بیمه' }));
    expect(screen.getByRole('button', reopen)).toBeEnabled();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [saved]: JSON.stringify(['pending']) });
    expect(action).toHaveBeenCalledTimes(1);
    expect([...reviewCall(0)[3].entries()]).toEqual([
      [CSRF_FIELD, review.csrfToken],
      [RENEWAL_STATUS_FIELD, 'pending'],
    ]);
  },
);

it('retries a receipt lookup without using the selected offer or replaying confirmation', async () => {
  const slot = 'rasta:insurance:scope:receipt';
  sessionStorage.setItem(slot, 'reference');
  const scope = { ...review, recoveryKey: 'scope', renewalPolicyId: null };
  action.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleB',
    window: coverageWindow,
    offer: preview.offers.sampleB,
  });
  render(<InsuranceReview {...choiceProps} requireSelection review={scope} />);
  fireEvent.click(screen.getByRole('radio', { name: samples.sampleA }));
  fireEvent.click(screen.getByRole('button', reopen));
  expect(await screen.findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
  expectNoReceipt(null);
  expect({ ...sessionStorage }).toEqual({ [slot]: 'reference' });
  fireEvent.click(screen.getByRole('button', reopen));
  expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleB)).toBeVisible();
  expect(screen.getByText('حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' }));
  expect(screen.getByRole('radio', { name: samples.sampleA })).not.toBeChecked();
  expect(action).toHaveBeenCalledTimes(2);
  for (const [, , , form] of action.mock.calls) {
    expect(Array.from(form.entries())).toEqual([
      [CSRF_FIELD, scope.csrfToken],
      [NEW_SALE_STATUS_FIELD, 'reference'],
    ]);
  }
});

it('drops an expired receipt without exposing terms or disabling fresh review', async () => {
  const slot = 'rasta:insurance:scope:receipt';
  sessionStorage.setItem(slot, 'expired');
  action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  const scope = { ...review, recoveryKey: 'scope', renewalPolicyId: null };
  render(<InsuranceReview {...choiceProps} requireSelection={false} review={scope} />);
  fireEvent.click(screen.getByRole('button', reopen));
  expect(await screen.findByText(/مهلت نمایش آن پایان یافته است/)).toBeVisible();
  expect(sessionStorage.getItem(slot)).toBeNull();
  expectNoReceipt(null);
  expect(screen.queryByText(/expired/)).toBeNull();
  expect(screen.queryByRole('button', reopen)).toBeNull();
  expect(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA })).toBeEnabled();
  expect(action).toHaveBeenCalledTimes(1);
});

it.each([
  [null, NEW_SALE_STATUS_FIELD],
  [policyId, RENEWAL_STATUS_FIELD],
] as const)(
  'recovers pending A discovered while confirming B and clears the selection (policy %s)',
  async (renewalPolicyId, field) => {
    const scope = {
      ...review,
      recoveryKey: 'scope',
      renewalPolicyId,
      ...(renewalPolicyId && { preview }),
    };
    const slot = 'rasta:insurance:scope';
    const windowA = {
      ...coverageWindow,
      validFrom: '2027-01-15T00:00:00Z',
      validTo: '2028-01-15T00:00:00Z',
    };
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        sample: 'sampleB',
        window: coverageWindow,
        offer: preview.offers.sampleB,
        confirmation: 'dispatch-b',
        recoveryReference: 'reference-b',
      })
      .mockResolvedValueOnce({
        kind: 'SIMULATED',
        policyLookup: 'verified-lookup',
        sample: 'sampleA',
        window: windowA,
        offer: { ...offer, premiumMinor: '480000', deductibleMinor: '32000' },
      });
    render(<InsuranceReview {...choiceProps} requireSelection review={scope} />);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    const confirmB = await screen.findByRole('button', confirm);
    sessionStorage.setItem(slot, 'pending-a');
    fireEvent.click(confirmB);

    const status = await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' });
    expect(action).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(slot)).toBe('pending-a');
    expect(screen.queryByText(/ریال|رسید شبیه‌سازی/)).toBeNull();
    fireEvent.click(status);
    expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleA)).toBeVisible();
    expect(screen.getByText('حق بیمهٔ نمونه ۴۸۰٬۰۰۰ ریال')).toBeVisible();
    expect(screen.getByText('فرانشیز نمونه ۳۲٬۰۰۰ ریال')).toBeVisible();
    expect(screen.getByText(formatJalaliDateTime(windowA.validFrom))).toBeVisible();
    expect(screen.getByText(formatJalaliDateTime(windowA.validTo))).toBeVisible();
    expect(
      screen.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
    ).toBeVisible();
    if (renewalPolicyId) expect(screen.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
    expect(screen.queryByText(/بیمه‌گر نمونهٔ ب|۵۱۰٬۰۰۰/)).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect({ ...sessionStorage }).toEqual({ [slot + ':receipt']: JSON.stringify(['pending-a']) });

    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' }));
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(
      action.mock.calls.map(([asset, policy, , form]) => [asset, policy, ...form.entries()]),
    ).toEqual([
      [
        review.assetId,
        renewalPolicyId,
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleB],
      ],
      [review.assetId, renewalPolicyId, [CSRF_FIELD, review.csrfToken], [field, 'pending-a']],
    ]);
  },
);

it('keeps a pending request ahead of a saved receipt and promotes only verified status', async () => {
  const slot = 'rasta:insurance:scope';
  sessionStorage.setItem(slot + ':receipt', 'previous');
  sessionStorage.setItem(slot, 'uncertain');
  const scope = { ...review, recoveryKey: 'scope', renewalPolicyId: null };
  const status = { name: 'بررسی وضعیت شبیه‌سازی' };
  action.mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'uncertain' }).mockResolvedValueOnce({
    kind: 'SIMULATED',
    policyLookup: 'verified-lookup',
    sample: 'sampleA',
    window: coverageWindow,
    offer,
  });
  render(<InsuranceReview {...choiceProps} requireSelection review={scope} />);
  fireEvent.click(screen.getByRole('button', status));
  const retry = await screen.findByRole('button', status);
  expect(screen.getAllByRole('button')).toEqual([retry]);
  expect(sessionStorage.getItem(slot + ':receipt')).toBe('previous');
  expect(sessionStorage.getItem(slot)).toBe('uncertain');
  fireEvent.click(retry);
  expect(await screen.findByText('رسید شبیه‌سازی ' + samples.sampleA)).toBeVisible();
  expect({ ...sessionStorage }).toEqual({
    [slot + ':receipt']: JSON.stringify(['uncertain', 'previous']),
  });
});

it.each([
  ['other-org', review.assetId],
  ['scope', 'AST-OTHER'],
])('ignores a late receipt after switching to %s / %s', async (key, asset) => {
  sessionStorage.setItem('rasta:insurance:scope:receipt', 'reference');
  let resolve!: (value: Awaited<ReturnType<typeof submitInsuranceReview>>) => void;
  action.mockReturnValueOnce(
    new Promise((complete) => {
      resolve = complete;
    }),
  );
  const page = (recoveryKey: string, assetId: string) => (
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{ ...review, assetId, recoveryKey, renewalPolicyId: null }}
    />
  );
  const view = render(page('scope', review.assetId));
  fireEvent.click(screen.getByRole('button', reopen));
  expect(action).toHaveBeenCalledTimes(1);
  view.rerender(page(key, asset));
  await act(async () => {
    resolve({
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample: 'sampleA',
      window: coverageWindow,
      offer,
    });
  });
  expectNoReceipt(null);
  expect(action).toHaveBeenCalledTimes(1);
  expect({ ...sessionStorage }).toEqual({ 'rasta:insurance:scope:receipt': 'reference' });
});

it('clears a rejected malformed recovery reference without suggesting success or resubmitting', async () => {
  const recoveryKey = 'stale-slot';
  const slot = 'rasta:insurance:' + recoveryKey;
  sessionStorage.setItem(slot, 'invalid reference');
  action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection
      review={{ ...review, renewalPolicyId: null, recoveryKey }}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' }));
  expect(await screen.findByText(/مهلت پیگیری پایان یافته است/)).toBeVisible();
  expect(screen.queryByRole('button')).toBeNull();
  expect(sessionStorage.getItem(slot)).toBeNull();
  expect(action).toHaveBeenCalledTimes(1);
});

it.each([
  { reason: 'missing scope', scope: {}, reference: freshSecond.recoveryReference },
  { reason: 'blank scope', scope: { recoveryKey: ' ' }, reference: freshSecond.recoveryReference },
  { reason: 'empty reference', scope: { recoveryKey: 'sale-scope' }, reference: '' },
])(
  'keeps new sale terms readable and requires a fresh scoped review ($reason)',
  async ({ scope, reference }) => {
    const unscoped = { ...review, renewalPolicyId: null, ...scope };
    action
      .mockResolvedValueOnce({ ...freshSecond, recoveryReference: reference })
      .mockResolvedValueOnce({
        ...freshSecond,
        confirmation: 'new-confirmation',
        recoveryReference: 'new-reference',
      });
    const view = render(<InsuranceReview {...choiceProps} requireSelection review={unscoped} />);
    const selectSecond = (): void => {
      fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
      fireEvent.click(screen.getByRole('button', reviewSecond));
    };
    selectSecond();
    expect(await screen.findByRole('button', discard)).toBeVisible();
    expect(screen.getByText(/حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال/)).toBeVisible();
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(view.container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toBeNull();
    expect(screen.getByText(/پیگیری شبیه‌سازی برای این دارایی/)).toHaveTextContent(
      'صفحه را تازه کنید و پیشنهاد را دوباره بررسی کنید',
    );
    expect(sessionStorage.length).toBe(0);
    expect(action).toHaveBeenCalledTimes(1);
    view.rerender(
      <InsuranceReview
        {...choiceProps}
        requireSelection
        review={{ ...unscoped, recoveryKey: 'available-scope' }}
      />,
    );
    expect(screen.queryByRole('button', confirm)).toBeNull();
    expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
    selectSecond();
    expect((await screen.findByRole('button', confirm)).closest('form')).toHaveFormValues({
      [SUBMISSION_FIELD]: 'new-confirmation',
    });
    expect(action).toHaveBeenCalledTimes(2);
    for (const [, , , form] of action.mock.calls) {
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleB],
      ]);
    }
  },
);

it('rejects a new sale submission without a recovery scope even through an altered form', async () => {
  const view = render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, renewalPolicyId: null }}
    />,
  );
  const baseline = view.container.querySelector<HTMLInputElement>(
    `input[name="${BASELINE_FIELD}"]`,
  )!;
  baseline.name = SUBMISSION_FIELD;
  baseline.value = 'dispatch';
  fireEvent.submit(baseline.form!);
  expect(await screen.findByText(/ذخیرهٔ شناسهٔ پیگیری/)).toBeVisible();
  expect(action).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it.each(['throws', 'drops the write'])(
  'stops before dispatch if the tab cannot retain the status reference (%s)',
  async (failure) => {
    action.mockResolvedValueOnce({
      kind: 'REVIEWED',
      sample: 'sampleA',
      window: coverageWindow,
      offer,
      confirmation: 'dispatch',
      recoveryReference: 'reference',
    });
    render(
      <InsuranceReview
        {...choiceProps}
        requireSelection={false}
        review={{ ...review, renewalPolicyId: null, recoveryKey: 'full' }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
    const button = await screen.findByRole('button', confirm);
    const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      if (failure === 'throws') throw new Error('full');
    });
    try {
      fireEvent.click(button);
      expect(await screen.findByText(/ذخیرهٔ شناسهٔ پیگیری/)).toBeVisible();
      expect(action).toHaveBeenCalledTimes(1);
      expect(reviewCall(0)[3].has(SUBMISSION_FIELD)).toBe(false);
      expect(sessionStorage.length).toBe(0);
      expect(screen.queryByRole('button')).toBeNull();
    } finally {
      storage.mockRestore();
    }
  },
);

it('retains reviewed terms if a pre-dispatch retry expires without a sale', async () => {
  action
    .mockResolvedValueOnce(freshSecond)
    .mockResolvedValueOnce({
      kind: 'RETRY',
      confirmation: freshSecond.confirmation,
      retryConfirmation: true,
    })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  refreshOffers.mockResolvedValueOnce({
    kind: 'COMPARISON',
    quote: { source: 'FIXTURE', ...choiceProps.newSale },
    tokens: { sampleA: 'new-a', sampleB: 'new-b' },
  });
  render(
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, renewalPolicyId: null, recoveryKey: 'retry' }}
    />,
  );
  fireEvent.click(screen.getByRole('button', reviewSecond));
  fireEvent.click(await screen.findByRole('button', confirm));
  fireEvent.click(await screen.findByRole('button', { name: 'تلاش دوباره برای همان شبیه‌سازی' }));
  fireEvent.click(await screen.findByRole('button', refreshComparison));
  expect(await screen.findByRole('radio', { name: samples.sampleB })).not.toBeChecked();
  expect(screen.getByRole('region', { name: 'مقایسه با انتخاب قبلی' })).toHaveTextContent(
    formatMoney(freshSecond.offer.premiumMinor),
  );
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(action).toHaveBeenCalledTimes(3);
  expect(sessionStorage.length).toBe(0);
});

it('permits a pre-dispatch retry then restores only status for an uncertain response', async () => {
  const recoveryKey = 'retry';
  const slot = 'rasta:insurance:' + recoveryKey;
  const confirmation = 'dispatch';
  const recoveryReference = 'reference';
  action
    .mockResolvedValueOnce({
      kind: 'REVIEWED',
      sample: 'sampleA',
      window: coverageWindow,
      offer,
      confirmation,
      recoveryReference,
    })
    .mockResolvedValueOnce({ kind: 'RETRY', confirmation, retryConfirmation: true })
    .mockResolvedValueOnce({ kind: 'RETRY', confirmation })
    .mockResolvedValueOnce({
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample: 'sampleA',
      window: coverageWindow,
      offer,
    });
  const page = (
    <InsuranceReview
      {...choiceProps}
      requireSelection={false}
      review={{ ...review, renewalPolicyId: null, recoveryKey }}
    />
  );
  const first = render(page);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
  fireEvent.click(await screen.findByRole('button', confirm));
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره برای همان شبیه‌سازی' });
  expect(sessionStorage.getItem(slot)).toBeNull();
  fireEvent.click(retry);
  const status = { name: 'بررسی وضعیت شبیه‌سازی' };
  expect(await screen.findByRole('button', status)).toBeVisible();
  expect(screen.queryByRole('button', refreshComparison)).toBeNull();
  expect(sessionStorage.getItem(slot)).toBe(recoveryReference);
  first.unmount();
  render(page);
  fireEvent.click(screen.getByRole('button', status));
  expect(
    await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleA }),
  ).toBeVisible();
  expect(action.mock.calls.map(([, , , form]) => form.get(SUBMISSION_FIELD))).toEqual([
    null,
    confirmation,
    confirmation,
    null,
  ]);
  expect(action.mock.calls[3]?.[3].get(NEW_SALE_STATUS_FIELD)).toBe(recoveryReference);
  expect(sessionStorage.getItem(slot)).toBeNull();
});
