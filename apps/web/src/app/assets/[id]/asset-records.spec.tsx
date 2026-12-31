import { createHmac } from 'node:crypto';
import { expectNotDisclosed } from '@rasta/testing';
import tailwind from '@tailwindcss/postcss';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import postcss from 'postcss';
import type { ReactElement } from 'react';

import {
  fetchInsuranceClaims,
  fetchInsurancePolicies,
  fetchInsuranceQuotes,
  fetchPolicyIssuance,
  fetchReceiptPolicies,
  insuranceComparisonTarget,
  policyHistoryAnchor,
  recoverInsuranceNewSale,
  recoverInsuranceRenewal,
  type ClaimFollowUp,
  type InspectionSummary,
  type InsurancePolicySummary,
  type ReceiptPolicies,
} from '@/server/asset-records';
import { fetchDossier, readFromGateway } from '@/server/assets';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { signPayload } from '@/server/signed-payload';
import { writeThroughGateway } from '@/server/write';
import { member } from '@/test/reward-issuance';
import { actingAccessToken } from '@/test/session-token';

import { AssetRecords, type AssetRecordsProps } from './AssetRecords';
import { HistoryDateField } from './AssetRecordsPolicyLookup';
import {
  RenewalPolicyVerification,
  VerificationProvider,
  type ReceiptRefresh,
} from './InsuranceVerification';
import AssetDossierPage from './page';
import {
  refreshInsuranceComparison,
  submitInsuranceReview,
  submitPolicyVerification,
  submitPolicyVerifications,
  submitReceiptPolicies,
  type ComparisonState,
  type VerificationResults,
  type VerificationState,
} from './insurance-actions';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import {
  MAX_VERIFICATION_SELECTIONS,
  NEW_SALE_STATUS_FIELD,
  RENEWAL_STATUS_FIELD,
} from './insurance-form-fields';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';

jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock('./insurance-actions', () => ({
  refreshInsuranceComparison: jest.fn(),
  submitInsuranceReview: jest.fn(),
  submitPolicyVerification: jest.fn(),
  submitPolicyVerifications: jest.fn(),
  submitReceiptPolicies: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/demo-mode', () => ({ fetchDemoMode: async () => false }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/write', () => ({ writeThroughGateway: jest.fn() }));
jest.mock('@/server/assets', () => ({
  ...jest.requireActual('@/server/assets'),
  readFromGateway: jest.fn(),
  fetchDossier: jest.fn(async () => ({
    kind: 'OK',
    data: { asset: { status: 'ACTIVE' }, documents: [] },
  })),
}));
jest.mock('@/server/province', () => ({ moduleEnabled: () => true }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_SESSION_SECRET: 'test-only'.repeat(5),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

/**
 * The lists: what a person reads about each policy and inspection, and — the
 * point of the section — whether each is in force, judged on the clock the page
 * was handed (the server's), never the machine's.
 */

const NOW = new Date('2027-01-10T08:00:00.000Z');

const policy = (over: Partial<InsurancePolicySummary> = {}): InsurancePolicySummary => ({
  id: 'INS_1',
  policyNumber: 'POL-1405-77',
  insurerName: 'بیمه ایران',
  coverage: 'COMPREHENSIVE',
  premiumMinor: '120000000',
  insuredValueMinor: '5000000000',
  validFrom: '2026-09-30T20:30:00.000Z',
  validTo: '2027-09-30T20:30:00.000Z',
  status: 'ACTIVE',
  daysUntilExpiry: 264,
  ...over,
});

const inspection = (over: Partial<InspectionSummary> = {}): InspectionSummary => ({
  id: 'INSP_1',
  certificateNo: 'INSP-4471',
  centerName: 'مرکز معاینه فنی شمال',
  inspectedAt: '2026-09-19T20:30:00.000Z',
  validTo: '2027-09-19T20:30:00.000Z',
  result: 'PASSED',
  notes: 'بدون ایراد',
  daysUntilExpiry: 252,
  ...over,
});

const ok = <T,>(data: T) => ({ kind: 'OK' as const, data });

const PHYSICAL_DIRECTION = /\b(?:m[lr]|p[lr]|left|right|text-left|text-right)-/;
const returnToDossier = 'بازگشت به پروندهٔ بیمه‌نامه‌ها و بررسی دوبارهٔ دسترسی';

function clickReceiptReturn(link: HTMLElement): void {
  expect(link).toHaveAttribute('href', '/assets/AST-TEST?policyRetry=1&ctx=pinned#policies');
  link.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
}

describe('policy history and claim follow-up', () => {
  const recorded = policy({ id: 'INS-OLD', historyAnchor: 'policy-selected' });
  const coveragePeriod = { validFrom: recorded.validFrom, validTo: recorded.validTo };
  const props = { policies: ok([recorded]), inspections: ok([]), now: NOW };
  const claim: ClaimFollowUp = {
    anchor: 'claim-selected',
    incidentAt: '2026-09-30T20:30:00.000Z',
    status: 'SUBMITTED',
    policy: {
      number: recorded.policyNumber,
      href: '/assets/AST-TEST?policyFocus=policy-selected&ctx=pinned#policy-selected',
    },
    canStartReview: false,
    evidenceHref: '/assets/AST-TEST?claimFocus=claim-selected&ctx=pinned#claim-selected',
  };
  const stageSummary = 'پرونده‌های خسارت به تفکیک مرحله';
  const retryEvidence = 'تلاش دوباره برای بررسی مدارک پرونده';
  const stageNavigation = (): HTMLElement => screen.getByRole('navigation', { name: stageSummary });

  function incident(anchor: string, status: ClaimFollowUp['status']): ClaimFollowUp {
    return {
      ...claim,
      anchor,
      status,
      evidenceHref: `/assets/AST-TEST?claimFocus=${anchor}&ctx=pinned#${anchor}`,
    };
  }

  it('groups open claims by stage while keeping dossier numbers, focused evidence and policy links', async () => {
    const claims = [
      incident('claim-rejected', 'REJECTED'),
      incident('claim-review', 'UNDER_REVIEW'),
      { ...claim, evidence: ok({ coveragePeriod, attached: 1, removed: 0 }) },
      incident('claim-settled', 'SETTLED'),
      incident('claim-approved', 'APPROVED'),
      incident('claim-later', 'UNDER_REVIEW'),
    ];
    const { container } = render(<AssetRecords {...props} claims={ok(claims)} />);
    const navigation = stageNavigation();
    expect(navigation).toHaveAttribute('dir', 'rtl');
    expect(navigation).not.toHaveTextContent(recorded.policyNumber);
    const expectStage = (label: string, count: string, targets: string[]): void => {
      const group = within(within(navigation).getByText(label).parentElement!);
      expect(group.getByText(count)).toBeVisible();
      expect(group.queryAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
        targets,
      );
    };
    expectStage('ثبت شده', '۱ پرونده', ['#claim-selected']);
    expectStage('در حال بررسی', '۲ پرونده', ['#claim-review', '#claim-later']);
    expectStage('تأیید شده، در انتظار ثبت تسویه', '۱ پرونده', ['#claim-approved']);
    expectStage('بسته (رد یا تسویه)', '۲ پرونده', []);

    const focused = new URL(claim.evidenceHref!, location.origin);
    const jumps = within(navigation).getAllByRole('link');
    expect(jumps).toHaveLength(4);
    for (const [index, number] of ['۳', '۲', '۶', '۵'].entries()) {
      const jump = jumps[index]!;
      expect(jump).toHaveAccessibleName(new RegExp(`خسارت ${number}`));
      const target = new URL(jump.getAttribute('href')!, focused);
      expect(target.search).toBe(focused.search);
      const row = screen.getByRole('listitem', { name: new RegExp(`خسارت ${number}`) });
      expect(row).toHaveAttribute('id', target.hash.slice(1));
      expect(row).toHaveAttribute('tabindex', '-1');
    }
    const selected = within(screen.getByRole('listitem', { name: /خسارت ۳/ }));
    expect(selected.getByText(/دورهٔ اعتبار بیمه‌نامه در زمان حادثه/)).toBeVisible();
    expect(selected.getByRole('link', { name: /بیمه‌نامهٔ زمان حادثه/ })).toHaveAttribute(
      'href',
      claim.policy?.href,
    );
    expect(screen.getByRole('link', { name: /پیگیری خسارت ۳/ })).toHaveAttribute(
      'href',
      focused.hash,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it('counts rejected and settled claims as closed without offering a next step', () => {
    const claims = [incident('claim-rejected', 'REJECTED'), incident('claim-settled', 'SETTLED')];
    render(<AssetRecords {...props} claims={ok(claims)} />);
    const summary = within(screen.getByRole('region', { name: stageSummary }));
    expect(summary.getAllByText('۰ پرونده')).toHaveLength(3);
    expect(summary.getByText('۲ پرونده')).toBeVisible();
    expect(summary.queryByRole('link')).toBeNull();
    expect(screen.getByRole('heading', { name: 'خسارت ۱ · رد ثبت شده' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'خسارت ۲ · تسویه ثبت شده' })).toBeVisible();
  });

  it('links the policy and requests evidence separately without assuming a decision or missing file', () => {
    render(<AssetRecords {...props} claims={ok([claim])} />);
    expect(screen.getByRole('link', { name: /بیمه‌نامهٔ زمان حادثه/ })).toHaveAttribute(
      'href',
      claim.policy?.href,
    );
    expect(screen.getByRole('link', { name: 'بررسی مدارک پرونده' })).toHaveAttribute(
      'href',
      claim.evidenceHref,
    );
    expect(screen.getByRole('listitem', { name: /خسارت ۱/ })).toHaveTextContent(
      formatJalaliDateTime(claim.incidentAt),
    );
    expect(screen.getByText(/به معنی پذیرش بیمه‌گر یا پرداخت واقعی نیست/)).toBeInTheDocument();
    expect(screen.queryByText(/در سازمان فعلی مدرکی/)).toBeNull();
  });

  it('links each incident by scoped policy anchor even when numbers repeat, without opening evidence', () => {
    const other = policy({ id: 'INS_2', historyAnchor: 'policy-other' });
    const later = '2027-01-03T08:00:00.000Z';
    const claims = ok([
      claim,
      {
        ...claim,
        anchor: 'claim-other',
        policy: {
          number: other.policyNumber,
          href: '/assets/AST-TEST?policyFocus=policy-other&ctx=pinned#policy-other',
        },
        evidenceHref: null,
        evidence: { kind: 'FORBIDDEN' } as const,
      },
      { ...claim, anchor: 'claim-unmatched', policy: null, evidenceHref: null },
      { ...claim, anchor: 'claim-later', incidentAt: later, evidenceHref: null },
    ]);
    render(<AssetRecords {...props} policies={ok([other, recorded])} claims={claims} />);

    const links = (anchor: string): HTMLElement[] =>
      within(document.getElementById(anchor)!).getAllByRole('link', { name: /پیگیری خسارت/ });
    const selected = links('policy-selected');
    expect(selected).toHaveLength(2);
    expect(selected[0]).toHaveAttribute('href', '#claim-selected');
    expect(selected[0]).toHaveTextContent('پیگیری خسارت ۱');
    expect(selected[1]).toHaveAttribute('href', '#claim-later');
    expect(selected[1]).toHaveTextContent('پیگیری خسارت ۴');
    expect(selected[1]).toHaveTextContent(formatJalaliDateTime(later));
    expect(links('policy-other')).toHaveLength(1);
    expect(links('policy-other')[0]).toHaveAttribute('href', '#claim-other');
    expect(screen.getByRole('listitem', { name: /خسارت ۴/ })).toHaveAttribute('id', 'claim-later');
    expect(screen.getByRole('link', { name: 'بررسی مدارک پرونده' })).toHaveAttribute(
      'href',
      claim.evidenceHref,
    );
    expect(screen.getByText(/اجازهٔ مشاهدهٔ مدارک/)).toBeInTheDocument();
  });

  it.each([
    { policies: [policy()] },
    { policies: [recorded, { ...recorded, id: 'INS_2' }] },
    { policies: [{ ...recorded, policyNumber: 'POL-OTHER' }] },
    { policies: [policy({ historyAnchor: recorded.historyAnchor, status: 'CANCELLED' })] },
  ])('omits ambiguous or inconsistent history matches %#', ({ policies }) => {
    render(<AssetRecords {...props} policies={ok(policies)} claims={ok([claim])} />);
    expect(screen.queryByRole('link', { name: /پیگیری خسارت/ })).toBeNull();
  });

  it('refuses a correction for ambiguous policies or a link outside the exact scoped history', () => {
    const rejected = incident('claim-rejected', 'REJECTED');
    const filing: NonNullable<AssetRecordsProps['claimForm']> = {
      assetId: 'AST-TEST',
      context: 'pinned',
      requestedCorrection: rejected.anchor,
      render: (draft) => draft && <span>{draft.policy}</span>,
    };
    const shared = {
      ...props,
      claimForm: filing,
      claimPolicyLinks: new Map([
        ['policy-selected', '/assets/AST-TEST?claimPolicy=policy-selected&ctx=pinned#claim-form'],
      ]),
    };
    const correction = (): HTMLElement | null =>
      screen.queryByRole('link', { name: 'ثبت درخواست اصلاح‌شده' });
    const { rerender } = render(<AssetRecords {...shared} claims={ok([rejected])} />);
    expect(correction()).toBeVisible();
    expect(screen.getByText('policy-selected')).toBeVisible();
    const href = claim.policy!.href;
    for (const foreign of [
      href.replace('AST-TEST', 'AST-OTHER'),
      href.replace('pinned', 'foreign'),
      href.replace('policyFocus=policy-selected', 'policyFocus=policy-other'),
      href + '#extra',
    ]) {
      const inconsistent = {
        ...rejected,
        policy: { number: recorded.policyNumber, href: foreign },
      };
      rerender(<AssetRecords {...shared} claims={ok([inconsistent])} />);
      expect(correction()).toBeNull();
      expect(screen.queryByText('policy-selected')).toBeNull();
    }
    rerender(
      <AssetRecords
        {...shared}
        policies={ok([recorded, { ...recorded, id: 'INS_2' }])}
        claims={ok([rejected])}
      />,
    );
    expect(correction()).toBeNull();
    expect(screen.queryByText('policy-selected')).toBeNull();
  });

  it('drops follow-ups when the scoped history changes or either read is lost', () => {
    const visible = { ...props, claims: ok([claim]) };
    const { rerender } = render(<AssetRecords {...visible} />);
    const followUp = (): HTMLElement | null => screen.queryByRole('link', { name: /پیگیری خسارت/ });
    expect(followUp()).toHaveAttribute('href', '#claim-selected');
    expect(stageNavigation()).toBeVisible();
    rerender(
      <AssetRecords {...visible} policies={ok([policy({ historyAnchor: 'policy-new' })])} />,
    );
    expect(followUp()).toBeNull();
    rerender(<AssetRecords {...visible} claims={ok([])} />);
    expect(screen.getByText('پروندهٔ خسارتی ثبت نشده')).toBeVisible();
    expect(screen.queryByLabelText(stageSummary)).toBeNull();
    rerender(<AssetRecords {...visible} claims={{ kind: 'NOT_FOUND' }} />);
    expect(screen.getByText('سوابق خسارت در دسترس نیست.')).toBeInTheDocument();
    expect(screen.queryByLabelText(stageSummary)).toBeNull();
    expect(screen.queryByText('پروندهٔ خسارتی ثبت نشده')).toBeNull();
    expect(followUp()).toBeNull();
    for (const unavailable of [
      { claims: { kind: 'MALFORMED', correlationId: 'test' } },
      { claims: { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' } },
      { claims: { kind: 'FORBIDDEN' } },
      { policies: ok([]) },
      { policies: { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' } },
      { policies: { kind: 'FORBIDDEN' } },
    ] as const) {
      rerender(<AssetRecords {...visible} />);
      expect(followUp()).toBeVisible();
      rerender(<AssetRecords {...visible} {...unavailable} />);
      expect(followUp()).toBeNull();
      expect(screen.queryByLabelText(stageSummary)).toBeNull();
      expect(screen.queryByText('پروندهٔ خسارتی ثبت نشده')).toBeNull();
      expect(document.getElementById(claim.anchor)).toBeNull();
      expect(screen.queryByRole('link', { name: 'بررسی مدارک پرونده' })).toBeNull();
    }
  });

  describe('opening and retrying insurance records in the asset dossier', () => {
    const assetId = 'AST-TEST';
    const path = `/assets/${assetId}`;
    const claimsPath = `/v1${path}/insurance-claims`;
    const retry = 'تلاش دوباره برای دریافت پرونده‌های خسارت';
    const session = {
      subject: 'USR_1',
      username: 'operator',
      organizationId: 'ORG_1',
      accessToken: actingAccessToken('ORG_1'),
      accessTokenExpiresAt: 2_000_000_000,
      refreshToken: 'test',
      csrfToken: 'csrf',
      issuedAt: 1_900_000_000,
    };
    const scope = { assetId, organizationId: session.organizationId };
    const incident = {
      ...scope,
      id: 'CLM-ONE',
      policyId: recorded.id,
      incidentAt: claim.incidentAt,
      status: claim.status,
      description: 'private-note',
      claimedAmountMinor: '123456789012345',
    };
    const detailPath = `${claimsPath}/${incident.id}`;
    const documents = [
      {
        id: 'CLD-ONE',
        documentId: 'DOC-ONE',
        state: 'ATTACHED',
        documentRemovedAt: null,
      },
      {
        id: 'CLD-TWO',
        documentId: 'DOC-TWO',
        state: 'DOCUMENT_REMOVED',
        documentRemovedAt: '2026-10-10T00:00:00.000Z',
      },
    ];
    const gateway = jest.mocked(callGateway);

    beforeEach(() => {
      jest.mocked(currentSession).mockResolvedValue(session);
      jest
        .mocked(readFromGateway)
        .mockImplementation(
          jest.requireActual<typeof import('@/server/assets')>('@/server/assets').readFromGateway,
        );
      window.history.replaceState(null, '', path);
    });

    afterEach(() => {
      jest.mocked(readFromGateway).mockReset();
      jest.mocked(submitPolicyVerification).mockReset();
      gateway.mockReset();
      window.history.replaceState(null, '', '/');
    });

    async function dossierRecords(): Promise<ReactElement> {
      const url = new URL(window.location.href);
      const shell: ReactElement<{ children: ReactElement<{ records: ReactElement }> }> =
        await AssetDossierPage({
          params: Promise.resolve({ id: assetId }),
          searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
        });
      for (const [request] of gateway.mock.calls) {
        expect(request.method ?? 'GET').toBe('GET');
        expect(request).not.toHaveProperty('body');
      }
      expect(writeThroughGateway).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
      return shell.props.children.props.records;
    }

    async function records(
      status: number,
      {
        detailStatus,
        claims = [incident],
      }: { detailStatus?: number; claims?: (typeof incident)[] } = {},
    ): Promise<ReactElement> {
      gateway.mockClear().mockImplementation(async ({ path: requestPath }) => {
        const correlationId = 'test';
        if (requestPath === `/v1${path}/insurance-policies`) {
          return { data: [{ ...policy({ id: recorded.id }), ...scope }], correlationId };
        }
        if (requestPath === claimsPath) {
          if (status !== 200) throw new GatewayRequestError(status, correlationId);
          return { data: claims, correlationId };
        }
        if (requestPath === detailPath && detailStatus !== undefined) {
          if (detailStatus !== 200) throw new GatewayRequestError(detailStatus, correlationId);
          return { data: { ...incident, coveragePeriod, documents }, correlationId };
        }
        return { data: [], correlationId };
      });
      const result = await dossierRecords();
      const reads = gateway.mock.calls.map(([request]) => request);
      const expectedPaths = detailStatus === undefined ? [claimsPath] : [claimsPath, detailPath];
      expect(reads.filter((request) => request.path.startsWith(claimsPath))).toEqual(
        expectedPaths.map((path) =>
          expect.objectContaining({
            path,
            credential: expect.objectContaining({ organizationId: session.organizationId }),
          }),
        ),
      );
      return result;
    }

    function expectHistory(): void {
      const anchor = policyHistoryAnchor(session, assetId, recorded.id);
      expect(document.getElementById(anchor)).toHaveTextContent(recorded.policyNumber);
    }

    function expectPrivateFieldsHidden(): void {
      expect(document.body.innerHTML).not.toMatch(/CLM-|CLD-|DOC-|private-note/);
      expect(document.body.innerHTML).not.toContain(incident.claimedAmountMinor);
      expect(document.body).not.toHaveTextContent(formatMoney(incident.claimedAmountMinor));
    }

    function follow(anchor: HTMLAnchorElement): URL {
      // jsdom does not navigate. Route the clicked link back through the page loader.
      anchor.addEventListener(
        'click',
        (event) => {
          event.preventDefault();
          window.history.pushState(null, '', anchor.href);
        },
        { once: true },
      );
      fireEvent.click(anchor);
      return new URL(window.location.href);
    }

    describe('offline issuance on the selected policy', () => {
      const owner = member('ORG-A', ['FLEET_MANAGER']);
      const policiesPath = `/v1${path}/insurance-policies`;
      const lookupPath = `${policiesPath}/issuance`;
      const selectedId = 'INS-NEW';
      const anchor = policyHistoryAnchor(owner, assetId, selectedId);
      const action = { name: 'بررسی امتیاز این صدور' };
      const proof = {
        organizationId: 'ORG-A',
        beneficiaryUserId: 'USR-TEST',
        issuanceId: 'private-active',
        status: 'ISSUED',
        kind: 'NEW_SALE',
        verified: true,
        simulated: false,
        issuedAt: '2025-01-03T00:00:00.000Z',
        revokedAt: null,
      };

      function history(id: string): Record<string, unknown> {
        return {
          ...policy({ id }),
          assetId,
          organizationId: owner.organizationId,
          verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'MATCH' },
          issuance: {
            source: 'OFFLINE',
            assetId,
            policyId: id,
            status: 'ISSUED',
            verified: true,
            simulated: false,
          },
        };
      }

      function serve(
        override: Record<string, unknown> | number = {},
        rows = [history(recorded.id), history(selectedId)],
      ): void {
        jest.mocked(currentSession).mockResolvedValue(owner);
        gateway.mockImplementation(async ({ path: requestPath }) => {
          const correlationId = 'test';
          const url = new URL(requestPath, 'https://local.test');
          if (url.pathname !== lookupPath)
            return { data: requestPath === policiesPath ? rows : [], correlationId };
          if (typeof override === 'number') throw new GatewayRequestError(override, correlationId);
          return {
            data: {
              source: 'OFFLINE',
              checkId: url.searchParams.get('checkId'),
              assetId,
              policyId: selectedId,
              issuance: proof,
              ...override,
            },
            correlationId,
          };
        });
      }

      function privateReads(): typeof gateway.mock.calls {
        return gateway.mock.calls.filter(([request]) => request.path.startsWith(lookupPath));
      }

      it('loads one owner-bound handoff after selection and drops it on recheck', async () => {
        serve();
        const view = render(await dossierRecords());
        expect(privateReads()).toHaveLength(0);
        const row = (): HTMLElement => document.getElementById(anchor)!;
        const url = follow(
          within(row()).getByRole<HTMLAnchorElement>('link', {
            name: 'بررسی امتیاز صدور آفلاین برای من',
          }),
        );
        expect(url.searchParams.get('policyFocus')).toBe(anchor);
        view.unmount();
        render(await dossierRecords());
        expect(privateReads()).toHaveLength(1);
        const [[request]] = privateReads();
        const query = new URL(request.path, url).searchParams;
        expect([...query.keys()]).toEqual(['checkId', 'issuanceCheck']);
        expect(query.get('issuanceCheck')).toMatch(/^[a-zA-Z0-9_-]{43}$/);
        expect(screen.getAllByRole('button', action)).toHaveLength(1);
        expect(within(row()).getByRole('button', action)).toBeVisible();
        for (const value of [request.path, url.href, document.body.innerHTML]) {
          expect(value).not.toMatch(/private-active|USR-TEST|beneficiaryUserId|issuanceId/);
          expect(value).not.toContain(owner.accessToken);
        }
        jest
          .mocked(submitPolicyVerification)
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        fireEvent.click(within(row()).getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' }));
        await waitFor(() => expect(screen.queryByRole('button', action)).toBeNull());
        expect(privateReads()).toHaveLength(1);
      });

      describe('following an independent policy from a saved simulation receipt', () => {
        const period = {
          coverage: 'THIRD_PARTY',
          validFrom: '2025-01-03T00:00:00.000Z',
          validTo: '2026-01-03T00:00:00.000Z',
        };
        const sibling = { ...history(recorded.id), ...period, policyNumber: 'OTHER-10' };
        const candidate = { ...history(selectedId), ...period };
        const source = {
          ...sibling,
          validFrom: '2024-01-03T00:00:00.000Z',
          validTo: period.validFrom,
          status: 'EXPIRED',
          renewalEligible: false,
          renewalUnavailableReason: 'EXPIRED',
        };
        const resume = { name: 'ادامهٔ بررسی با بازخوانی سوابق' };

        async function savedReceiptPolicy(
          renewal: boolean,
        ): Promise<ReceiptPolicies['policies'][number]> {
          serve({}, renewal ? [source, candidate] : [candidate]);
          const scope = (await fetchInsuranceQuotes(owner, assetId))?.review?.recoveryKey;
          if (!scope) throw new Error('missing receipt scope');
          const reference = 'SIM-5250aa74-31e7-4ee2-b225-954c57805730';
          const ownershipBinding = 'A'.repeat(43);
          const sample = 'sampleB';
          const offer = {
            status: 'AVAILABLE',
            currency: 'IRR',
            premiumMinor: '120000000',
            deductibleMinor: '35000',
          };
          const write = jest.mocked(writeThroughGateway);
          write.mockImplementationOnce(async (_session, { submissionId, schema }) => {
            const receiptProof = createHmac('sha256', owner.accessToken)
              .update(
                JSON.stringify([
                  renewal
                    ? 'rasta:insurance-renewal-recovery:v1'
                    : 'rasta:insurance-new-sale-recovery:v1',
                  owner.organizationId,
                  owner.subject,
                  assetId,
                  ...(renewal ? [recorded.id] : []),
                  submissionId,
                  reference,
                  ownershipBinding,
                  sample,
                  period.coverage,
                  period.validFrom,
                  period.validTo,
                  offer.currency,
                  offer.premiumMinor,
                  offer.deductibleMinor,
                ]),
              )
              .digest('base64url');
            return {
              kind: 'CREATED',
              correlationId: 'test',
              data: schema.parse({
                status: 'RECOVERED',
                reference,
                ownershipBinding,
                receiptProof,
                selection: { kind: 'REVIEWED', sample, window: period, offer },
              }),
            };
          });
          const recovered = renewal
            ? await recoverInsuranceRenewal(owner, assetId, recorded.id)
            : await recoverInsuranceNewSale(owner, assetId, scope);
          expect(write).toHaveBeenCalledTimes(1);
          expect(write.mock.calls[0][1].body).toEqual({
            operation: renewal ? 'RENEWAL_RECOVERY' : 'NEW_SALE_RECOVERY',
            ...(!renewal && { includePriceChoices: true }),
            ...(renewal && { renewalPolicyId: recorded.id }),
            receipt: 'BOUND_V1',
          });
          write.mockClear();
          expect(recovered?.kind).toBe('SIMULATED');
          if (recovered?.kind !== 'SIMULATED') throw new Error('missing saved receipt');
          const result = await fetchReceiptPolicies(
            owner,
            assetId,
            renewal ? recorded.id : null,
            recovered.policyLookup,
          );
          expect(result?.canResume).toBe(true);
          expect(result?.policies).toHaveLength(1);
          const match = result?.policies[0];
          if (!match?.href) throw new Error('missing unique policy link');
          expectNotDisclosed(match.href, [
            reference,
            ownershipBinding,
            owner.accessToken,
            recovered.policyLookup,
            period.coverage,
            period.validFrom,
            policy().policyNumber,
            selectedId,
            offer.premiumMinor,
          ]);
          expect(privateReads()).toHaveLength(0);
          return match;
        }

        async function savedReceiptLink(renewal = false): Promise<URL> {
          const match = await savedReceiptPolicy(renewal);
          return new URL(match.href, window.location.origin);
        }

        async function receiptLink(): Promise<URL> {
          serve({}, [sibling, candidate]);
          const scope = (await fetchInsuranceQuotes(owner, assetId))?.review?.recoveryKey;
          const token = signPayload(
            owner,
            'insurance-receipt-policies',
            { scope, window: period },
            60,
          );
          const records = await fetchReceiptPolicies(owner, assetId, null, token);
          expect(records?.policies).toHaveLength(2);
          expect(records?.canResume).toBeUndefined();
          const href = records?.policies.find(
            (row) => row.policyNumber === policy().policyNumber,
          )?.href;
          if (!href) throw new Error('missing selected receipt record');
          const url = new URL(href, window.location.origin);
          expect(url.searchParams.get('policyFocus')).toBe(anchor);
          expect(url.searchParams.get('policyEvidence')).toBeTruthy();
          expectNotDisclosed(href, [
            'private-active',
            'USR-TEST',
            policy().policyNumber,
            selectedId,
            '120000000',
            '5000000000',
            token,
          ]);
          return url;
        }

        it.each([false, true])(
          'resumes a persisted receipt on fresh history after a lost private response (renewal %s)',
          async (renewal) => {
            const link = await savedReceiptLink(renewal);
            window.history.replaceState(null, '', link);
            const rows = renewal ? [candidate, source] : [candidate];
            serve(503, rows);
            const view = render(await dossierRecords());
            expect(screen.queryByRole('button', action)).toBeNull();
            expect(privateReads()).toHaveLength(1);
            const retry = follow(screen.getByRole<HTMLAnchorElement>('link', resume));
            expect(retry.searchParams.get('policyEvidence')).toBe(
              link.searchParams.get('policyEvidence'),
            );
            expect(retry.searchParams.get('policyRetry')).not.toBe(
              link.searchParams.get('policyRetry'),
            );
            expect(retry.hash).toBe(link.hash);
            view.unmount();
            serve({ issuance: { ...proof, kind: renewal ? 'RENEWAL' : 'NEW_SALE' } }, rows);
            render(await dossierRecords());
            expect(
              within(document.getElementById(anchor)!).getByRole('button', action),
            ).toBeVisible();
            expect(screen.getAllByRole('button', action)).toHaveLength(1);
            expect(screen.queryByRole('link', resume)).toBeNull();
            const checks = privateReads().map(([request]) =>
              new URL(request.path, retry).searchParams.get('checkId'),
            );
            expect(new Set(checks).size).toBe(2);
          },
        );

        it.each([
          sibling,
          {
            ...sibling,
            validFrom: '2025-01-02T20:30:00.000Z',
            validTo: '2026-01-02T20:30:00.000Z',
            issuance: undefined,
          },
        ])(
          'requires explicit selection when another record appears with start $validFrom',
          async (other) => {
            const link = await savedReceiptLink();
            window.history.replaceState(null, '', link);
            serve({}, [other, candidate]);
            render(await dossierRecords());
            expect(
              screen.getByText(/چند بیمه‌نامه با پوشش و تاریخ‌های رسید پیدا شد/),
            ).toBeVisible();
            expect(screen.queryByRole('button', action)).toBeNull();
            expect(screen.queryByRole('link', resume)).toBeNull();
            expect(privateReads()).toHaveLength(0);
          },
        );

        it('drops the private handoff when a policy leaves the current ownership period', async () => {
          const link = await savedReceiptLink();
          window.history.replaceState(null, '', link);
          serve({}, [{ ...candidate, verification: undefined, issuance: undefined }]);
          render(await dossierRecords());
          expect(screen.getByText(/در سوابق قابل بررسی مالک فعلی پیدا نشد/)).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(screen.queryByRole('link', resume)).toBeNull();
          expect(privateReads()).toHaveLength(0);
        });

        it('stops a retry when the renewal source has left current owner history', async () => {
          const link = await savedReceiptLink(true);
          window.history.replaceState(null, '', link);
          serve(503, [source, candidate]);
          const view = render(await dossierRecords());
          follow(screen.getByRole<HTMLAnchorElement>('link', resume));
          expect(privateReads()).toHaveLength(1);
          view.unmount();
          serve({ issuance: { ...proof, kind: 'RENEWAL' } }, [candidate]);
          render(await dossierRecords());
          expect(screen.getByText('مدرک آفلاین برای بررسی امتیاز شما تأیید نشد.')).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(screen.queryByRole('link', resume)).toBeNull();
          expect(privateReads()).toHaveLength(1);
        });

        it('never substitutes the receipt refresh for the signed history selection', async () => {
          const { href, verificationRefresh } = await savedReceiptPolicy(false);
          const evidence = new URL(href, window.location.origin).searchParams.get('policyEvidence');
          const policies = await fetchInsurancePolicies(owner, assetId);
          if (policies?.kind !== 'OK' || !verificationRefresh?.receiptSnapshot)
            throw new Error('missing history or receipt verification');
          const data = policies.data.map((row) => ({ ...row, verificationRefresh }));
          expect(
            await fetchPolicyIssuance(owner, assetId, { kind: 'OK', data }, anchor, evidence),
          ).toBeUndefined();
          expect(privateReads()).toHaveLength(0);
        });

        it('requires a new review after repricing the renewal source', async () => {
          const link = await savedReceiptLink(true);
          window.history.replaceState(null, '', link);
          serve({}, [candidate, { ...source, premiumMinor: '987654321' }]);
          render(await dossierRecords());
          expect(
            screen.getByText(/مبلغ‌های ثبت‌شده از زمان بررسی رسید تغییر کرده‌اند/),
          ).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(screen.queryByRole('link', resume)).toBeNull();
          expect(privateReads()).toHaveLength(0);
        });

        it('never retries a private denial as if the response were interrupted', async () => {
          const link = await savedReceiptLink();
          window.history.replaceState(null, '', link);
          serve(403, [candidate]);
          render(await dossierRecords());
          expect(screen.getByText(/دسترسی به سابقهٔ امتیاز صدور تأیید نشد/)).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(screen.queryByRole('link', resume)).toBeNull();
          expect(privateReads()).toHaveLength(1);
        });

        it('allows another history check without inferring issuance from a receipt', async () => {
          const link = await savedReceiptLink();
          window.history.replaceState(null, '', link);
          serve({}, [{ ...candidate, issuance: undefined }]);
          render(await dossierRecords());
          expect(screen.getByRole('link', resume)).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(privateReads()).toHaveLength(0);
        });

        it('keeps the selected row after reordering and shows expired coverage as history only', async () => {
          const link = await receiptLink();
          serve({}, [{ ...candidate, status: 'EXPIRED' }, sibling]);
          window.history.replaceState(null, '', link);
          render(await dossierRecords());
          const row = within(document.getElementById(anchor)!);
          expect(row.getByText(/اعتبار این پوشش به پایان رسیده است/)).toBeVisible();
          expect(row.getByRole('button', action)).toBeVisible();
          expect(screen.getAllByRole('button', action)).toHaveLength(1);
          expect(privateReads()).toHaveLength(1);
        });

        it.each(['premiumMinor', 'insuredValueMinor'])(
          'requires fresh review for a changed %s',
          async (field) => {
            const link = await receiptLink();
            serve({}, [sibling, { ...candidate, [field]: '987654321' }]);
            window.history.replaceState(null, '', link);
            render(await dossierRecords());
            expect(
              screen.getByText(/مبلغ‌های ثبت‌شده از زمان بررسی رسید تغییر کرده‌اند/),
            ).toBeVisible();
            expect(screen.queryByRole('button', action)).toBeNull();
            expect(privateReads()).toHaveLength(0);
          },
        );

        it.each(['expired', 'invalid'] as const)(
          'keeps an %s link separate from unknown issuance without reflecting the token',
          async (state) => {
            const link = await receiptLink();
            if (state === 'invalid') link.searchParams.set('policyEvidence', 'unverified-input');
            window.history.replaceState(null, '', link);
            const clock = jest.spyOn(Date, 'now');
            try {
              if (state === 'expired') clock.mockReturnValue(Date.parse('2090-01-01T00:00:00Z'));
              render(await dossierRecords());
              expect(
                screen.getByText(/پیوند بررسی رسید معتبر نیست یا مهلت آن گذشته است/),
              ).toBeVisible();
              expect(document.body.innerHTML).not.toContain('unverified-input');
              expect(screen.queryByRole('button', action)).toBeNull();
              expect(privateReads()).toHaveLength(0);
            } finally {
              clock.mockRestore();
            }
          },
        );

        it.each(['row', 'terms', 'kind'] as const)(
          'does not accept a mismatched %s',
          async (change) => {
            const link = await receiptLink();
            if (change === 'row')
              link.searchParams.set(
                'policyFocus',
                policyHistoryAnchor(owner, assetId, recorded.id),
              );
            if (change === 'terms') serve({}, [sibling, { ...candidate, policyNumber: 'CHANGED' }]);
            if (change === 'kind')
              serve({ issuance: { ...proof, kind: 'RENEWAL' } }, [sibling, candidate]);
            window.history.replaceState(null, '', link);
            render(await dossierRecords());
            expect(screen.getByText('مدرک آفلاین برای بررسی امتیاز شما تأیید نشد.')).toBeVisible();
            expect(screen.queryByRole('button', action)).toBeNull();
            expect(privateReads()).toHaveLength(change === 'kind' ? 1 : 0);
          },
        );
      });

      it.each([
        ['foreign organization', { issuance: { ...proof, organizationId: 'ORG-B' } }],
        ['another beneficiary', { issuance: { ...proof, beneficiaryUserId: 'USR-OTHER' } }],
        ['another policy', { policyId: recorded.id }],
        ['another asset', { assetId: 'AST-OTHER' }],
        ['another check', { checkId: '00000000-0000-4000-8000-000000000001' }],
        ['unverified record', { issuance: { ...proof, verified: false } }],
        ['simulated issuance', { issuance: { ...proof, simulated: true } }],
        [
          'revocation after selection',
          { issuance: { ...proof, status: 'REVOKED', revokedAt: proof.issuedAt } },
        ],
        ['future issue', { issuance: { ...proof, issuedAt: '2099-01-01T00:00:00.000Z' } }],
        ['unexpected private field', { issuance: { ...proof, details: 'sensitive' } }],
        ['untrusted source', { source: 'LIVE' }],
      ] as const)('discards the private reply for %s', async (_label, override) => {
        serve(override);
        const policies = await fetchInsurancePolicies(owner, assetId);
        if (policies?.kind !== 'OK') throw new Error('missing policy history');
        expect(await fetchPolicyIssuance(owner, assetId, policies, anchor)).toEqual({
          kind: 'UNAVAILABLE',
          historyAnchor: anchor,
          policyId: selectedId,
          assetId,
        });
        expect(privateReads()).toHaveLength(1);
      });

      it.each([
        [403, 'دسترسی به سابقهٔ امتیاز صدور تأیید نشد.'],
        [503, 'مدرک آفلاین برای بررسی امتیاز شما تأیید نشد.'],
      ] as const)(
        'distinguishes a refused read from missing confirmation (%i)',
        async (status, message) => {
          serve(status);
          window.history.replaceState(
            null,
            '',
            `${path}?ctx=${pageContext(owner)}&policyFocus=${anchor}#${anchor}`,
          );
          render(await dossierRecords());
          expect(screen.getByText(message)).toBeVisible();
          expect(screen.queryByRole('button', action)).toBeNull();
          expect(privateReads()).toHaveLength(1);
        },
      );

      it('suppresses lookup for a stale snapshot, wrong scope, ambiguous or unconfirmed history', async () => {
        serve();
        const policies = await fetchInsurancePolicies(owner, assetId);
        if (policies?.kind !== 'OK') throw new Error('missing policy history');
        const selected = policies.data.find((item) => item.id === selectedId)!;
        for (const data of [
          [selected, selected],
          [{ ...selected, issuance: undefined }],
          [{ ...selected, premiumMinor: '987654321' }],
          [{ ...selected, verificationRefresh: undefined }],
        ]) {
          expect(
            await fetchPolicyIssuance(owner, assetId, { kind: 'OK', data }, anchor),
          ).toBeUndefined();
        }
        const auditor = member('ORG-A', ['FLEET_MANAGER', 'AUDITOR']);
        expect(await fetchPolicyIssuance(auditor, assetId, policies, anchor)).toBeUndefined();
        expect(await fetchPolicyIssuance(owner, 'AST-OTHER', policies, anchor)).toBeUndefined();
        expect(await fetchPolicyIssuance(owner, assetId, policies, 'policy-other')).toBeUndefined();
        expect(privateReads()).toHaveLength(0);
      });
    });

    it.each([200, 403])(
      'returns from refused verification through a fresh policy GET (%i) without replaying a sale or renewal',
      async (status) => {
        const manager = {
          ...session,
          accessToken: actingAccessToken(session.organizationId, ['FLEET_MANAGER']),
        };
        const policiesPath = `/v1${path}/insurance-policies`;
        const check = { name: 'بررسی دوبارهٔ صدور و نمونه' };
        const issued = /صدور این بیمه‌نامه را تأیید می‌کند/;
        const matched = /با نمونه مطابقت دارند/;
        const verify = jest
          .mocked(submitPolicyVerification)
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        const context = pageContext(manager);
        jest.mocked(currentSession).mockResolvedValue(manager);
        window.history.replaceState(null, '', `${path}?policyRetry=1&ctx=${context}#policies`);
        let reads = 0;
        gateway.mockImplementation(async ({ path: requestPath }) => {
          const correlationId = 'test';
          if (requestPath !== policiesPath) return { data: [], correlationId };
          reads++;
          if (reads > 1 && status === 403) throw new GatewayRequestError(status, correlationId);
          const row = {
            ...policy({ id: recorded.id }),
            ...scope,
            verification: {
              source: 'FIXTURE',
              live: 'UNCONFIRMED',
              result: reads === 1 ? 'MATCH' : 'UNAVAILABLE',
            },
            issuance: {
              source: 'OFFLINE',
              assetId,
              policyId: recorded.id,
              status: reads === 1 ? 'ISSUED' : 'REVOKED',
              verified: true,
              simulated: false,
            },
          };
          return { data: [row], correlationId };
        });

        const view = render(await dossierRecords());
        expect(screen.getByText(issued)).toBeVisible();
        expect(screen.getByText(matched)).toBeVisible();
        fireEvent.click(screen.getByRole('button', check));
        const link = await screen.findByRole<HTMLAnchorElement>('link', { name: returnToDossier });
        expect(screen.queryByRole('button', check)).toBeNull();
        expect(screen.queryByText(issued)).toBeNull();
        expect(screen.queryByText(matched)).toBeNull();
        expect(link).toHaveAttribute('href', `${path}?policyRetry=2&ctx=${context}#policies`);
        follow(link);
        view.unmount();

        const fresh = { ...manager, csrfToken: 'fresh-csrf' };
        jest.mocked(currentSession).mockResolvedValue(fresh);
        render(await dossierRecords());
        expect(fetchDossier).toHaveBeenLastCalledWith(fresh, assetId);
        expect(reads).toBe(2);
        for (const [request] of gateway.mock.calls) {
          if (request.path === policiesPath) {
            expect(request.credential).toMatchObject({ organizationId: manager.organizationId });
          }
        }
        expect(verify).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(issued)).toBeNull();
        expect(screen.queryByText(matched)).toBeNull();
        expect(screen.queryByRole('link', { name: returnToDossier })).toBeNull();
        if (status === 403) {
          expect(screen.getByText(/اجازهٔ دیدن بیمه‌نامه‌های این دارایی/)).toBeVisible();
          expect(document.body.innerHTML).not.toContain(recorded.policyNumber);
          expect(screen.queryByRole('button', check)).toBeNull();
        } else {
          expect(screen.getByText(/صدور این بیمه‌نامه لغو شده است/)).toBeVisible();
          verify.mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'MATCH',
            message: 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
            issuance: 'REVOKED',
          });
          fireEvent.click(screen.getByRole('button', check));
          expect(await screen.findByText(matched)).toBeVisible();
          expect(verify).toHaveBeenCalledTimes(2);
          const [asset, id, token, form] = verify.mock.calls[1]!;
          expect([asset, id]).toEqual([assetId, recorded.id]);
          expect(token).not.toBe(verify.mock.calls[0]![2]);
          expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, fresh.csrfToken]]);
        }
        expect(submitInsuranceReview).not.toHaveBeenCalled();
        expect(submitReceiptPolicies).not.toHaveBeenCalled();
        expect(refreshInsuranceComparison).not.toHaveBeenCalled();
        expect(callGatewayWrite).not.toHaveBeenCalled();
        expect(writeThroughGateway).not.toHaveBeenCalled();
      },
    );

    it('blocks the claim list, evidence and its retry after a manager switches organization', async () => {
      const manager = (organizationId: string) => ({
        ...session,
        organizationId,
        accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']),
      });
      const original = manager(session.organizationId);
      jest.mocked(currentSession).mockResolvedValue(original);
      const destination = new URL(
        `${path}?ctx=${pageContext(original)}#insurance-claims`,
        location.origin,
      );
      window.history.replaceState(null, '', destination.href);
      const { rerender } = render(await records(200));
      expect(fetchDossier).toHaveBeenCalledWith(original, assetId);
      expectHistory();
      expect(screen.getByRole('heading', { name: 'پیگیری پرونده‌های خسارت' }).id).toBe(
        destination.hash.slice(1),
      );
      expect(gateway).toHaveBeenCalledWith(
        expect.objectContaining({
          path: `/v1${path}/insurance-quotes?includeOverlap=true`,
          credential: expect.objectContaining({ organizationId: original.organizationId }),
        }),
      );
      const evidence = new URL(
        screen.getByRole<HTMLAnchorElement>('link', { name: 'بررسی مدارک پرونده' }).href,
      );
      expect(evidence.searchParams.get('ctx')).toBe(pageContext(original));
      expect(evidence.searchParams.get('claimFocus')).toBeTruthy();
      const jump = new URL(within(stageNavigation()).getByRole<HTMLAnchorElement>('link').href);
      expect(jump.search).toBe(destination.search);
      expect(jump.hash).toBe(evidence.hash);
      window.history.replaceState(null, '', evidence.href);
      rerender(await records(200, { detailStatus: 503 }));
      const retryUrl = new URL(
        screen.getByRole<HTMLAnchorElement>('link', { name: retryEvidence }).href,
      );

      jest.mocked(currentSession).mockResolvedValue(manager('ORG_2'));
      jest.mocked(fetchDossier).mockClear();
      jest.mocked(readFromGateway).mockClear();
      gateway.mockClear();
      for (const url of [destination, evidence, jump, retryUrl]) {
        expect(url.pathname).toBe(path);
        const shell: ReactElement<{ children: React.ReactNode }> = await AssetDossierPage({
          params: Promise.resolve({ id: assetId }),
          searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
        });
        expect(fetchDossier).not.toHaveBeenCalled();
        expect(readFromGateway).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
        expect(callGatewayWrite).not.toHaveBeenCalled();
        expect(writeThroughGateway).not.toHaveBeenCalled();
        rerender(<>{shell.props.children}</>);
        expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
        expect(screen.queryByLabelText(stageSummary)).toBeNull();
        expect(screen.queryByRole('link', { name: /بررسی مدارک پرونده/ })).toBeNull();
        expect(document.body.innerHTML).not.toContain(recorded.policyNumber);
        expect(document.body.innerHTML).not.toContain(assetId);
      }
    });

    it('retries repeated 503s with a fresh scoped GET and restores the original policy link', async () => {
      const { rerender } = render(await records(503));
      for (const status of [503, 200]) {
        expectHistory();
        expect(screen.queryByLabelText(stageSummary)).toBeNull();
        expect(screen.queryByRole('link', { name: /پیگیری خسارت/ })).toBeNull();
        const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: retry });
        const previous = window.location.search;
        const url = follow(anchor);
        expect(url.pathname).toBe(path);
        expect(url.hash).toBe('#insurance-claims');
        expect(url.search).not.toBe(previous);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          ctx: pageContext(session),
          claimRetry: expect.any(String),
        });
        rerender(await records(status));
      }
      expectHistory();
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      expect(within(stageNavigation()).getByRole('link')).toHaveAttribute('href', `#${row.id}`);
      expect(screen.getByRole('link', { name: /پیگیری خسارت/ })).toHaveAttribute(
        'href',
        `#${row.id}`,
      );
      expect(within(row).getByRole('link', { name: 'بررسی مدارک پرونده' })).toBeVisible();
      expectPrivateFieldsHidden();
    });

    it('retries only the selected evidence after a reorder and recovers the original policy and document counts', async () => {
      const { rerender } = render(await records(200));
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      const policyLink = within(row)
        .getByRole('link', { name: /بیمه‌نامهٔ زمان حادثه/ })
        .getAttribute('href');
      follow(within(row).getByRole('link', { name: 'بررسی مدارک پرونده' }));
      const claims = [{ ...incident, id: 'CLM-TWO' }, incident];
      for (const detailStatus of [503, 408, 429, 200]) {
        rerender(await records(200, { detailStatus, claims }));
        expectHistory();
        const selected = screen.getByRole('listitem', { name: /خسارت ۲/ });
        expect(selected.id).toBe(row.id);
        expect(
          within(selected).getByRole('link', { name: /بیمه‌نامهٔ زمان حادثه/ }),
        ).toHaveAttribute('href', policyLink);
        expect(screen.getByRole('link', { name: 'بررسی مدارک پرونده' })).toBeVisible();
        expect(screen.queryByRole('link', { name: retry })).toBeNull();
        expectPrivateFieldsHidden();
        if (detailStatus === 200) break;
        expect(selected).toHaveTextContent(/وضعیت مدارک نامشخص/);
        expect(selected).not.toHaveTextContent(
          /پیوست‌های ثبت‌شده|مدرک حذف شده|در سازمان فعلی مدرکی|می‌توانید بررسی پرونده/,
        );
        const previous = window.location.search;
        const url = follow(within(selected).getByRole('link', { name: retryEvidence }));
        expect(url.pathname).toBe(path);
        expect(url.hash).toBe(`#${row.id}`);
        expect(url.search).not.toBe(previous);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          ctx: pageContext(session),
          claimFocus: row.id,
          claimRetry: expect.any(String),
        });
      }
      const recovered = document.getElementById(row.id);
      expect(recovered).toHaveTextContent('پیوست‌های ثبت‌شده: ۱. کامل بودن مدارک مشخص نیست.');
      expect(recovered).toHaveTextContent('۱ مدرک حذف شده است.');
      expect(recovered).not.toHaveTextContent(/وضعیت مدارک نامشخص/);
      expect(screen.queryByRole('link', { name: retryEvidence })).toBeNull();
    });

    it.each([403, 'unmatched policy'] as const)(
      'removes selected evidence and its retry on %s',
      async (outcome) => {
        const { rerender } = render(await records(200));
        follow(screen.getByRole('link', { name: 'بررسی مدارک پرونده' }));
        rerender(await records(200, { detailStatus: 200 }));
        expect(screen.getByText(/پیوست‌های ثبت‌شده/)).toBeVisible();
        rerender(await records(200, { detailStatus: 503 }));
        expect(
          screen.queryByText(/پیوست‌های ثبت‌شده|مدرک حذف شده|دورهٔ اعتبار بیمه‌نامه در زمان حادثه/),
        ).toBeNull();
        follow(screen.getByRole('link', { name: retryEvidence }));
        rerender(
          await records(
            200,
            outcome === 403
              ? { detailStatus: outcome }
              : { claims: [{ ...incident, policyId: 'INS-OTHER' }] },
          ),
        );
        expectHistory();
        const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
        expect(row).toHaveTextContent(outcome === 403 ? /اجازهٔ مشاهدهٔ مدارک/ : /تطبیق بیمه‌نامه/);
        expect(row).not.toHaveTextContent(
          /پیوست‌های ثبت‌شده|مدرک حذف شده|دورهٔ اعتبار|وضعیت مدارک نامشخص|می‌توانید بررسی پرونده/,
        );
        expect(screen.queryByRole('link', { name: /بررسی مدارک پرونده/ })).toBeNull();
        expectPrivateFieldsHidden();
      },
    );

    it('removes a previously visible claim and all recovery links on 403', async () => {
      const { rerender } = render(await records(200));
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      rerender(await records(403));
      expectHistory();
      expect(screen.queryByLabelText(stageSummary)).toBeNull();
      expect(screen.getByText(/اجازهٔ دیدن پرونده‌های خسارت/)).toBeVisible();
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      expect(screen.queryByRole('link', { name: /پیگیری خسارت|بررسی مدارک پرونده/ })).toBeNull();
      expect(document.body.innerHTML).not.toContain(row.id);
      expectPrivateFieldsHidden();
    });
  });

  it('shows the original Tehran dates after renewal and clears evidence on a mismatched detail', async () => {
    const session = {
      subject: 'USR_1',
      username: 'manager',
      organizationId: 'ORG_1',
      accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']),
      accessTokenExpiresAt: 2_000_000_000,
      refreshToken: 'test',
      csrfToken: 'csrf',
      issuedAt: 1_900_000_000,
    };
    const renewal = {
      validFrom: '2027-09-30T20:30:00.001Z',
      validTo: '2028-09-30T20:30:00.000Z',
    };
    const incident = {
      id: 'CLM-ONE',
      assetId: 'AST-TEST',
      policyId: recorded.id,
      status: claim.status,
      incidentAt: recorded.validTo,
    };
    const gateway = jest.mocked(readFromGateway);
    gateway.mockResolvedValueOnce(
      ok([policy({ id: 'INS-NEW', ...renewal }), { ...recorded, status: 'EXPIRED' }]),
    );
    const policies = await fetchInsurancePolicies(session, incident.assetId);
    if (policies?.kind !== 'OK') throw new Error('Missing fixture history');
    const read = (focus?: string) =>
      fetchInsuranceClaims(session, incident.assetId, policies.data, focus);
    gateway.mockResolvedValueOnce(ok([incident]));
    const list = await read();
    if (list?.kind !== 'OK' || !list.data[0]) throw new Error('Missing fixture claim');
    const focus = list.data[0].anchor;
    async function dossier(period: typeof coveragePeriod): Promise<AssetRecordsProps> {
      gateway
        .mockResolvedValueOnce(ok([incident]))
        .mockImplementationOnce(async (_, _path, schema) => {
          const detail = schema.safeParse({ ...incident, coveragePeriod: period, documents: [] });
          return detail.success ? ok(detail.data) : { kind: 'MALFORMED', correlationId: 'test' };
        });
      return {
        ...props,
        now: new Date('2028-01-01T00:00:00Z'),
        policies,
        claims: await read(focus),
      };
    }

    const { rerender } = render(<AssetRecords {...await dossier(coveragePeriod)} />);
    const row = (): HTMLElement => screen.getByRole('listitem', { name: /خسارت ۱/ });
    const period = within(row()).getByText(/دورهٔ اعتبار بیمه‌نامه در زمان حادثه/);
    expect(period).toHaveTextContent(
      `از ${formatJalaliDateTime(recorded.validFrom)} تا ${formatJalaliDateTime(recorded.validTo)} به وقت تهران`,
    );
    expect(Array.from(period.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
      recorded.validFrom,
      recorded.validTo,
    ]);
    expect(row()).toHaveTextContent(/در سازمان فعلی مدرکی/);
    rerender(<AssetRecords {...await dossier(renewal)} />);
    expect(row()).toHaveTextContent(/وضعیت مدارک نامشخص/);
    expect(row()).not.toHaveTextContent(/دورهٔ اعتبار|در سازمان فعلی مدرکی|می‌توانید بررسی پرونده/);
    expect(row().querySelector('time')).toBeNull();
  });

  it('shows removed references and a recovery step without promising a replacement or review authority', () => {
    render(
      <AssetRecords
        {...props}
        claims={ok([{ ...claim, evidence: ok({ coveragePeriod, attached: 1, removed: 2 }) }])}
      />,
    );
    expect(screen.getByText(/۲ مدرک حذف شده.*جایگزین/)).toBeInTheDocument();
    expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱.*کامل بودن مدارک مشخص نیست/)).toBeInTheDocument();
    expect(screen.getByText(/در انتظار آغاز بررسی/)).toBeInTheDocument();
    expect(screen.queryByText(/می‌توانید بررسی پرونده/)).toBeNull();
  });

  it('shows confirmed absence and the permitted next step', () => {
    render(
      <AssetRecords
        {...props}
        claims={ok([
          {
            ...claim,
            canStartReview: true,
            evidence: ok({ coveragePeriod, attached: 0, removed: 0 }),
          },
        ])}
      />,
    );
    expect(screen.getByText(/در سازمان فعلی مدرکی/)).toBeInTheDocument();
    expect(screen.getByText(/می‌توانید بررسی پرونده/)).toBeInTheDocument();
  });

  it.each([
    { evidence: { kind: 'FORBIDDEN' } as const, message: /اجازهٔ مشاهدهٔ مدارک/ },
    { evidence: { kind: 'NOT_FOUND' } as const, message: /وضعیت مدارک نامشخص/ },
    {
      evidence: { kind: 'UNAVAILABLE', status: 401, correlationId: 'test' } as const,
      message: /وضعیت مدارک نامشخص/,
    },
    {
      evidence: { kind: 'MALFORMED', correlationId: 'test' } as const,
      message: /وضعیت مدارک نامشخص/,
    },
  ])(
    'does not infer absence or suggest review on a failed detail read %#',
    ({ evidence, message }) => {
      render(
        <AssetRecords {...props} claims={ok([{ ...claim, canStartReview: true, evidence }])} />,
      );
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /بررسی مدارک پرونده/ })).toBeNull();
      expect(
        screen.queryByText(/در سازمان فعلی مدرکی|مدرک حذف شده|می‌توانید بررسی پرونده/),
      ).toBeNull();
    },
  );

  it('uses only the supplied evidence link for a temporary failure and drops it when revoked', () => {
    const evidence = { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' } as const;
    const failed = { ...claim, evidence };
    const { rerender } = render(<AssetRecords {...props} claims={ok([failed])} />);
    expect(screen.getByRole('link', { name: retryEvidence })).toHaveAttribute(
      'href',
      claim.evidenceHref,
    );
    rerender(<AssetRecords {...props} claims={ok([{ ...failed, evidenceHref: null }])} />);
    expect(screen.getByText(/وضعیت مدارک نامشخص/)).toBeVisible();
    expect(screen.queryByRole('link', { name: /بررسی مدارک پرونده/ })).toBeNull();
  });

  it('hides selected evidence and its retry if the scoped policy changes under the same number', () => {
    const replacement = ok([policy({ historyAnchor: 'policy-replacement' })]);
    const { rerender } = render(<AssetRecords {...props} />);
    for (const evidence of [
      ok({ coveragePeriod, attached: 1, removed: 1 }),
      { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' } as const,
    ]) {
      const claims = ok([{ ...claim, evidence }]);
      rerender(<AssetRecords {...props} claims={claims} />);
      expect(document.getElementById(claim.anchor)).toHaveTextContent(
        /پیوست‌های ثبت‌شده|تلاش دوباره/,
      );
      rerender(<AssetRecords {...props} policies={replacement} claims={claims} />);
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      expect(row).toHaveTextContent(/تطبیق بیمه‌نامه/);
      expect(row).not.toHaveTextContent(/پیوست‌های ثبت‌شده|مدرک حذف شده|دورهٔ اعتبار/);
      expect(within(row).queryByRole('link')).toBeNull();
    }
  });

  it('jumps only to the warning on policy mismatch and respects both read denials', () => {
    const { rerender } = render(
      <AssetRecords {...props} claims={ok([{ ...claim, policy: null }])} />,
    );
    const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
    expect(within(stageNavigation()).getByRole('link')).toHaveAttribute('href', `#${row.id}`);
    expect(within(row).getByText(/تطبیق بیمه‌نامه/)).toBeVisible();
    expect(within(row).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('link', { name: /بررسی مدارک پرونده/ })).toBeNull();
    rerender(<AssetRecords {...props} claims={{ kind: 'FORBIDDEN' }} />);
    expect(screen.getByText(/اجازهٔ دیدن پرونده‌های خسارت/)).toBeInTheDocument();
    rerender(<AssetRecords {...props} policies={{ kind: 'FORBIDDEN' }} claims={ok([claim])} />);
    expect(screen.queryByText('پیگیری پرونده‌های خسارت')).toBeNull();
  });
});

describe('the policies', () => {
  it('shows coverage, insurer, number, validity window and the amounts, in Persian', () => {
    render(<AssetRecords policies={ok([policy()])} inspections={ok([])} now={NOW} />);
    const list = screen.getByTestId('policy-list');
    expect(within(list).getByText('بیمه ایران')).toBeInTheDocument();
    expect(within(list).getByText('POL-1405-77')).toBeInTheDocument();
    expect(within(list).getByText('جامع (بدنه)')).toBeInTheDocument();
    expect(within(list).getByText('معتبر')).toBeInTheDocument();
    expect(within(list).getByText('تأیید نشده است')).toBeInTheDocument();
    expect(within(list).queryByText('مقایسهٔ شبیه‌سازی‌شده')).not.toBeInTheDocument();
    // Solar Hijri, Persian digits.
    expect(list.textContent).toMatch(/۱۴۰۵/);
    expect(list.textContent).toMatch(/۲۶۴ روز مانده/);
    expect(list.textContent).toMatch(/حق بیمه/);
    expect(list.textContent).toMatch(/سرمایهٔ بیمه/);
  });

  it.each([
    ['MATCH', 'CANCELLED', 'لغوشده', /با نمونه مطابقت دارند/],
    ['MISMATCH', 'ACTIVE', 'معتبر', /با نمونه مغایرت دارد/],
    ['UNAVAILABLE', 'ACTIVE', 'معتبر', /اطلاعات نمونه در دسترس نیست/],
  ] as const)(
    'separates simulated %s from recorded validity and live confirmation',
    (result, status, badge, message) => {
      const row = policy({
        status,
        verification: { source: 'FIXTURE', result, live: 'UNCONFIRMED' },
      });
      render(<AssetRecords policies={ok([row])} inspections={ok([])} now={NOW} />);
      const list = within(screen.getByTestId('policy-list'));
      expect(list.getByText('وضعیت بر اساس سوابق')).toBeInTheDocument();
      expect(list.getByText(badge)).toBeInTheDocument();
      expect(list.getByText('استعلام زنده از بیمه‌گر')).toBeInTheDocument();
      expect(list.getByText('تأیید نشده است')).toBeInTheDocument();
      expect(list.getByText('مقایسهٔ شبیه‌سازی‌شده')).toBeInTheDocument();
      expect(list.getByText(message)).toBeInTheDocument();
    },
  );

  it.each([
    [undefined, 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.'],
    [
      'IDENTITY_ONLY',
      'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند. تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.',
    ],
    [
      'IDENTITY_AND_PERIOD',
      'شمارهٔ بیمه‌نامه، بیمه‌گر، نوع پوشش و تاریخ‌های شروع و پایان اعتبار با نمونه مطابقت دارند.',
    ],
  ] as const)(
    'limits a fixture match to its reported scope %s even on a cancelled policy',
    (scope, message) => {
      const row = policy({
        status: 'CANCELLED',
        verification: { source: 'FIXTURE', result: 'MATCH', live: 'UNCONFIRMED', scope },
      });
      render(<AssetRecords policies={ok([row])} inspections={ok([])} now={NOW} />);
      const list = within(screen.getByTestId('policy-list'));
      expect(list.getByText(message)).toBeVisible();
      expect(list.getByText('لغوشده')).toBeVisible();
      expect(list.getByText('تأیید نشده است')).toBeVisible();
      expect(list.queryByText(/طبق مدرک آفلاین/)).toBeNull();
    },
  );

  it.each([
    [['validFrom'], 'تاریخ شروع اعتبار'],
    [['validTo'], 'تاریخ پایان اعتبار'],
    [['validTo', 'validFrom'], 'تاریخ شروع اعتبار و تاریخ پایان اعتبار'],
  ] as const)('labels only the differing dates %j in Persian, start first', (fields, label) => {
    const row = policy({
      verification: {
        source: 'FIXTURE',
        result: 'MISMATCH',
        live: 'UNCONFIRMED',
        mismatchedFields: [...fields],
      },
    });
    render(<AssetRecords policies={ok([row])} inspections={ok([])} now={NOW} />);
    const list = within(screen.getByTestId('policy-list'));
    expect(list.getByText(`مغایرت با نمونه در ${label}`)).toBeVisible();
    expect(list.getByText('تأیید نشده است')).toBeVisible();
  });

  describe('refreshing an unavailable fixture', () => {
    const refresh = { assetId: 'AST-A', policyId: 'INS_1', token: 'view', csrfToken: 'csrf' };
    const row = policy({
      verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'UNAVAILABLE' },
      verificationRefresh: refresh,
    });
    const props = {
      policies: ok([row]),
      inspections: ok([]),
      now: NOW,
      quoteLinks: { assetId: refresh.assetId, context: 'pinned' },
    };
    const button = () => screen.queryByRole('button', { name: 'بررسی دوبارهٔ نمونه' });
    const action = jest.mocked(submitPolicyVerification);
    const batch = jest.mocked(submitPolicyVerifications);
    const group = () => screen.queryByRole('button', { name: /بررسی گروهی نمونه/ });
    const second = {
      ...row,
      id: 'INS_2',
      verificationRefresh: { ...refresh, policyId: 'INS_2', token: 'two' },
    };
    afterEach(() => {
      action.mockReset();
      batch.mockReset();
    });

    const overflow = Array.from({ length: MAX_VERIFICATION_SELECTIONS + 1 }, (_, index) => {
      const id = `INS_OVERFLOW_${index}`;
      return {
        ...row,
        id,
        policyNumber: `POL-${index}`,
        verificationRefresh: { ...refresh, policyId: id, token: `signed-selection-${index}` },
      };
    });
    const picker = () =>
      within(screen.getByRole('group', { name: 'انتخاب بیمه‌نامه برای مقایسهٔ شبیه‌سازی‌شده' }));
    const submit = () => picker().getByRole('button', { name: /بررسی گروهی نمونه/ });
    const match = {
      kind: 'CHECKED',
      result: 'MATCH',
      message: 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
    } as const;

    it('keeps a saved mismatch retryable until corrected without claiming issuance or live confirmation', async () => {
      const mismatch = policy({
        verification: {
          source: 'FIXTURE',
          live: 'UNCONFIRMED',
          result: 'MISMATCH',
          scope: 'IDENTITY_ONLY',
          mismatchedFields: ['coverage'],
        },
        verificationRefresh: refresh,
      });
      const message = 'مغایرت با نمونه در بیمه‌گر';
      action
        .mockResolvedValueOnce({ kind: 'CHECKED', result: 'MISMATCH', message })
        .mockResolvedValueOnce(match);
      render(<AssetRecords {...props} policies={ok([mismatch])} />);
      const list = within(screen.getByTestId('policy-list'));
      expect(list.getByRole('listitem')).toHaveAttribute('data-mismatch', 'true');
      fireEvent.click(button()!);
      expect(await list.findByText(message)).toBeInTheDocument();
      expect(list.getByRole('listitem')).toHaveAttribute('data-mismatch', 'true');
      fireEvent.click(list.getByRole('button', { name: 'بررسی دوبارهٔ وضعیت نمونه' }));
      expect(await list.findByText(match.message)).toBeInTheDocument();
      expect(list.getByRole('listitem')).toHaveAttribute('data-mismatch', 'false');
      expect(list.getByText('تأیید نشده است')).toBeInTheDocument();
      expect(list.queryByText('مدرک صدور بیمه‌نامه')).not.toBeInTheDocument();
      expect(action).toHaveBeenCalledTimes(2);
      expect(action).toHaveBeenCalledWith(
        refresh.assetId,
        row.id,
        refresh.token,
        expect.any(FormData),
      );
      expect(submitInsuranceReview).not.toHaveBeenCalled();
    });

    describe('offline issuance evidence', () => {
      const confirmed: InsurancePolicySummary = {
        ...row,
        issuance: 'ISSUED',
        verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'MATCH' },
      };
      const retry = () => screen.getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' });
      const issued = /صدور این بیمه‌نامه را تأیید می‌کند/;
      const revoked = /صدور این بیمه‌نامه لغو شده است/;
      const unavailable = /مدرک معتبری برای بررسی صدور در دسترس نیست/;
      const missing = overflow.map((item) => ({
        ...item,
        verification: confirmed.verification,
        issuance: 'UNAVAILABLE' as const,
      }));
      const evidenceBatch = () =>
        screen.getByRole('button', { name: /بررسی گروهی مدرک صدور و نمونه/ });

      describe('comparison-only retries', () => {
        const policies = [
          { ...overflow[0]!, issuance: 'ISSUED' },
          { ...overflow[1]!, issuance: 'REVOKED' },
          { ...overflow[2]!, issuance: 'UNAVAILABLE' },
        ] as const;
        const selection = { name: 'انتخاب بیمه‌نامه برای تکرار مقایسه با نمونه' };
        const comparisons = () => within(screen.getByRole('group', selection));
        const compare = () => comparisons().getByRole('button', { name: /تکرار مقایسه با نمونه/ });
        const selectAll = () =>
          fireEvent.click(comparisons().getByRole('button', { name: /انتخاب همه/ }));

        it('keeps offline verdicts through mixed and missing results and retries only the remaining comparison', async () => {
          let finish!: (value: VerificationResults) => void;
          batch.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          );
          action.mockResolvedValueOnce(match);
          render(<AssetRecords {...props} policies={ok([...policies, confirmed, missing[3]!])} />);
          const list = within(screen.getByTestId('policy-list'));
          const policyRow = (number: string) => within(list.getByText(number).closest('li')!);
          const expectEvidence = (): void => {
            expect(policyRow('POL-0').getByText(issued)).toBeVisible();
            expect(policyRow('POL-1').getByText(revoked)).toBeVisible();
            expect(policyRow('POL-2').getByText(unavailable)).toBeVisible();
            expect(list.getAllByText('تأیید نشده است')).toHaveLength(5);
            expect(list.getAllByText(/۱۲۰٬۰۰۰٬۰۰۰/)).toHaveLength(5);
          };
          expect(evidenceBatch()).toHaveTextContent('(۲)');
          expect(comparisons().getAllByRole('checkbox')).toHaveLength(3);
          expect(compare()).toBeDisabled();
          selectAll();
          fireEvent.click(compare());
          expect(compare()).toBeDisabled();
          fireEvent.click(compare());
          expect(batch).toHaveBeenCalledTimes(1);
          expect(batch).toHaveBeenCalledWith(
            refresh.assetId,
            policies.map(({ verificationRefresh: { policyId, token } }) => ({ policyId, token })),
            expect.any(FormData),
          );
          expect(Array.from(batch.mock.calls[0]![2].entries())).toEqual([
            [CSRF_FIELD, refresh.csrfToken],
          ]);
          expect(list.getAllByText('در حال بررسی نمونه…')).toHaveLength(3);
          expect(list.queryByText('در حال بررسی مدرک صدور…')).toBeNull();
          expectEvidence();
          await act(async () =>
            finish({
              kind: 'RESULTS',
              checks: [
                {
                  policyId: policies[2].id,
                  state: {
                    ...match,
                    result: 'MISMATCH',
                    message: 'مغایرت با نمونه در نوع پوشش',
                    issuance: 'ISSUED',
                  },
                },
                { policyId: policies[1].id, state: { ...match, issuance: 'ISSUED' } },
              ],
            }),
          );
          expectEvidence();
          expect(policyRow('POL-1').getByText(match.message)).toBeVisible();
          expect(policyRow('POL-2').getByText('مغایرت با نمونه در نوع پوشش')).toBeVisible();
          expect(comparisons().getByRole('checkbox', { name: /POL-0/ })).toBeChecked();
          expect(compare()).toHaveTextContent('(۱)');
          expect(screen.getByRole('radio', { name: 'مغایرت با نمونه (۱)' })).toBeInTheDocument();
          await act(async () => {
            fireEvent.click(compare());
          });
          expect(action).toHaveBeenCalledWith(
            refresh.assetId,
            policies[0].id,
            policies[0].verificationRefresh.token,
            expect.any(FormData),
          );
          expect(screen.queryByRole('group', selection)).toBeNull();
          expect(policyRow('POL-0').getByText(match.message)).toBeVisible();
          expect(evidenceBatch()).toHaveTextContent('(۲)');
          expectEvidence();
          expect(submitInsuranceReview).not.toHaveBeenCalled();
        });

        it('keeps bounded legacy picks when a newly issued policy finishes its comparison first', async () => {
          action.mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: 'اطلاعات نمونه در دسترس نیست.',
            issuance: 'ISSUED',
          });
          batch.mockResolvedValueOnce({
            kind: 'RESULTS',
            checks: [{ policyId: confirmed.id, state: match }],
          });
          render(<AssetRecords {...props} policies={ok([confirmed, ...overflow])} />);
          expect(screen.queryByRole('group', selection)).toBeNull();
          await act(async () => {
            fireEvent.click(retry());
          });
          fireEvent.click(comparisons().getByRole('button', { name: /مورد اول/ }));
          expect(comparisons().getByRole('checkbox', { name: /POL-50/ })).toBeDisabled();
          await act(async () => {
            fireEvent.click(compare());
          });
          expect(batch.mock.calls[0]![1]).toHaveLength(MAX_VERIFICATION_SELECTIONS);
          expect(screen.getByText(issued)).toBeVisible();
          expect(comparisons().getAllByRole('checkbox', { checked: true })).toHaveLength(
            MAX_VERIFICATION_SELECTIONS - 1,
          );
          expect(comparisons().getByRole('checkbox', { name: /POL-50/ })).not.toBeChecked();
        });

        it('drops hidden picks, excludes unauthorized rows and stops retrying refused comparisons', async () => {
          const rows = ok([
            ...policies,
            { ...overflow[3]!, issuance: 'ISSUED' as const, verificationRefresh: undefined },
            { ...overflow[4]!, issuance: 'REVOKED' as const, verificationRefresh: refresh },
            {
              ...overflow[5]!,
              issuance: 'ISSUED' as const,
              verificationRefresh: { ...overflow[5]!.verificationRefresh, assetId: 'AST-B' },
            },
          ]);
          const view = render(
            <AssetRecords {...props} policies={rows} quotes={{ kind: 'FORBIDDEN' }} />,
          );
          expect(screen.queryByRole('group', selection)).toBeNull();
          view.rerender(<AssetRecords {...props} policies={rows} />);
          expect(comparisons().getAllByRole('checkbox')).toHaveLength(3);
          selectAll();
          const search = screen.getByRole('searchbox');
          fireEvent.change(search, { target: { value: policies[0].policyNumber } });
          expect(comparisons().getAllByRole('checkbox')).toHaveLength(1);
          fireEvent.change(search, { target: { value: '' } });
          expect(comparisons().getAllByRole('checkbox', { checked: true })).toHaveLength(1);
          fireEvent.click(comparisons().getByRole('checkbox', { name: /POL-1/ }));
          batch.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
          await act(async () => {
            fireEvent.click(compare());
          });
          expect(batch).toHaveBeenCalledWith(
            refresh.assetId,
            policies
              .slice(0, 2)
              .map(({ verificationRefresh: { policyId, token } }) => ({ policyId, token })),
            expect.any(FormData),
          );
          expect(screen.queryByText(issued)).toBeNull();
          expect(screen.queryByText(revoked)).toBeNull();
          expect(screen.getAllByRole('link', { name: returnToDossier })).toHaveLength(2);
          expect(comparisons().getByRole('checkbox', { name: /POL-2/ })).not.toBeChecked();
          expect(compare()).toBeDisabled();
          expect(retry()).toBeEnabled();
          expect(action).not.toHaveBeenCalled();
        });

        it('forgets picks and ignores late replies after a tenant change with reused asset and policy IDs', async () => {
          let finish!: (value: VerificationResults) => void;
          batch.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          );
          const view = render(<AssetRecords {...props} policies={ok([...policies])} />);
          selectAll();
          fireEvent.click(compare());
          const other = policies.map((item) => ({
            ...item,
            verificationRefresh: {
              ...item.verificationRefresh,
              token: `other-${item.id}`,
              csrfToken: 'other-csrf',
            },
          }));
          view.rerender(
            <AssetRecords
              {...props}
              quoteLinks={{ assetId: refresh.assetId, context: 'other-tenant' }}
              policies={ok(other)}
            />,
          );
          expect(compare()).toBeDisabled();
          expect(comparisons().queryByRole('checkbox', { checked: true })).toBeNull();
          fireEvent.click(comparisons().getByRole('checkbox', { name: /POL-0/ }));
          action.mockResolvedValueOnce({ ...match, issuance: 'UNAVAILABLE' });
          await act(async () => {
            fireEvent.click(compare());
          });
          const target = other[0]!.verificationRefresh;
          expect(action).toHaveBeenCalledWith(
            target.assetId,
            target.policyId,
            target.token,
            expect.any(FormData),
          );
          expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
            [CSRF_FIELD, target.csrfToken],
          ]);
          await act(async () => finish({ kind: 'REFUSED', reason: 'CSRF' }));
          expect(screen.getByText(issued)).toBeVisible();
          expect(screen.getByText(revoked)).toBeVisible();
          expect(screen.getByText(match.message)).toBeVisible();
          expect(screen.queryByRole('link', { name: returnToDossier })).toBeNull();
          expect(comparisons().getAllByRole('checkbox')).toHaveLength(2);
          expect(view.container.innerHTML).not.toContain(target.token);
        });
      });

      it('batches matched policies with missing evidence and retries only unresolved signed rows', async () => {
        const policies = [...missing.slice(0, 5), second];
        const targets = policies.map(({ verificationRefresh: { policyId, token } }) => ({
          policyId,
          token,
        }));
        const outage = {
          kind: 'CHECKED',
          result: 'UNAVAILABLE',
          message: 'اطلاعات نمونه در دسترس نیست.',
        } as const;
        let finish!: (value: VerificationResults) => void;
        batch
          .mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          )
          .mockResolvedValueOnce({
            kind: 'RESULTS',
            checks: targets.slice(2, 5).map(({ policyId }) => ({
              policyId,
              state: { ...match, issuance: 'ISSUED' },
            })),
          });
        render(<AssetRecords {...props} policies={ok(policies)} />);
        const list = within(screen.getByTestId('policy-list'));
        const fixtureOutages = () =>
          screen.getByRole('radio', { name: /اطلاعات نمونه در دسترس نیست/ });
        expect(fixtureOutages()).toHaveAccessibleName(/\(۱\)/);
        expect(evidenceBatch()).toHaveTextContent('(۶)');
        fireEvent.click(evidenceBatch());
        expect(evidenceBatch()).toBeDisabled();
        expect(list.getAllByText('در حال بررسی مدرک صدور…')).toHaveLength(5);
        fireEvent.click(evidenceBatch());
        expect(batch).toHaveBeenCalledTimes(1);
        expect(batch).toHaveBeenCalledWith(refresh.assetId, targets, expect.any(FormData));
        expect(Array.from(batch.mock.calls[0]![2].entries())).toEqual([
          [CSRF_FIELD, refresh.csrfToken],
        ]);
        await act(async () =>
          finish({
            kind: 'RESULTS',
            // Out of order, one missing verdict and one missing policy.
            checks: [
              { policyId: second.id, state: match },
              { policyId: missing[3]!.id, state: match },
              { policyId: missing[1]!.id, state: { ...outage, issuance: 'REVOKED' } },
              { policyId: missing[0]!.id, state: { ...outage, issuance: 'ISSUED' } },
              { policyId: missing[2]!.id, state: { ...match, issuance: 'UNAVAILABLE' } },
            ],
          }),
        );
        expect(list.getByText(issued)).toBeVisible();
        expect(list.getByText(revoked)).toBeVisible();
        expect(list.getAllByText(unavailable)).toHaveLength(3);
        expect(list.getAllByText(match.message)).toHaveLength(3);
        expect(list.getAllByText('تأیید نشده است')).toHaveLength(policies.length);
        expect(fixtureOutages()).toHaveAccessibleName(/\(۳\)/);
        expect(evidenceBatch()).toHaveTextContent('(۳)');
        await act(async () => {
          fireEvent.click(evidenceBatch());
        });
        expect(batch).toHaveBeenNthCalledWith(
          2,
          refresh.assetId,
          targets.slice(2, 5),
          expect.any(FormData),
        );
        expect(list.getAllByText(issued)).toHaveLength(4);
        expect(list.queryByText(unavailable)).toBeNull();
        expect(screen.queryByRole('button', { name: /بررسی گروهی/ })).toBeNull();
        expect(action).not.toHaveBeenCalled();
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it('scopes evidence batches to the authorized history, visible filter and search', async () => {
        const policies = ok([
          row,
          second,
          ...missing.slice(0, 2).map((item) => ({ ...item, policyNumber: row.policyNumber })),
          missing[2]!,
          { ...missing[3]!, verificationRefresh: undefined },
          { ...missing[4]!, verificationRefresh: refresh },
          {
            ...missing[5]!,
            verificationRefresh: { ...missing[5]!.verificationRefresh, assetId: 'AST-B' },
          },
          { ...missing[6]!, issuance: 'REVOKED' as const },
          { ...missing[7]!, issuance: 'ISSUED' as const },
        ]);
        batch
          .mockResolvedValueOnce({
            kind: 'RESULTS',
            checks: [row, second].map(({ id }) => ({ policyId: id, state: match })),
          })
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        const view = render(
          <AssetRecords {...props} policies={policies} quotes={{ kind: 'FORBIDDEN' }} />,
        );
        expect(screen.queryByRole('button', { name: /بررسی گروهی/ })).toBeNull();
        expect(screen.queryByText(unavailable)).toBeNull();
        view.rerender(<AssetRecords {...props} policies={policies} />);
        expect(evidenceBatch()).toHaveTextContent('(۵)');
        expect(screen.getAllByText(unavailable)).toHaveLength(3);
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: row.policyNumber } });
        expect(evidenceBatch()).toHaveTextContent('(۴)');
        fireEvent.click(screen.getByRole('radio', { name: /اطلاعات نمونه در دسترس نیست/ }));
        expect(group()).toHaveTextContent('(۲)');
        await act(async () => {
          fireEvent.click(group()!);
        });
        expect(batch).toHaveBeenNthCalledWith(
          1,
          refresh.assetId,
          [
            { policyId: row.id, token: refresh.token },
            { policyId: second.id, token: 'two' },
          ],
          expect.any(FormData),
        );
        expect(screen.queryByRole('button', { name: /بررسی گروهی/ })).toBeNull();
        fireEvent.click(screen.getByRole('radio', { name: /همهٔ بیمه‌نامه‌ها/ }));
        expect(evidenceBatch()).toHaveTextContent('(۲)');
        await act(async () => {
          fireEvent.click(evidenceBatch());
        });
        expect(batch).toHaveBeenNthCalledWith(
          2,
          refresh.assetId,
          missing.slice(0, 2).map(({ verificationRefresh: { policyId, token } }) => ({
            policyId,
            token,
          })),
          expect.any(FormData),
        );
        expect(screen.queryByRole('button', { name: /بررسی گروهی/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' })).toBeNull();
        expect(screen.getAllByRole('link', { name: returnToDossier })).toHaveLength(2);
        expect(action).not.toHaveBeenCalled();
      });

      it('keeps only the selected evidence retry when a mixed manual batch shrinks below the limit', async () => {
        const policies = [confirmed, ...overflow.slice(0, MAX_VERIFICATION_SELECTIONS)];
        action
          .mockResolvedValueOnce(match)
          .mockResolvedValueOnce({ ...match, issuance: 'REVOKED' });
        batch.mockResolvedValueOnce({
          kind: 'RESULTS',
          checks: [{ policyId: overflow[0]!.id, state: match }],
        });
        render(<AssetRecords {...props} policies={ok(policies)} />);
        // A fresh check without evidence makes the previously issued row eligible.
        await act(async () => {
          fireEvent.click(retry());
        });
        const selection = within(
          screen.getByRole('group', { name: /انتخاب بیمه‌نامه برای بررسی مدرک صدور/ }),
        );
        const selectedBatch = () =>
          selection.getByRole('button', { name: /بررسی گروهی مدرک صدور و نمونه/ });
        fireEvent.click(selection.getByRole('checkbox', { name: /POL-0/ }));
        expect(selection.getByRole('button', { name: /بررسی گروهی نمونه/ })).toHaveTextContent(
          '(۱)',
        );
        fireEvent.click(selection.getByRole('checkbox', { name: /مدرک صدور در دسترس نیست/ }));
        expect(selectedBatch()).toHaveTextContent('(۲)');
        await act(async () => {
          fireEvent.click(selectedBatch());
        });
        expect(batch).toHaveBeenCalledWith(
          refresh.assetId,
          [
            { policyId: confirmed.id, token: refresh.token },
            { policyId: overflow[0]!.id, token: overflow[0]!.verificationRefresh.token },
          ],
          expect.any(FormData),
        );
        expect(selectedBatch()).toHaveTextContent('(۱)');
        await act(async () => {
          fireEvent.click(selectedBatch());
        });
        expect(action).toHaveBeenNthCalledWith(
          2,
          refresh.assetId,
          confirmed.id,
          refresh.token,
          expect.any(FormData),
        );
        expect(screen.getByText(revoked)).toBeVisible();
        expect(submit()).toBeDisabled();
        expect(batch).toHaveBeenCalledTimes(1);
      });

      it('replaces confirmation with revocation without changing coverage, money or live verification', async () => {
        let finish!: (value: VerificationState) => void;
        action.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        render(<AssetRecords {...props} policies={ok([confirmed])} />);
        const list = within(screen.getByTestId('policy-list'));
        expect(list.getByText(issued).closest('[dir]')).toHaveAttribute('dir', 'rtl');
        expect(list.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
        expect(
          list.getByText(/این بررسی پرداخت یا اعتبار فعلی پوشش را تأیید نمی‌کند/),
        ).toBeVisible();
        expect(button()).toBeNull();
        fireEvent.click(retry());
        expect(retry()).toBeDisabled();
        expect(list.queryByText(issued)).toBeNull();
        expect(list.getByText(/در حال بررسی مدرک صدور/)).toBeVisible();
        expect(action).toHaveBeenCalledWith(
          refresh.assetId,
          row.id,
          refresh.token,
          expect.any(FormData),
        );
        const form = action.mock.calls[0]?.[3];
        if (!form) throw new Error('expected verification form');
        expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, refresh.csrfToken]]);
        await act(async () => finish({ ...match, issuance: 'REVOKED' }));
        expect(list.getByText(revoked)).toBeVisible();
        expect(list.queryByText(issued)).toBeNull();
        expect(list.getByText(match.message)).toBeVisible();
        expect(list.getByText('معتبر')).toBeVisible();
        expect(list.getByText('تأیید نشده است')).toBeVisible();
        expect(list.getByText(/۱۲۰٬۰۰۰٬۰۰۰/)).toBeVisible();
        expect(retry()).toBeEnabled();
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it.each([
        { kind: 'UNAVAILABLE' },
        { kind: 'REFUSED', reason: 'CSRF' },
        { ...match, issuance: 'UNAVAILABLE' },
        match,
      ] as const)(
        'clears stale confirmation when fresh evidence is unavailable %#',
        async (state) => {
          action.mockResolvedValueOnce(state);
          render(<AssetRecords {...props} policies={ok([confirmed])} />);
          fireEvent.click(retry());
          expect(await screen.findByText(unavailable)).toBeVisible();
          expect(screen.queryByText(issued)).toBeNull();
          expect(screen.queryByText(revoked)).toBeNull();
          if (state.kind === 'REFUSED') {
            expect(screen.queryByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' })).toBeNull();
            expect(screen.getByRole('link', { name: returnToDossier })).toHaveAttribute(
              'href',
              '/assets/AST-A?policyRetry=1&ctx=pinned#policies',
            );
          } else {
            expect(retry()).toBeEnabled();
            expect(screen.queryByRole('link', { name: returnToDossier })).toBeNull();
          }
        },
      );

      it('can confirm issuance independently while the simulated comparison remains unavailable', async () => {
        action.mockResolvedValueOnce({
          kind: 'CHECKED',
          result: 'UNAVAILABLE',
          message: 'اطلاعات نمونه در دسترس نیست.',
          issuance: 'ISSUED',
        });
        render(<AssetRecords {...props} policies={ok([{ ...row, issuance: 'UNAVAILABLE' }])} />);
        expect(screen.getByText(unavailable)).toBeVisible();
        expect(button()).toBeNull();
        fireEvent.click(retry());
        expect(await screen.findByText(issued)).toBeVisible();
        expect(screen.getByText('اطلاعات نمونه در دسترس نیست.')).toBeVisible();
        expect(screen.getByText('تأیید نشده است')).toBeVisible();
      });

      it.each([undefined, { ...refresh, assetId: 'AST-B' }, { ...refresh, policyId: second.id }])(
        'hides evidence without a matching selection %#',
        (verificationRefresh) => {
          render(
            <AssetRecords {...props} policies={ok([{ ...confirmed, verificationRefresh }])} />,
          );
          expect(screen.queryByText('مدرک صدور بیمه‌نامه')).toBeNull();
          expect(screen.queryByText(issued)).toBeNull();
          expect(screen.queryByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' })).toBeNull();
        },
      );
    });

    it('caps the visible selection and retries only outstanding picks even below the limit', async () => {
      const targets = overflow.slice(1).map(({ verificationRefresh: { policyId, token } }) => ({
        policyId,
        token,
      }));
      const outage = {
        kind: 'CHECKED',
        result: 'UNAVAILABLE',
        message: 'اطلاعات نمونه در دسترس نیست.',
      } as const;
      batch
        .mockResolvedValueOnce({
          kind: 'RESULTS',
          // One check is missing, another still has no fixture.
          checks: targets
            .slice(1)
            .map(({ policyId }, i) => ({ policyId, state: i ? match : outage })),
        })
        .mockResolvedValueOnce({
          kind: 'RESULTS',
          checks: [{ policyId: targets[0]!.policyId, state: match }],
        });
      action.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      render(<AssetRecords {...props} policies={ok(overflow)} />);
      expect(submit()).toBeDisabled();
      const boxes = picker().getAllByRole('checkbox');
      expect(boxes).toHaveLength(overflow.length);
      fireEvent.click(picker().getByRole('button', { name: /مورد اول/ }));
      expect(boxes.at(-1)).toBeDisabled();
      fireEvent.click(boxes[0]!);
      fireEvent.click(boxes.at(-1)!);
      expect(boxes[0]).toBeDisabled();
      await act(async () => {
        fireEvent.click(submit());
      });
      expect(batch).toHaveBeenNthCalledWith(1, refresh.assetId, targets, expect.any(FormData));
      expect(Array.from(batch.mock.calls[0]![2].entries())).toEqual([
        [CSRF_FIELD, refresh.csrfToken],
      ]);
      expect(picker().getAllByRole('checkbox', { checked: true })).toHaveLength(2);
      expect(picker().getByRole('checkbox', { name: /POL-0/ })).not.toBeChecked();
      const list = within(screen.getByTestId('policy-list'));
      expect(list.getAllByText(match.message)).toHaveLength(targets.length - 2);
      expect(list.getAllByText('مقایسهٔ شبیه‌سازی‌شده')).toHaveLength(overflow.length);
      expect(list.getAllByText('تأیید نشده است')).toHaveLength(overflow.length);
      await act(async () => {
        fireEvent.click(submit());
      });
      expect(batch).toHaveBeenNthCalledWith(
        2,
        refresh.assetId,
        targets.slice(0, 2),
        expect.any(FormData),
      );
      expect(submit()).toHaveTextContent('(۱)');
      await act(async () => {
        fireEvent.click(submit());
      });
      expect(action).toHaveBeenCalledWith(
        refresh.assetId,
        targets[1]!.policyId,
        targets[1]!.token,
        expect.any(FormData),
      );
      expect(submit()).toBeDisabled();
      expect(picker().getAllByRole('checkbox')).toHaveLength(1);
      expect(button()).toBeEnabled();
      expect(screen.getByRole('link', { name: returnToDossier })).toBeVisible();
      expect(submitInsuranceReview).not.toHaveBeenCalled();
    });

    it('drops filtered picks and excludes pending, unsigned, foreign and forbidden policies', async () => {
      let finish!: (value: VerificationState) => void;
      action.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      let finishBatch!: (value: VerificationResults) => void;
      batch.mockReturnValueOnce(
        new Promise((resolve) => {
          finishBatch = resolve;
        }),
      );
      const policies = ok([
        row,
        second,
        { ...overflow[0]!, policyNumber: row.policyNumber },
        { ...overflow[1]!, policyNumber: row.policyNumber, verificationRefresh: undefined },
        {
          ...overflow[2]!,
          policyNumber: row.policyNumber,
          verificationRefresh: { ...overflow[2]!.verificationRefresh, assetId: 'AST-B' },
        },
        ...overflow.slice(3),
      ]);
      const view = render(<AssetRecords {...props} policies={policies} />);
      fireEvent.click(picker().getByRole('button', { name: /مورد اول/ }));
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: row.policyNumber } });
      expect(picker().getAllByRole('checkbox')).toHaveLength(3);
      const list = within(screen.getByTestId('policy-list'));
      fireEvent.click(list.getAllByRole('button', { name: 'بررسی دوبارهٔ نمونه' })[0]!);
      expect(picker().getAllByRole('checkbox')[0]).toBeDisabled();
      fireEvent.click(submit());
      expect(submit()).toBeDisabled();
      fireEvent.click(submit());
      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch).toHaveBeenCalledWith(
        refresh.assetId,
        [
          { policyId: second.id, token: 'two' },
          { policyId: overflow[0]!.id, token: overflow[0]!.verificationRefresh.token },
        ],
        expect.any(FormData),
      );
      await act(async () => {
        finishBatch({ kind: 'UNAVAILABLE' });
        finish(match);
      });
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
      expect(picker().getAllByRole('checkbox', { checked: true })).toHaveLength(2);
      fireEvent.click(picker().getByRole('button', { name: 'پاک کردن انتخاب‌ها' }));
      expect(submit()).toBeDisabled();
      view.rerender(<AssetRecords {...props} policies={policies} quotes={{ kind: 'FORBIDDEN' }} />);
      expect(group()).toBeNull();
      expect(button()).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
    });

    it('retries only visible eligible cards once and keeps the remaining outage individually retryable', async () => {
      const hidden = {
        ...row,
        id: 'INS_3',
        policyNumber: 'POL-OTHER',
        verificationRefresh: { ...refresh, policyId: 'INS_3', token: 'three' },
      };
      const foreign = {
        ...row,
        id: 'INS_4',
        verificationRefresh: { ...refresh, assetId: 'AST-B', policyId: 'INS_4', token: 'four' },
      };
      let resolve!: (value: VerificationResults) => void;
      batch.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      render(<AssetRecords {...props} policies={ok([row, second, hidden, foreign])} />);
      expect(group()).toHaveTextContent('(۳)');
      fireEvent.click(screen.getByRole('radio', { name: /مغایرت با نمونه/ }));
      expect(group()).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: /اطلاعات نمونه در دسترس نیست/ }));
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: row.policyNumber } });
      expect(group()).toHaveTextContent('(۲)');
      fireEvent.click(group()!);
      expect(group()).toBeDisabled();
      fireEvent.click(group()!);
      for (const control of screen.getAllByRole('button', { name: 'بررسی دوبارهٔ نمونه' })) {
        expect(control).toBeDisabled();
        fireEvent.click(control);
      }
      expect(action).not.toHaveBeenCalled();
      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch).toHaveBeenCalledWith(
        refresh.assetId,
        [
          { policyId: row.id, token: refresh.token },
          { policyId: second.id, token: 'two' },
        ],
        expect.any(FormData),
      );
      expect(Array.from(batch.mock.calls[0]![2].entries())).toEqual([
        [CSRF_FIELD, refresh.csrfToken],
      ]);
      await act(async () =>
        resolve({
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
                result: 'MISMATCH',
                message: 'مغایرت با نمونه در نوع پوشش',
              },
            },
          ],
        }),
      );
      expect(group()).toBeNull();
      expect(screen.getByRole('radio', { name: 'مغایرت با نمونه (۱)' })).toBeInTheDocument();
      expect(button()).toBeEnabled();
      action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      fireEvent.click(button()!);
      expect(await screen.findByText(/بررسی دوبارهٔ نمونه ممکن نشد/)).toBeInTheDocument();
      expect(action).toHaveBeenCalledWith(refresh.assetId, second.id, 'two', expect.any(FormData));
      fireEvent.change(search, { target: { value: '' } });
      expect(group()).toHaveTextContent('(۲)');
      expect(submitInsuranceReview).not.toHaveBeenCalled();
    });

    it('keeps filters and retries available after an outage on a focused history link', async () => {
      const original = window.location.href;
      try {
        window.history.replaceState(null, '', '?ctx=pinned&policyFocus=policy-two');
        batch.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
        render(
          <AssetRecords
            {...props}
            policies={ok([row, { ...second, historyAnchor: 'policy-two' }])}
          />,
        );
        const search = screen.getByRole('searchbox');
        fireEvent.change(search, { target: { value: row.policyNumber } });
        const radio = screen.getByRole('radio', { name: /اطلاعات نمونه در دسترس نیست/ });
        fireEvent.click(radio);
        fireEvent.click(group()!);
        expect(await screen.findAllByText(/بررسی دوبارهٔ نمونه ممکن نشد/)).toHaveLength(2);
        expect(radio).toBeChecked();
        expect(search).toHaveValue(row.policyNumber);
        expect(group()).toBeEnabled();
      } finally {
        window.history.replaceState(null, '', original);
      }
    });

    it('ignores a late batch verdict after replacement of its signed selection', async () => {
      let resolve!: (value: VerificationResults) => void;
      batch.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const { rerender } = render(<AssetRecords {...props} policies={ok([row, second])} />);
      fireEvent.click(group()!);
      const replacement = { ...row, verificationRefresh: { ...refresh, token: 'replacement' } };
      rerender(<AssetRecords {...props} policies={ok([replacement, second])} />);
      await act(async () =>
        resolve({
          kind: 'RESULTS',
          checks: [
            { policyId: row.id, state: { kind: 'CHECKED', result: 'MATCH', message: 'stale' } },
          ],
        }),
      );
      expect(screen.queryByText('stale')).toBeNull();
      expect(group()).toBeEnabled();
      expect(screen.getAllByRole('button', { name: 'بررسی دوبارهٔ نمونه' })).toHaveLength(2);
    });

    it.each([
      ['MATCH', 'با نمونه مطابقت دارند', '۰'],
      ['MISMATCH', 'مغایرت با نمونه در نوع پوشش', '۱'],
    ] as const)(
      'updates filters and card for %s without changing recorded or live status',
      async (result, message, count) => {
        action.mockResolvedValueOnce({ kind: 'CHECKED', result, message });
        render(<AssetRecords {...props} />);
        expect(button()).toHaveAttribute('type', 'button');
        fireEvent.click(button()!);
        const list = within(screen.getByTestId('policy-list'));
        expect(await list.findByText(message)).toBeInTheDocument();
        expect(action).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledWith(
          refresh.assetId,
          row.id,
          refresh.token,
          expect.any(FormData),
        );
        expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
          [CSRF_FIELD, refresh.csrfToken],
        ]);
        expect(list.getByText('معتبر')).toBeInTheDocument();
        expect(list.getByText('تأیید نشده است')).toBeInTheDocument();
        expect(list.getByRole('listitem')).toHaveAttribute('data-unavailable', 'false');
        expect(
          screen.getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۰)' }),
        ).toBeInTheDocument();
        expect(
          screen.getByRole('radio', { name: 'مغایرت با نمونه (' + count + ')' }),
        ).toBeInTheDocument();
        expect(button()).toBeNull();
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      },
    );

    it('drops a late reply on asset change and hides stale or forbidden controls', async () => {
      let resolve!: (value: VerificationState) => void;
      action.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const { rerender } = render(<AssetRecords {...props} />);
      fireEvent.click(button()!);
      expect(button()).toBeDisabled();
      const quoteLinks = { ...props.quoteLinks, assetId: 'AST-B' };
      rerender(<AssetRecords {...props} quoteLinks={quoteLinks} />);
      expect(button()).toBeNull();
      const other = {
        ...row,
        verificationRefresh: { ...refresh, assetId: quoteLinks.assetId, token: 'second' },
      };
      rerender(<AssetRecords {...props} quoteLinks={quoteLinks} policies={ok([other])} />);
      await act(async () => resolve({ kind: 'CHECKED', result: 'MATCH', message: 'stale' }));
      expect(screen.queryByText('stale')).toBeNull();
      expect(button()).toBeEnabled();
      rerender(<AssetRecords {...props} quotes={{ kind: 'FORBIDDEN' }} />);
      expect(button()).toBeNull();
    });

    it('keeps failure retryable without implying successful verification', async () => {
      action
        .mockRejectedValueOnce(new Error('private'))
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      render(<AssetRecords {...props} />);
      for (const attempt of [1, 2]) {
        fireEvent.click(button()!);
        expect(await screen.findByText(/بررسی دوبارهٔ نمونه ممکن نشد/)).toBeInTheDocument();
        expect(button()).toBeEnabled();
        expect(action).toHaveBeenCalledTimes(attempt);
        expect(screen.getByText('تأیید نشده است')).toBeInTheDocument();
        expect(screen.queryByText('private')).toBeNull();
      }
    });
  });

  it('names only differing recorded fields and keeps foreign evidence out of the dossier', () => {
    const reference = { organizationId: 'ORG_B', policyNumber: 'private-test-number' };
    const comparison = {
      source: 'FIXTURE',
      result: 'MISMATCH',
      live: 'UNCONFIRMED',
      mismatchedFields: ['coverage', 'policyNumber'],
    } satisfies NonNullable<InsurancePolicySummary['verification']>;
    const unavailable = { ...comparison, result: 'UNAVAILABLE' as const, reference };
    const withExtraData = { ...comparison, reference: { insurerName: 'private-test-insurer' } };
    const rows = [
      policy({ verification: withExtraData }),
      policy({ id: 'INS_2', policyNumber: 'POL-2', verification: unavailable }),
    ];
    render(<AssetRecords policies={ok(rows)} inspections={ok([])} now={NOW} />);
    const list = screen.getByTestId('policy-list');
    const [first, second] = within(list).getAllByRole('listitem');
    expect(first).toHaveTextContent('POL-1405-77');
    expect(first).toContainElement(
      within(list).getByText('مغایرت با نمونه در شمارهٔ بیمه‌نامه و نوع پوشش'),
    );
    expect(second).toHaveTextContent('اطلاعات نمونه در دسترس نیست.');
    expect(second).not.toHaveTextContent('مغایرت');
    expect(within(list).getAllByText('تأیید نشده است')).toHaveLength(2);
    expect(list.innerHTML).not.toMatch(/ORG_B|private-test|policyNumber|insurerName|coverage/);
  });

  it.each([
    ['current', '2027-01-10T08:00:00.000Z', 'CURRENT', 'معتبر'],
    ['at start', policy().validFrom, 'CURRENT', 'معتبر'],
    ['at end', policy().validTo, 'EXPIRED', 'منقضی'],
    ['expired', '2028-01-10T08:00:00.000Z', 'EXPIRED', 'منقضی'],
    ['future', '2026-06-01T08:00:00.000Z', 'FUTURE', 'هنوز آغاز نشده'],
  ])('judges an ACTIVE policy (%s) against the supplied clock', (_name, now, window, label) => {
    render(<AssetRecords policies={ok([policy()])} inspections={ok([])} now={new Date(now)} />);
    const item = screen.getByTestId('policy-list').querySelector('li')!;
    expect(item).toHaveAttribute('data-window', window);
    expect(within(item).getByText(label)).toBeInTheDocument();
    expect(/روز مانده/.test(item.textContent ?? '')).toBe(window === 'CURRENT');
  });

  it('does not use the machine’s clock: a clock far in the future changes nothing', () => {
    jest.useFakeTimers({ now: new Date('2090-01-01T00:00:00Z') });
    try {
      render(<AssetRecords policies={ok([policy()])} inspections={ok([])} now={NOW} />);
      expect(screen.getByTestId('policy-list').querySelector('li')).toHaveAttribute(
        'data-window',
        'CURRENT',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['CANCELLED', 'لغوشده'],
    ['EXPIRED', 'منقضی'],
  ] as const)('honours %s even when the policy dates are current', (status, label) => {
    render(<AssetRecords policies={ok([policy({ status })])} inspections={ok([])} now={NOW} />);
    const item = within(screen.getByTestId('policy-list')).getByRole('listitem');
    expect(item).toHaveAttribute('data-window', status);
    expect(within(item).getByText(label)).toBeInTheDocument();
    expect(item).not.toHaveTextContent(/معتبر|روز مانده|امروز منقضی می‌شود|روز از انقضا گذشته/);
  });

  it('renders both rial amounts exactly beyond the safe integer range', () => {
    const large = policy({
      premiumMinor: '9007199254740993',
      insuredValueMinor: '9223372036854775807',
    });
    render(<AssetRecords policies={ok([large])} inspections={ok([])} now={NOW} />);
    const list = screen.getByTestId('policy-list');
    expect(list).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
    expect(list).toHaveTextContent('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال');
  });

  it('leaves out an amount the policy does not have', () => {
    render(
      <AssetRecords
        policies={ok([policy({ premiumMinor: null, insuredValueMinor: null })])}
        inspections={ok([])}
        now={NOW}
      />,
    );
    const text = screen.getByTestId('policy-list').textContent;
    expect(text).not.toMatch(/حق بیمه/);
    expect(text).not.toMatch(/سرمایهٔ بیمه/);
  });

  it('lists more than one, in the order it was given', () => {
    render(
      <AssetRecords
        policies={ok([
          policy({ id: 'INS_2', policyNumber: 'NEW-2' }),
          policy({ id: 'INS_1', policyNumber: 'OLD-1' }),
        ])}
        inspections={ok([])}
        now={NOW}
      />,
    );
    const numbers = [...screen.getByTestId('policy-list').querySelectorAll('li')].map((li) =>
      li.getAttribute('data-policy-number'),
    );
    expect(numbers).toEqual(['NEW-2', 'OLD-1']);
  });

  it('renders text with markup as text, never as markup', () => {
    render(
      <AssetRecords
        policies={ok([policy({ insurerName: '<img src=x onerror=alert(1)>' })])}
        inspections={ok([])}
        now={NOW}
      />,
    );
    expect(screen.getByTestId('policy-list').querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });

  it('says there are none, and that activation needs one', () => {
    render(<AssetRecords policies={ok([])} inspections={ok([])} now={NOW} />);
    expect(screen.getByText('بیمه‌نامه‌ای ثبت نشده')).toBeInTheDocument();
  });
});

describe('comparing two records in the authorized insurance history', () => {
  const first = policy({
    historyAnchor: 'a-first',
    premiumMinor: '9007199254740992',
    insuredValueMinor: '9223372036854775807',
    verification: { source: 'FIXTURE', result: 'MATCH', live: 'UNCONFIRMED' },
  });
  const second = policy({
    id: 'INS_2',
    historyAnchor: 'a-second',
    insurerName: 'بیمهٔ نمونه',
    validFrom: '2025-09-30T20:30:00.000Z',
    validTo: '2026-09-30T20:30:00.000Z',
    premiumMinor: '9007199254740993',
    insuredValueMinor: '0',
    verification: {
      source: 'FIXTURE',
      result: 'MISMATCH',
      live: 'UNCONFIRMED',
      mismatchedFields: ['coverage'],
    },
  });
  const props = { policies: ok([first, second]), inspections: ok([]), now: NOW };
  const firstInput = (): HTMLElement => screen.getByRole('combobox', { name: 'بیمه‌نامهٔ اول' });
  const secondInput = (): HTMLElement => screen.getByRole('combobox', { name: 'بیمه‌نامهٔ دوم' });
  const choose = (a = first, b = second): void => {
    fireEvent.change(firstInput(), { target: { value: a.historyAnchor } });
    fireEvent.change(secondInput(), { target: { value: b.historyAnchor } });
  };
  const periodRow = (): HTMLElement => screen.getByRole('row', { name: /مقایسهٔ دوره‌ها/ });

  it('distinguishes repeated numbers, separates verification and shows exact signed rial changes', async () => {
    const url = window.location.href;
    const { container } = render(<AssetRecords {...props} />);
    expect(secondInput()).toBeDisabled();
    choose();
    const table = screen.getByRole('table', { name: /جامع \(بدنه\)/ });
    expect(within(table).getAllByText(first.policyNumber)).toHaveLength(2);
    expect([...table.querySelectorAll('time')].map((time) => time.dateTime)).toEqual([
      first.validFrom,
      second.validFrom,
      first.validTo,
      second.validTo,
      first.validFrom,
    ]);
    expect(periodRow()).toHaveTextContent(
      `پایان یک دوره و آغاز دورهٔ دیگر در ${formatJalaliDateTime(first.validFrom)} به وقت تهران هم‌زمان‌اند.`,
    );
    expect(table).toHaveTextContent(formatJalaliDateTime(second.validFrom));
    expect(table).toHaveTextContent(/با نمونه مطابقت دارند/);
    expect(table).toHaveTextContent('مغایرت با نمونه در نوع پوشش');
    expect(screen.getByText(/برای هیچ‌یک تأیید نشده/)).toBeInTheDocument();
    expect(table).toHaveTextContent('نسبت به بیمه‌نامهٔ اول ۱ ریال بیشتر');
    expect(table).toHaveTextContent('نسبت به بیمه‌نامهٔ اول ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال کمتر');
    expect(window.location.href).toBe(url);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows the same one-millisecond intersection across Tehran midnight in either order', () => {
    const later = { ...first, validFrom: '2027-01-10T20:29:59.999Z' };
    const earlier = { ...second, validTo: '2027-01-10T20:30:00.000Z' };
    render(<AssetRecords {...props} policies={ok([earlier, later])} />);
    for (const [a, b] of [
      [later, earlier],
      [earlier, later],
    ]) {
      choose(a, b);
      expect(periodRow()).toHaveTextContent(
        'بازهٔ مشترک از ۱۴۰۵/۱۰/۲۰ ۲۳:۵۹:۵۹٫۹۹۹ تا پیش از ۱۴۰۵/۱۰/۲۱ ۰۰:۰۰ به وقت تهران',
      );
      expect(Array.from(periodRow().querySelectorAll('time'), (t) => t.dateTime)).toEqual([
        later.validFrom,
        earlier.validTo,
      ]);
    }
  });

  it('uses the entire contained period and drops the result for an invalid refreshed period', () => {
    const inner = {
      ...second,
      validFrom: '2027-01-10T20:30:00.001Z',
      validTo: '2027-01-10T20:30:05.000Z',
      status: 'CANCELLED' as const,
    };
    const { rerender } = render(<AssetRecords {...props} policies={ok([first, inner])} />);
    choose();
    expect(periodRow()).toHaveTextContent(
      'بازهٔ مشترک از ۱۴۰۵/۱۰/۲۱ ۰۰:۰۰:۰۰٫۰۰۱ تا پیش از ۱۴۰۵/۱۰/۲۱ ۰۰:۰۰:۰۵ به وقت تهران',
    );
    expect(periodRow()).toHaveTextContent('این مقایسه پوشش بیمه را تأیید نمی‌کند.');
    rerender(
      <AssetRecords {...props} policies={ok([first, { ...inner, validTo: inner.validFrom }])} />,
    );
    expect(periodRow()).toHaveTextContent('نامشخص');
    expect(periodRow().querySelector('time')).toBeNull();
  });

  it('limits a gap to the selected pair even when a third policy bridges it', () => {
    const earlier = { ...second, validTo: '2027-01-10T20:29:59.999Z' };
    const later = { ...first, validFrom: '2027-01-10T20:30:00.000Z' };
    const bridge = policy({ id: 'INS_3', historyAnchor: 'a-bridge' });
    render(<AssetRecords {...props} policies={ok([earlier, bridge, later])} />);
    choose(later, earlier);
    expect(periodRow()).toHaveTextContent(
      'فاصلهٔ بین دو دوره از ۱۴۰۵/۱۰/۲۰ ۲۳:۵۹:۵۹٫۹۹۹ تا پیش از ۱۴۰۵/۱۰/۲۱ ۰۰:۰۰ به وقت تهران',
    );
    expect(periodRow()).toHaveTextContent('فقط تاریخ‌های دو بیمه‌نامهٔ انتخابی مقایسه شده‌اند.');
    expect(periodRow()).toHaveTextContent('این مقایسه پوشش بیمه را تأیید نمی‌کند.');
    choose(earlier, bridge);
    expect(periodRow()).toHaveTextContent('بازهٔ مشترک');
    expect(periodRow()).not.toHaveTextContent('فاصلهٔ بین دو دوره');
  });

  it('keeps undisclosed amounts and their differences unknown, even against zero', () => {
    const { rerender } = render(<AssetRecords {...props} />);
    choose();
    const partial = [
      { ...first, premiumMinor: null, insuredValueMinor: '0' },
      { ...second, premiumMinor: '0', insuredValueMinor: null },
    ];
    rerender(<AssetRecords {...props} policies={ok(partial)} />);
    const table = within(screen.getByRole('table'));
    expect(table.getAllByText('نامشخص')).toHaveLength(2);
    expect(table.getAllByText('۰ ریال')).toHaveLength(2);
    expect(table.getAllByText('نسبت به بیمه‌نامهٔ اول نامشخص')).toHaveLength(2);
    rerender(
      <AssetRecords
        {...props}
        policies={ok([first, { ...second, premiumMinor: first.premiumMinor }])}
      />,
    );
    expect(screen.getByRole('table')).toHaveTextContent('نسبت به بیمه‌نامهٔ اول برابر است');
  });

  it('rejects a repeated record, another coverage and an unknown record even with injected options', () => {
    const other = policy({ id: 'INS_3', coverage: 'THIRD_PARTY' });
    const { rerender } = render(<AssetRecords {...props} policies={ok([first, other])} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    rerender(
      <AssetRecords {...props} policies={ok([first, second, other, { ...other, id: 'INS_4' }])} />,
    );
    choose();
    expect(screen.getByRole('table')).toBeInTheDocument();
    const input = secondInput();
    expect(within(input).getAllByRole('option')).toHaveLength(2);
    for (const value of ['a-first', other.id, 'outside-history']) {
      input.append(new Option('injected', value));
      fireEvent.change(input, { target: { value } });
      expect(screen.queryByRole('table')).toBeNull();
      expect(input).toHaveValue('');
    }
    choose();
    fireEvent.change(firstInput(), { target: { value: other.id } });
    expect(secondInput()).toHaveValue('');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it.each([
    { assetId: 'AST-B', context: 'pinned' },
    { assetId: 'AST-A', context: 'other-org' },
  ])('clears both choices on scope change to %o even with reused IDs', (target) => {
    const { rerender } = render(
      <AssetRecords {...props} quoteLinks={{ assetId: 'AST-A', context: 'pinned' }} />,
    );
    choose();
    expect(screen.getByRole('table')).toBeInTheDocument();
    rerender(<AssetRecords {...props} quoteLinks={target} />);
    expect(firstInput()).toHaveValue('');
    expect(secondInput()).toHaveValue('');
    expect(secondInput()).toBeDisabled();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('resets read-only history when scoped anchors change or access is revoked', () => {
    const { rerender } = render(<AssetRecords {...props} />);
    choose();
    const next = [
      { ...first, historyAnchor: 'b-first' },
      { ...second, historyAnchor: 'b-second' },
    ];
    rerender(<AssetRecords {...props} policies={ok(next)} />);
    expect(firstInput()).toHaveValue('');
    expect(secondInput()).toBeDisabled();
    expect(screen.queryByRole('table')).toBeNull();
    rerender(<AssetRecords {...props} policies={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText(first.policyNumber)).toBeNull();
  });
});

describe('the inspections', () => {
  it('shows result, date, certificate, centre and the next due date', () => {
    render(<AssetRecords policies={ok([])} inspections={ok([inspection()])} now={NOW} />);
    const list = screen.getByTestId('inspection-list');
    expect(within(list).getByText('قبول')).toBeInTheDocument();
    expect(within(list).getByText('INSP-4471')).toBeInTheDocument();
    expect(within(list).getByText('مرکز معاینه فنی شمال')).toBeInTheDocument();
    expect(within(list).getByText('معاینهٔ بعدی تا')).toBeInTheDocument();
    expect(within(list).getByText('تاریخ معاینه')).toBeInTheDocument();
    expect(list.textContent).toMatch(/۱۴۰۶/);
    expect(list.textContent).toMatch(/۲۵۲ روز مانده/);
    expect(within(list).getByText('بدون ایراد')).toBeInTheDocument();
  });

  it.each([
    ['PASSED', 'قبول', 'success'],
    ['CONDITIONAL', 'مشروط', 'warning'],
    ['FAILED', 'مردود', 'danger'],
  ])('shows %s as %s, in the tone the status table gives it', (result, label, tone) => {
    render(<AssetRecords policies={ok([])} inspections={ok([inspection({ result })])} now={NOW} />);
    const badge = within(screen.getByTestId('inspection-list')).getByText(label).closest('span');
    expect(badge).toHaveAttribute('data-tone', tone);
  });

  it('judges an expired certificate against the clock it was handed', () => {
    render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([inspection()])}
        now={new Date('2028-06-01T00:00:00Z')}
      />,
    );
    expect(screen.getByTestId('inspection-list').querySelector('li')).toHaveAttribute(
      'data-window',
      'EXPIRED',
    );
    expect(within(screen.getByTestId('inspection-list')).getByText('منقضی')).toBeInTheDocument();
  });

  it('leaves out a centre and notes that were not given', () => {
    render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([inspection({ centerName: null, notes: null })])}
        now={NOW}
      />,
    );
    const text = screen.getByTestId('inspection-list').textContent;
    expect(text).not.toMatch(/مرکز معاینه/);
    expect(text).not.toMatch(/یادداشت/);
  });

  it('says there are none', () => {
    render(<AssetRecords policies={ok([])} inspections={ok([])} now={NOW} />);
    expect(screen.getByText('معاینهٔ فنی‌ای ثبت نشده')).toBeInTheDocument();
  });
});

describe('when a read does not come back', () => {
  it.each([
    [{ kind: 'FORBIDDEN' } as const, /اجازهٔ دیدن/],
    [{ kind: 'NOT_FOUND' } as const, /این دارایی پیدا نشد/],
    [{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-503' } as const, /corr-503/],
    [{ kind: 'MALFORMED', correlationId: 'corr-bad' } as const, /corr-bad/],
  ])('says so for %j, in the section it concerns, and keeps the other', (failure, expected) => {
    render(<AssetRecords policies={failure} inspections={ok([inspection()])} now={NOW} />);
    const policies = screen.getByRole('region', { name: 'بیمه‌نامه‌ها' });
    expect(policies).toHaveTextContent(expected);
    expect(screen.getByTestId('inspection-list')).toBeInTheDocument();
  });
});

describe('the forms', () => {
  it('keeps inspections available without rendering disabled insurance or stale forms', () => {
    render(
      <AssetRecords
        policies={undefined}
        quotes={{ kind: 'MALFORMED', correlationId: 'stale' }}
        inspections={ok([inspection()])}
        now={NOW}
        policyForm={<p>policy-form-slot</p>}
        inspectionForm={<p>inspection-form-slot</p>}
      />,
    );
    expect(screen.queryByText('بیمه‌نامه‌ها')).not.toBeInTheDocument();
    expect(screen.queryByText('مقایسهٔ آزمایشی بیمه')).not.toBeInTheDocument();
    expect(screen.queryByText('policy-form-slot')).not.toBeInTheDocument();
    expect(screen.getByText('inspection-form-slot')).toBeInTheDocument();
    expect(screen.getByTestId('inspection-list')).toBeInTheDocument();
  });

  it('draws the forms it was handed, each in its own section', () => {
    render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([])}
        now={NOW}
        policyForm={<p>policy-form-slot</p>}
        inspectionForm={<p>inspection-form-slot</p>}
      />,
    );
    expect(
      within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' })).getByText('policy-form-slot'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'معاینهٔ فنی' })).getByText('inspection-form-slot'),
    ).toBeInTheDocument();
  });

  it('draws no form it was not handed — the roles that may not record see only the lists', () => {
    render(<AssetRecords policies={ok([policy()])} inspections={ok([inspection()])} now={NOW} />);
    expect(screen.queryByRole('form')).toBeNull();
  });
});

it('uses no physical-direction utility, and has no accessibility violations', async () => {
  const { container } = render(
    <AssetRecords
      policies={ok([policy(), policy({ id: 'INS_2', status: 'CANCELLED' })])}
      inspections={ok([inspection(), inspection({ id: 'INSP_2', result: 'FAILED' })])}
      now={NOW}
    />,
  );
  expect(container.innerHTML).not.toMatch(PHYSICAL_DIRECTION);
  expect(await axe(container)).toHaveNoViolations();
});

// Its own test, so each axe run gets the whole default timeout to itself.
it('has no accessibility violations when neither list could be read', async () => {
  const { container } = render(
    <AssetRecords
      policies={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'c' }}
      inspections={{ kind: 'FORBIDDEN' }}
      now={NOW}
    />,
  );
  expect(await axe(container)).toHaveNoViolations();
});

describe('stored inspection text with a bidi override (#220)', () => {
  it('shows the certificate number and the notes isolated, and without the override', () => {
    const RLO = String.fromCodePoint(0x202e);
    const { container } = render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([
          inspection({ certificateNo: `INSP-${RLO}4471`, notes: `لاستیک${RLO}ها فرسوده‌اند` }),
        ])}
        now={NOW}
      />,
    );
    expect(container.textContent).not.toContain(RLO);
    const isolated = [...container.querySelectorAll('bdi')].map((bdi) => bdi.textContent);
    expect(isolated).toEqual(expect.arrayContaining(['INSP-4471', 'لاستیکها فرسوده‌اند']));
  });
});

describe('fixture comparison', () => {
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
        premiumMinor: '9223372036854775807',
        deductibleMinor: '0',
      },
      sampleB: { status: 'UNAVAILABLE' },
    },
  } as const;
  const title = 'مقایسهٔ آزمایشی بیمه';
  const retryComparison = { name: 'تلاش دوباره برای مقایسهٔ بیمه' };
  const retryProviders = { name: 'دریافت دوبارهٔ پیشنهادهای بیمه' };
  const outage = { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' } as const;
  const managerSession = (organizationId: string) => ({
    subject: 'USR_1',
    username: 'manager',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  });
  const premiumStatus = { name: 'تفاوت حق بیمهٔ تمدید' };
  const differences = 'تفاوت پیشنهادهای نمونه در همین دورهٔ پوشش';
  const bothAvailable = {
    ...comparison,
    offers: {
      ...comparison.offers,
      sampleB: {
        ...comparison.offers.sampleA,
        premiumMinor: '9223372036854775806',
        deductibleMinor: '9223372036854775807',
      },
    },
  };
  const renewal = policy({
    renewalEligible: true,
    id: 'INS_01J00000000000000000000000',
    coverage: 'THIRD_PARTY',
    validTo: '2027-01-10T20:30:00Z',
    daysUntilExpiry: 1,
  });
  const quoteLinks = { context: 'pinned', assetId: 'AST-TEST' };
  const renewalProps = {
    policies: ok([renewal]),
    inspections: ok([]),
    now: NOW,
    renewal,
    quoteLinks,
    quotes: ok(comparison),
  };

  // The server-rendered filter works without hydration. Exercise its actual CSS in jsdom.
  const styles = document.createElement('style');
  beforeAll(async () => {
    const result = await postcss([tailwind({ optimize: true })]).process(
      '@import "../../policy-filters.css"; @tailwind utilities source(none); @source "./AssetRecords.tsx"; @source "./AssetRecordsPolicyLookup.tsx";',
      { from: __filename },
    );
    // jsdom rejects Tailwind's @layer for custom properties. The utilities are top-level rules.
    styles.textContent = result.root.nodes.filter((node) => node.type === 'rule').join('\n');
    document.head.append(styles);
  });
  afterAll(() => styles.remove());

  describe('policy views', () => {
    const another = (
      index: number,
      overrides: Partial<InsurancePolicySummary>,
    ): InsurancePolicySummary => ({
      ...renewal,
      id: `INS_01J0000000000000000000000${index}`,
      policyNumber: `POL-TEST-${index}`,
      ...overrides,
    });
    const opened = another(1, { renewalOpensAt: NOW.toISOString() });
    const mixed = [
      another(2, { validFrom: '2027-01-10T08:00:00.001Z' }),
      opened,
      another(3, { validTo: NOW.toISOString() }),
      another(4, { coverage: 'COMPREHENSIVE' }),
      another(5, { renewalOpensAt: '2027-01-10T08:00:00.001Z' }),
      another(6, { renewalEligible: false }),
      renewal,
      another(7, { status: 'CANCELLED' }),
    ];

    const fixture = { source: 'FIXTURE', live: 'UNCONFIRMED' } as const;
    const matched = another(1, { verification: { ...fixture, result: 'MATCH' } });

    it('shows both incomplete policies in history and opens only the complete renewal', () => {
      const history = [
        another(1, { insurerName: ' ' }),
        another(2, { policyNumber: '\t', insurerName: 'بیمهٔ نمونهٔ دوم' }),
        renewal,
      ];
      render(
        <AssetRecords
          now={NOW}
          inspections={ok([])}
          policies={ok(history)}
          quoteLinks={quoteLinks}
          renewal={null}
        />,
      );
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      expect(section.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۳)' })).toBeChecked();
      expect(section.getByText('POL-TEST-1')).toBeVisible();
      expect(section.getByText('بیمهٔ نمونهٔ دوم')).toBeVisible();
      const href = `/assets/AST-TEST?renewalPolicyId=${renewal.id}&ctx=pinned#insurance-quotes`;
      expect(section.getByRole('link')).toHaveAttribute('href', href);
      fireEvent.click(section.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' }));
      expect(section.getAllByRole('listitem')).toHaveLength(1);
      expect(section.getByRole('link')).toHaveAttribute('href', href);
    });

    describe('recorded third-party coverage at expiry', () => {
      const label = 'پوشش شخص ثالث پس از انقضا در سوابق قابل مشاهده';
      const next = another(2, {
        validFrom: '2027-01-10T20:30:00.000Z',
        validTo: '2028-01-10T20:30:00Z',
        renewalEligible: false,
        premiumMinor: null,
        insuredValueMinor: null,
      });
      const current = {
        ...matched,
        renewalEligible: false,
        premiumMinor: null,
        insuredValueMinor: null,
      };
      const history = () => within(screen.getByTestId('policy-list'));

      it.each([
        [next.validFrom, 'از لحظهٔ انقضا'],
        ['2027-01-10T20:29:59.999Z', 'هم‌پوشانی دوره‌ها'],
      ])(
        'shows continuity for a period starting at %s without granting renewal',
        (validFrom, wording) => {
          render(
            <AssetRecords
              now={NOW}
              inspections={ok([])}
              quoteLinks={quoteLinks}
              renewal={null}
              policies={ok([current, { ...next, validFrom }])}
            />,
          );
          const detail = history().getByText(label).nextElementSibling!;
          expect(detail).toHaveTextContent(wording);
          expect(detail).toHaveTextContent('پوشش ثبت‌شده');
          expect(detail).toHaveTextContent('بدون وقفه');
          expect(detail.closest('li')).toHaveTextContent('تأیید نشده است');
          expect(history().queryByText(/ریال/)).toBeNull();
          expect(history().queryByRole('link')).toBeNull();
        },
      );

      it('uses the earliest later start in unsorted history and keeps the eligible link pinned', () => {
        const delayed = { ...next, validFrom: '2027-01-11T21:35:00Z' };
        const rows = [
          another(3, { validFrom: '2027-03-01T00:00:00Z', validTo: '2028-03-01T00:00:00Z' }),
          { ...next, id: 'INS-CANCELLED', status: 'CANCELLED' as const },
          { ...next, id: 'INS-EXPIRED', status: 'EXPIRED' as const },
          { ...next, id: 'INS-OTHER', coverage: 'COMPREHENSIVE' },
          { ...next, id: 'INS-EMPTY', validTo: next.validFrom },
          delayed,
          renewal,
        ];
        render(
          <AssetRecords
            now={NOW}
            inspections={ok([])}
            policies={ok(rows)}
            quoteLinks={quoteLinks}
            renewal={null}
          />,
        );
        const detail = history().getByText(label).nextElementSibling!;
        expect(detail).toHaveTextContent('فاصله تا شروع بیمه‌نامهٔ بعدی');
        expect(detail).toHaveTextContent('۱ روز و ۱ ساعت و ۵ دقیقه');
        expect(detail).toHaveTextContent(formatJalaliDateTime(delayed.validFrom));
        expect(Array.from(detail.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
          next.validFrom,
          new Date(delayed.validFrom).toISOString(),
        ]);
        fireEvent.click(screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' }));
        const ready = within(
          screen.getByRole('list', { name: 'تمدیدهای آزمایشی به ترتیب نزدیک‌ترین انقضا' }),
        );
        expect(ready.getByText(label).nextElementSibling).toHaveTextContent(detail.textContent!);
        expect(ready.getByRole('link')).toHaveAttribute(
          'href',
          `/assets/AST-TEST?renewalPolicyId=${renewal.id}&ctx=pinned#insurance-quotes`,
        );
      });

      it('keeps a sub-minute gap visible and drops it with the previous organization’s records', () => {
        const delayed = { ...next, validFrom: '2027-01-10T20:30:00.001Z' };
        const tied = another(3, { validTo: next.validFrom, renewalEligible: false });
        const props = { now: NOW, inspections: ok([]), quoteLinks, renewal: null };
        const { rerender } = render(
          <AssetRecords {...props} policies={ok([current, delayed, tied])} />,
        );
        for (const term of history().getAllByText(label)) {
          expect(term.nextElementSibling).toHaveTextContent('فاصله');
          expect(term.nextElementSibling).toHaveTextContent('٫۰۰۱');
        }
        rerender(
          <AssetRecords
            {...props}
            quoteLinks={{ ...quoteLinks, context: 'other-org' }}
            policies={ok([tied, current])}
          />,
        );
        expect(
          history().getAllByText(/در این سوابق دوره‌ای پس از انقضا دیده نمی‌شود/),
        ).toHaveLength(2);
        expect(screen.queryByText(/٫۰۰۱/)).toBeNull();
        expect(screen.queryByText(delayed.policyNumber)).toBeNull();
      });
    });

    const byDate = () =>
      within(screen.getByRole('group', { name: 'جست‌وجو در سوابق بیمه بر اساس تاریخ' }));
    const startInput = (): HTMLElement => byDate().getByRole('textbox', { name: /تاریخ آغاز/ });
    const endInput = (): HTMLElement => byDate().getByRole('textbox', { name: /تاریخ پایان/ });
    const enterEnd = (value: string): void => {
      fireEvent.change(endInput(), { target: { value } });
    };
    const enterDate = (value: string): void => {
      fireEvent.change(startInput(), { target: { value } });
    };

    describe('recorded periods by Tehran date range', () => {
      const start = '2027-01-10T20:30:00.000Z';
      const end = '2027-01-11T20:30:00.000Z';
      const day = '۱۴۰۵/۱۰/۲۱';
      const gapLabel = 'فاصله‌های زمانی در سوابق';
      const summary = (): HTMLElement => byDate().getByRole('region', { name: gapLabel });
      const selectCoverage = (value: string): void => {
        fireEvent.change(byDate().getByRole('combobox', { name: 'نوع پوشش در بازهٔ انتخابی' }), {
          target: { value },
        });
      };
      const gapTimes = (): string[] =>
        Array.from(summary().querySelectorAll('time'), (time) => time.dateTime);

      const activeRecord = another(1, {
        historyAnchor: 'policy-active',
        validTo: '2027-01-11T20:30:00.001Z',
        premiumMinor: null,
      });
      const cancelledRecord = another(2, {
        historyAnchor: 'policy-cancelled',
        policyNumber: activeRecord.policyNumber,
        validFrom: '2027-01-11T20:29:59.999Z',
        validTo: '2027-01-14T20:30:00.000Z',
        status: 'CANCELLED',
      });
      const pairProps = {
        now: NOW,
        inspections: ok([]),
        policies: ok([activeRecord, cancelledRecord]),
        quoteLinks,
      };
      const pick = (name: RegExp): HTMLElement => byDate().getByRole('checkbox', { name });
      const comparePicked = (): HTMLElement =>
        byDate().getByRole('button', { name: 'مقایسهٔ بیمه‌نامه‌های انتخاب‌شده' });
      const comparisonTable = { name: /مقایسهٔ سوابق بیمه/ };

      describe('overlapping recorded periods', () => {
        const region = { name: 'هم‌پوشانی‌های زمانی در سوابق' };
        const overlaps = (): HTMLElement => byDate().getByRole('region', region);

        it('clips both ends and splits nested records at each change of contributors', () => {
          const finish = '2027-01-12T20:30:00.000Z';
          const from = '2027-01-11T08:30:00.000Z';
          const until = '2027-01-11T08:30:00.001Z';
          const outer = { ...activeRecord, validTo: cancelledRecord.validTo };
          const left = another(3, { historyAnchor: 'left', validTo: end });
          const right = another(4, {
            historyAnchor: 'right',
            validFrom: end,
            validTo: outer.validTo,
          });
          const inner = another(5, { historyAnchor: 'inner', validFrom: from, validTo: until });
          const other = another(6, { coverage: 'COMPREHENSIVE', validTo: finish });
          const records = [right, inner, outer, left, other];
          render(<AssetRecords {...pairProps} policies={ok(records)} />);
          enterDate(day);
          enterEnd('۱۴۰۵/۱۰/۲۲');
          expect(byDate().queryByRole('region', region)).toBeNull();
          selectCoverage('THIRD_PARTY');
          expect(gapTimes()).toEqual([]);
          expect(overlaps()).toHaveTextContent('۱۲:۰۰ تا پیش از ۱۴۰۵/۱۰/۲۱ ۱۲:۰۰:۰۰٫۰۰۱');
          const spans = within(overlaps()).getAllByRole('listitem');
          expect(
            spans.map((span) => ({
              times: Array.from(span.querySelectorAll('time'), (time) => time.dateTime),
              links: within(span)
                .getAllByRole('link')
                .map((link) => link.getAttribute('href'))
                .sort(),
            })),
          ).toEqual([
            { times: [start, from], links: ['#left', '#policy-active'] },
            { times: [from, until], links: ['#inner', '#left', '#policy-active'] },
            { times: [until, end], links: ['#left', '#policy-active'] },
            { times: [end, finish], links: ['#policy-active', '#right'] },
          ]);
        });

        it('reveals each same-number record even when hidden, without submitting or exposing money', () => {
          const action = jest.mocked(submitInsuranceReview).mockClear();
          const url = window.location.href;
          render(<AssetRecords {...pairProps} />);
          enterDate(day);
          selectCoverage('THIRD_PARTY');
          expect(byDate().getByText(/استعلام زنده از بیمه‌گر را تأیید نمی‌کند/)).toBeVisible();
          expect(overlaps()).not.toHaveTextContent(formatMoney('120000000'));
          const links = within(overlaps()).getAllByRole('link', { name: /POL-TEST-1/ });
          expect(links).toHaveLength(2);
          expect(links[0]).toHaveAccessibleName(/سابقهٔ ۱/);
          expect(links[1]).toHaveAccessibleName(/سابقهٔ ۲/);
          for (const anchor of ['policy-active', 'policy-cancelled']) {
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'NO-MATCH' } });
            expect(document.getElementById(anchor)).toBeNull();
            fireEvent.click(links.find((link) => link.getAttribute('href') === `#${anchor}`)!);
            expect(document.getElementById(anchor)).toHaveFocus();
          }
          expect(window.location.href).toBe(url);
          expect(action).not.toHaveBeenCalled();
        });

        it('shows gaps alongside overlaps, excludes touching periods and drops revoked results', () => {
          const middle = '2027-01-11T08:30:00.000Z';
          const first = another(3, { validTo: middle });
          const second = another(4, { validFrom: middle, validTo: cancelledRecord.validFrom });
          const touching = [first, second];
          const { rerender } = render(
            <AssetRecords
              {...pairProps}
              policies={ok([...touching, another(5, { validTo: middle })])}
            />,
          );
          enterDate(day);
          selectCoverage('THIRD_PARTY');
          expect(gapTimes()).toEqual([second.validTo, end]);
          const links = within(overlaps()).getAllByRole('link');
          expect(links).toHaveLength(2);
          for (const link of links) {
            const target = document.getElementById(link.getAttribute('href')!.slice(1));
            expect(target).toHaveTextContent(within(link).getByText(/POL-TEST-/).textContent!);
          }
          selectCoverage('LIABILITY');
          expect(within(overlaps()).queryByRole('link')).toBeNull();
          selectCoverage('THIRD_PARTY');
          expect(within(overlaps()).getAllByRole('link')).toHaveLength(2);
          rerender(<AssetRecords {...pairProps} policies={ok(touching)} />);
          expect(overlaps()).toHaveTextContent('هم‌پوشانی پیدا نشد');
          expect(gapTimes()).toEqual([second.validTo, end]);
          rerender(<AssetRecords {...pairProps} policies={{ kind: 'FORBIDDEN' }} />);
          expect(screen.queryByRole('region', region)).toBeNull();
        });
      });

      it('opens the existing comparison in pick order with full periods for repeated numbers', () => {
        const action = jest.mocked(submitInsuranceReview).mockClear();
        const url = window.location.href;
        render(<AssetRecords {...pairProps} />);
        enterDate(day);
        fireEvent.click(pick(/۲۳:۵۹:۵۹٫۹۹۹.*لغوشده/));
        expect(comparePicked()).toBeDisabled();
        fireEvent.click(pick(/۰۰:۰۰:۰۰٫۰۰۱.*معتبر/));
        expect(comparePicked()).toBeEnabled();
        fireEvent.click(comparePicked());
        expect(
          screen.getByRole('group', { name: 'مقایسهٔ دو بیمه‌نامه با پوشش یکسان' }),
        ).toHaveFocus();
        const table = screen.getByRole('table', comparisonTable);
        expect(within(table).getAllByText(activeRecord.policyNumber)).toHaveLength(2);
        expect(Array.from(table.querySelectorAll('time'), (t) => t.dateTime)).toEqual([
          cancelledRecord.validFrom,
          activeRecord.validFrom,
          cancelledRecord.validTo,
          activeRecord.validTo,
          cancelledRecord.validFrom,
          activeRecord.validTo,
        ]);
        const status = within(table).getByRole('row', { name: /وضعیت بر اساس سوابق/ });
        expect(
          within(status)
            .getAllByRole('cell')
            .map((cell) => cell.textContent),
        ).toEqual(['لغوشده', 'معتبر']);
        expect(table).toHaveTextContent('نسبت به بیمه‌نامهٔ اول نامشخص');
        expect(byDate().getByRole('list')).not.toHaveTextContent(formatMoney('120000000'));
        expect(comparePicked()).toBeDisabled();
        expect(window.location.href).toBe(url);
        expect(action).not.toHaveBeenCalled();
      });

      it('limits picks to two visible records of one coverage and resets on range or filter edits', () => {
        const policies = ok([
          activeRecord,
          cancelledRecord,
          another(3, { validTo: end }),
          another(4, { coverage: 'COMPREHENSIVE', validTo: end }),
          another(5, { coverage: 'COMPREHENSIVE', validTo: end }),
          another(6, { coverage: 'LIABILITY', validTo: end }),
          another(7, { coverage: 'LIABILITY', validTo: start }),
        ]);
        render(<AssetRecords {...pairProps} policies={policies} />);
        enterDate(day);
        expect(byDate().getAllByRole('checkbox')).toHaveLength(5);
        expect(byDate().queryByRole('checkbox', { name: /POL-TEST-6/ })).toBeNull();
        fireEvent.click(pick(/لغوشده/));
        expect(pick(/POL-TEST-4/)).toBeDisabled();
        fireEvent.click(pick(/POL-TEST-3/));
        expect(pick(/POL-TEST-1.*معتبر/)).toBeDisabled();
        fireEvent.click(pick(/لغوشده/));
        expect(pick(/POL-TEST-3/)).toHaveAccessibleName(/بیمه‌نامهٔ اول/);
        expect(comparePicked()).toBeDisabled();
        enterEnd('۱۴۰۵/۱۰/۲۲');
        expect(pick(/POL-TEST-3/)).not.toBeChecked();
        fireEvent.click(pick(/POL-TEST-4/));
        selectCoverage('COMPREHENSIVE');
        expect(pick(/POL-TEST-4/)).not.toBeChecked();
        expect(byDate().getAllByRole('checkbox')).toHaveLength(2);
      });

      it.each([
        { ...quoteLinks, assetId: 'AST-OTHER' },
        { ...quoteLinks, context: 'other-org' },
      ])('drops both open and pending pairs when the asset or context changes to %j', (next) => {
        const { rerender } = render(<AssetRecords {...pairProps} />);
        enterDate(day);
        fireEvent.click(pick(/معتبر/));
        fireEvent.click(pick(/لغوشده/));
        fireEvent.click(comparePicked());
        fireEvent.click(pick(/لغوشده/));
        rerender(<AssetRecords {...pairProps} quoteLinks={next} />);
        expect(screen.queryByRole('table', comparisonTable)).toBeNull();
        enterDate(day);
        expect(pick(/لغوشده/)).not.toBeChecked();
        expect(comparePicked()).toBeDisabled();
      });

      it('invalidates pending picks on a changed history anchor or revoked policy access', () => {
        const { rerender } = render(<AssetRecords {...pairProps} />);
        enterDate(day);
        fireEvent.click(pick(/معتبر/));
        fireEvent.click(pick(/لغوشده/));
        const refreshed = ok([activeRecord, { ...cancelledRecord, historyAnchor: 'new-anchor' }]);
        rerender(<AssetRecords {...pairProps} policies={refreshed} />);
        expect(comparePicked()).toBeDisabled();
        expect(pick(/معتبر/)).not.toBeChecked();
        fireEvent.click(pick(/لغوشده/));
        rerender(<AssetRecords {...pairProps} policies={{ kind: 'FORBIDDEN' }} />);
        expect(screen.queryByRole('checkbox', { name: /لغوشده/ })).toBeNull();
        rerender(<AssetRecords {...pairProps} policies={refreshed} />);
        enterDate(day);
        expect(pick(/لغوشده/)).not.toBeChecked();
      });

      it('joins adjacent and overlapping periods across midnight only within one coverage', () => {
        const finish = '2027-01-13T20:30:00.000Z';
        const gapStart = '2027-01-12T20:30:00.000Z';
        const gapEnd = '2027-01-12T20:30:00.001Z';
        const before = another(1, { validTo: start });
        const first = another(2, { validTo: end });
        const adjacent = another(3, { validFrom: end, validTo: '2027-01-12T10:00:00Z' });
        const overlap = another(4, { validFrom: '2027-01-12T09:00:00Z', validTo: gapStart });
        const last = another(5, { validFrom: gapEnd, validTo: finish, historyAnchor: 'last-day' });
        const after = another(6, { validFrom: finish, validTo: '2027-01-14T20:30:00Z' });
        const other = another(7, { coverage: 'COMPREHENSIVE', validTo: finish });
        const records = [after, last, other, overlap, before, adjacent, first];
        render(<AssetRecords now={NOW} inspections={ok([])} policies={ok(records)} />);
        enterDate(day);
        enterEnd('۱۴۰۵/۱۰/۲۳');
        selectCoverage('THIRD_PARTY');
        expect(gapTimes()).toEqual([gapStart, gapEnd]);
        expect(byDate().getByText(/۴ دوره در سوابق قابل مشاهده/)).toBeVisible();
        for (const record of [before, after, other])
          expect(byDate().queryByText(record.policyNumber)).toBeNull();
        expect(byDate().getByText(/استعلام زنده از بیمه‌گر را تأیید نمی‌کند/)).toBeVisible();
        fireEvent.click(byDate().getByRole('button', { name: /نمایش در فهرست بیمه‌نامه‌ها/ }));
        expect(document.getElementById(last.historyAnchor!)).toHaveFocus();
        selectCoverage('COMPREHENSIVE');
        expect(summary()).toHaveTextContent('برای این بازه فاصله‌ای نیست');
        selectCoverage('LIABILITY');
        expect(gapTimes()).toEqual([start, finish]);
      });

      it('withdraws matches and gaps on reversed, incomplete or malformed ranges', () => {
        const record = another(1, { validFrom: start, validTo: end });
        render(<AssetRecords now={NOW} inspections={ok([])} policies={ok([record])} />);
        enterDate(day);
        selectCoverage('THIRD_PARTY');
        enterEnd(day);
        expect(gapTimes()).toEqual([]);
        enterEnd('۱۴۰۵/۱۰/۲۰');
        expect(byDate().getByRole('alert')).toHaveTextContent('پیش از تاریخ آغاز');
        expect(byDate().queryByRole('region')).toBeNull();
        expect(byDate().queryByRole('list')).toBeNull();
        enterEnd('۱۴۰۵/۱۳/۲۰');
        expect(endInput()).toHaveAttribute('aria-invalid', 'true');
        expect(byDate().queryByText(record.policyNumber)).toBeNull();
        enterEnd('');
        expect(byDate().getByText(record.policyNumber)).toBeVisible();
        enterEnd(day);
        enterDate('');
        expect(byDate().getByRole('alert')).toHaveTextContent('تاریخ آغاز را وارد کنید');
        expect(byDate().queryByRole('region')).toBeNull();
        expect(byDate().queryByRole('list')).toBeNull();
      });

      it('reports each Tehran day once to the current listener and detaches replaced calendars', async () => {
        const initial = jest.fn();
        const current = jest.fn();
        const field = (value: string | null, onDay: (date: string | null) => void, reset = 0) => (
          <HistoryDateField
            label="تاریخ آغاز شمسی به وقت تهران"
            day={value}
            error={undefined}
            reset={reset}
            focusOnReset
            onDay={onDay}
          />
        );
        const { container, rerender, unmount } = render(field('', initial));
        const hidden = (): HTMLInputElement =>
          container.querySelector<HTMLInputElement>('input[type="hidden"]')!;
        const original = hidden();
        const type = (value: string): void => {
          fireEvent.change(screen.getByRole('textbox'), { target: { value } });
        };
        const pick = async (value: string): Promise<void> => {
          fireEvent.click(screen.getByText('انتخاب از تقویم شمسی'));
          fireEvent.change(await screen.findByLabelText('روز'), { target: { value } });
          fireEvent.click(screen.getByRole('button', { name: 'اعمال تاریخ' }));
        };

        type(day);
        // The parent commits the typed date before the hidden input mutation is delivered.
        rerender(field('2027-01-11', current));
        await Promise.resolve();
        expect(initial.mock.calls).toEqual([['2027-01-11']]);
        expect(current).not.toHaveBeenCalled();
        await pick('20');
        expect(current.mock.calls).toEqual([['2027-01-10']]);
        rerender(field('2027-01-10', current));
        type('۱۴۰۵/۱۳/۲۰');
        rerender(field(null, current));
        type('');
        rerender(field('', current));
        type(day);
        rerender(field('2027-01-11', current));
        await Promise.resolve();
        expect(current.mock.calls).toEqual([['2027-01-10'], [null], [''], ['2027-01-11']]);

        rerender(field('', current, 1));
        const replacement = hidden();
        expect(replacement).not.toBe(original);
        expect(screen.getByRole('textbox')).toHaveFocus();
        expect(screen.getByRole('textbox')).toHaveValue('');
        original.value = '2027-01-12';
        await Promise.resolve();
        expect(current).toHaveBeenCalledTimes(4);
        type(day);
        rerender(field('2027-01-11', current, 1));
        await pick('22');
        expect(current).toHaveBeenLastCalledWith('2027-01-12');
        replacement.value = '2027-01-13';
        unmount();
        replacement.value = '2027-01-14';
        await Promise.resolve();
        expect(initial).toHaveBeenCalledTimes(1);
        expect(current).toHaveBeenCalledTimes(6);
      });

      it('uses the end picker across the Tehran offset change and resets both dates on asset switch', async () => {
        const props = { ...renewalProps, renewal: undefined };
        const { rerender } = render(<AssetRecords {...props} />);
        enterDate('۱۴۰۰/۰۱/۰۱');
        enterEnd('۱۴۰۰/۰۱/۰۱');
        selectCoverage('LIABILITY');
        fireEvent.click(byDate().getAllByText('انتخاب از تقویم شمسی')[1]!);
        fireEvent.change(await byDate().findByLabelText('روز'), { target: { value: '2' } });
        fireEvent.click(byDate().getByRole('button', { name: 'اعمال تاریخ' }));
        expect(await byDate().findByText(/۱۴۰۰\/۰۱\/۰۳ ۰۰:۰۰/)).toBeVisible();
        expect(gapTimes()).toEqual(['2021-03-20T20:30:00.000Z', '2021-03-22T19:30:00.000Z']);
        rerender(<AssetRecords {...props} quoteLinks={{ ...quoteLinks, assetId: 'AST-OTHER' }} />);
        expect(startInput()).toHaveValue('');
        expect(endInput()).toHaveValue('');
        expect(byDate().queryByRole('region')).toBeNull();
        enterDate(day);
        expect(byDate().getByRole('combobox')).toHaveValue('');
      });

      it('merges unordered, adjacent and nested records without bridging a midday gap across coverages', () => {
        const noon = '2027-01-11T08:30:00.000Z';
        const afternoon = '2027-01-11T09:30:00.000Z';
        const morning = another(1, { validTo: '2027-01-11T04:30:00Z' });
        const adjacent = another(2, { validFrom: morning.validTo, validTo: noon });
        const nested = another(3, {
          validFrom: '2027-01-11T05:30:00Z',
          validTo: '2027-01-11T06:30:00Z',
        });
        const late = another(4, { validFrom: afternoon, validTo: '2027-01-12T00:00:00Z' });
        const other = another(5, { coverage: 'COMPREHENSIVE', validFrom: start, validTo: end });
        const records = [late, nested, other, adjacent, morning];
        render(<AssetRecords now={NOW} inspections={ok([])} policies={ok(records)} />);
        enterDate(day);
        expect(byDate().queryByRole('region')).toBeNull();
        selectCoverage('THIRD_PARTY');
        expect(gapTimes()).toEqual([noon, afternoon]);
        expect(summary()).toHaveTextContent('بازه‌های بدون سابقهٔ شخص ثالث به وقت تهران');
        expect(summary()).toHaveTextContent('از ۱۴۰۵/۱۰/۲۱ ۱۲:۰۰ تا پیش از ۱۴۰۵/۱۰/۲۱ ۱۳:۰۰');
        expect(byDate().queryByText(other.policyNumber)).toBeNull();
        expect(byDate().getByText(/استعلام زنده از بیمه‌گر را تأیید نمی‌کند/)).toBeVisible();
        selectCoverage('COMPREHENSIVE');
        expect(summary()).toHaveTextContent('برای این روز فاصله‌ای نیست');
        expect(gapTimes()).toEqual([]);
        selectCoverage('');
        expect(byDate().queryByRole('region')).toBeNull();
        expect(byDate().getAllByRole('listitem')).toHaveLength(records.length);
      });

      it('keeps millisecond gaps at both midnights and recomputes from visible history only', () => {
        const from = '2027-01-10T20:30:00.001Z';
        const until = '2027-01-11T20:29:59.999Z';
        const before = another(1, { validTo: start });
        const after = another(2, { validFrom: end, validTo: '2027-01-12T20:30:00Z' });
        const inside = another(3, { validFrom: from, validTo: until, status: 'CANCELLED' });
        const props = { now: NOW, inspections: ok([]) };
        const { rerender } = render(
          <AssetRecords {...props} policies={ok([before, inside, after])} />,
        );
        enterDate(day);
        selectCoverage('THIRD_PARTY');
        expect(gapTimes()).toEqual([start, from, until, end]);
        expect(summary()).toHaveTextContent('لغوشده');
        expect(summary()).toHaveTextContent('۲۳:۵۹:۵۹٫۹۹۹ تا پیش از ۱۴۰۵/۱۰/۲۲ ۰۰:۰۰');
        rerender(<AssetRecords {...props} policies={ok([before, after])} />);
        expect(gapTimes()).toEqual([start, end]);
        expect(byDate().queryByText(inside.policyNumber)).toBeNull();
        rerender(<AssetRecords {...props} policies={{ kind: 'FORBIDDEN' }} />);
        expect(screen.queryByRole('region', { name: gapLabel })).toBeNull();
      });

      it('includes even a millisecond of overlap but excludes either touching endpoint', async () => {
        const brief = { ...matched, validTo: '2027-01-10T20:30:00.001Z' };
        const cancelled = another(2, { status: 'CANCELLED', validFrom: start, validTo: end });
        const next = another(3, { validFrom: end, validTo: '2027-01-12T20:30:00Z' });
        const expired = another(4, { validTo: start });
        const props = { ...renewalProps, renewal: undefined };
        const { rerender } = render(
          <AssetRecords {...props} policies={ok([expired, brief, cancelled, next])} />,
        );
        enterDate(day);
        const results = await byDate().findByRole('list');
        expect(within(results).getAllByRole('listitem')).toHaveLength(2);
        const first = within(results).getByText(brief.policyNumber).closest('li')!;
        expect(first).toHaveTextContent('با نمونه مطابقت دارند');
        expect(first).toHaveTextContent('٫۰۰۱');
        expect(Array.from(first.querySelectorAll('time'), (t) => t.dateTime)).toEqual([
          brief.validFrom,
          brief.validTo,
        ]);
        const second = within(results).getByText(cancelled.policyNumber).closest('li')!;
        expect(second).toHaveTextContent('لغوشده');
        expect(second).toHaveTextContent('نامشخص');
        expect(results).not.toHaveTextContent(formatMoney('120000000'));
        expect(within(results).queryByRole('link')).toBeNull();
        expect(byDate().getByText(/استعلام زنده از بیمه‌گر را تأیید نمی‌کند/)).toBeVisible();
        rerender(<AssetRecords {...props} policies={ok([expired])} />);
        expect(byDate().queryByRole('list')).toBeNull();
        expect(byDate().getByText(/دوره‌ای در سوابق قابل مشاهده پیدا نشد/)).toBeVisible();
      });

      it('ends a historical short day at the following Tehran midnight', () => {
        const midnight = '2021-03-22T19:30:00Z';
        const before = another(1, { validFrom: '2021-03-22T19:29:59Z', validTo: midnight });
        const after = another(2, { validFrom: midnight, validTo: '2021-03-22T20:30:00Z' });
        render(<AssetRecords now={NOW} inspections={ok([])} policies={ok([before, after])} />);
        enterDate('۱۴۰۰/۰۱/۰۲');
        expect(byDate().getByRole('listitem')).toHaveTextContent(before.policyNumber);
        selectCoverage('LIABILITY');
        expect(gapTimes()).toEqual(['2021-03-21T20:30:00.000Z', '2021-03-22T19:30:00.000Z']);
        enterDate('۱۴۰۰/۱۳/۰۲');
        expect(byDate().queryByRole('region')).toBeNull();
      });

      it('handles an empty day, picker selection, invalid input and manual clearing', async () => {
        render(<AssetRecords {...renewalProps} policies={ok([matched])} renewal={undefined} />);
        enterDate(day);
        expect(await byDate().findByText(/دوره‌ای در سوابق قابل مشاهده پیدا نشد/)).toBeVisible();
        fireEvent.click(byDate().getAllByText('انتخاب از تقویم شمسی')[0]!);
        fireEvent.change(await byDate().findByLabelText('روز'), { target: { value: '20' } });
        fireEvent.click(byDate().getByRole('button', { name: 'اعمال تاریخ' }));
        expect(await byDate().findByRole('list')).toHaveTextContent(matched.policyNumber);
        enterDate('۱۴۰۵/۱۳/۲۰');
        expect(await byDate().findByRole('alert')).toBeVisible();
        expect(byDate().queryByRole('list')).toBeNull();
        enterDate('');
        expect(await byDate().findByRole('textbox', { name: /تاریخ آغاز/ })).toHaveValue('');
        expect(byDate().queryByRole('alert')).toBeNull();
        expect(byDate().queryByText(/پیدا نشد/)).toBeNull();
      });
    });

    describe('exact policy number lookup', () => {
      const later = another(2, {
        policyNumber: 'POL-007',
        insurerName: 'بیمهٔ نمونه الف',
        validTo: '2027-01-11T08:00:00Z',
        verification: { ...fixture, result: 'MISMATCH', mismatchedFields: ['insurerName'] },
      });
      const sooner = another(3, {
        policyNumber: later.policyNumber,
        insurerName: 'بیمهٔ نمونه ب',
        verification: { ...fixture, result: 'UNAVAILABLE' },
      });
      const longer = another(4, {
        policyNumber: 'POL-0070',
        verification: later.verification,
      });
      const history = ok([later, longer, sooner]);
      const section = () => within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const input = (): HTMLElement =>
        section().getByRole('searchbox', { name: 'جست‌وجوی شمارهٔ کامل بیمه‌نامه' });
      const search = (value: string): void => {
        fireEvent.change(input(), { target: { value } });
      };

      const revealResult = (insurer: string): void => {
        const result = byDate().getByText(insurer).closest('li')!;
        fireEvent.click(
          within(result).getByRole('button', { name: /نمایش در فهرست بیمه‌نامه‌ها/ }),
        );
      };

      it('reveals the exact date result behind both filters and keeps renewal on its eligible card', () => {
        const url = window.location.href;
        const eligible = { ...sooner, historyAnchor: 'policy-sooner' };
        const blocked = { ...later, historyAnchor: 'policy-later', renewalEligible: false };
        const policies = ok([blocked, longer, eligible]);
        render(<AssetRecords {...renewalProps} renewal={undefined} policies={policies} />);
        fireEvent.click(section().getByRole('radio', { name: 'مغایرت با نمونه (۲)' }));
        search(longer.policyNumber);
        enterDate('۱۴۰۵/۱۰/۲۰');
        expect(document.getElementById(eligible.historyAnchor)).toBeNull();
        expect(byDate().getAllByText(later.policyNumber)).toHaveLength(2);
        expect(
          byDate().getAllByRole('button', { name: /نمایش در فهرست بیمه‌نامه‌ها/ }),
        ).toHaveLength(2);
        expect(
          within(byDate().getByText(longer.policyNumber).closest('li')!).queryByRole('button'),
        ).toBeNull();
        expect(byDate().queryByRole('link')).toBeNull();
        revealResult(eligible.insurerName);
        expect(input()).toHaveValue('');
        expect(section().getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۳)' })).toBeChecked();
        const card = document.getElementById(eligible.historyAnchor)!;
        expect(card).toBeVisible();
        expect(card).toHaveFocus();
        expect(within(card).getByRole('link')).toHaveAttribute(
          'href',
          `/assets/AST-TEST?renewalPolicyId=${eligible.id}&ctx=pinned#insurance-quotes`,
        );

        fireEvent.click(section().getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۲)' }));
        const other = document.getElementById(blocked.historyAnchor)!;
        expect(other).not.toBeVisible();
        revealResult(blocked.insurerName);
        expect(other).toBeVisible();
        expect(other).toHaveFocus();
        expect(within(other).queryByRole('link')).toBeNull();
        expect(window.location.href).toBe(url);
      });

      it('rebinds date results to refreshed history and resets them across tenants with reused IDs', () => {
        const original = { ...sooner, historyAnchor: 'policy-original' };
        const props = { ...renewalProps, renewal: undefined };
        const { rerender } = render(<AssetRecords {...props} policies={ok([original, later])} />);
        enterDate('۱۴۰۵/۱۰/۲۰');
        revealResult(original.insurerName);
        expect(document.getElementById(original.historyAnchor)).toHaveFocus();

        const fresh = { ...later, historyAnchor: 'policy-fresh', renewalEligible: false };
        rerender(<AssetRecords {...props} policies={ok([fresh])} />);
        expect(byDate().queryByText(original.insurerName)).toBeNull();
        expect(document.getElementById(original.historyAnchor)).toBeNull();
        revealResult(fresh.insurerName);
        const card = document.getElementById(fresh.historyAnchor)!;
        expect(card).toHaveFocus();
        expect(within(card).queryByRole('link')).toBeNull();

        const other = {
          ...fresh,
          historyAnchor: 'policy-other-tenant',
          insurerName: 'بیمهٔ نمونه ج',
        };
        rerender(
          <AssetRecords
            {...props}
            quoteLinks={{ ...quoteLinks, context: 'other' }}
            policies={ok([other])}
          />,
        );
        expect(startInput()).toHaveValue('');
        expect(byDate().queryByRole('list')).toBeNull();
        expect(card).not.toBeInTheDocument();
        expect(document.getElementById(other.historyAnchor)).not.toHaveFocus();
        enterDate('۱۴۰۵/۱۰/۲۰');
        revealResult(other.insurerName);
        expect(document.getElementById(other.historyAnchor)).toHaveFocus();
      });

      it('looks across duplicate numbers and clears only the date, preserving both list filters', async () => {
        const url = window.location.href;
        render(<AssetRecords {...renewalProps} policies={history} renewal={undefined} />);
        const mismatch = section().getByRole('radio', { name: 'مغایرت با نمونه (۲)' });
        fireEvent.click(mismatch);
        search(longer.policyNumber);
        enterDate('۱۴۰۵/۱۰/۲۰');
        const results = within(await byDate().findByRole('list'));
        expect(results.getAllByRole('listitem')).toHaveLength(3);
        expect(results.getAllByText(later.policyNumber)).toHaveLength(2);
        expect(results.getAllByText(/مغایرت با نمونه در بیمه‌گر/)).toHaveLength(2);
        expect(results.getByText(/اطلاعات نمونه در دسترس نیست/)).toBeVisible();
        fireEvent.click(byDate().getByRole('button', { name: 'پاک کردن تاریخ' }));
        expect(startInput()).toHaveFocus();
        expect(startInput()).toHaveValue('');
        expect(byDate().queryByRole('list')).toBeNull();
        expect(input()).toHaveValue(longer.policyNumber);
        expect(mismatch).toBeChecked();
        expect(section().getByRole('listitem')).toHaveTextContent(longer.policyNumber);
        expect(window.location.href).toBe(url);
      });

      it.each(['', '#policy-synthetic'])(
        'reveals the targeted history card and fixture result after a filtered view with fragment %j',
        async (hash) => {
          const props = { ...renewalProps, renewal: undefined };
          const { rerender } = render(<AssetRecords {...props} policies={history} />);
          enterDate('۱۴۰۵/۱۰/۲۰');
          expect(await byDate().findByRole('list')).toBeVisible();
          fireEvent.click(
            section().getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }),
          );
          search(longer.policyNumber);
          const url = window.location.href;
          const historyAnchor = 'policy-synthetic';
          try {
            window.history.replaceState(
              null,
              '',
              `?ctx=pinned&policyFocus=${historyAnchor}${hash}`,
            );
            const policies = ok([sooner, { ...later, historyAnchor }, longer]);
            rerender(<AssetRecords {...props} policies={policies} />);
            expect(input()).toHaveValue('');
            expect(section().getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۳)' })).toBeChecked();
            expect(document.querySelectorAll(`#${historyAnchor}`)).toHaveLength(1);
            const row = within(section().getByTestId('policy-list')).getAllByRole('listitem')[1]!;
            expect(row).toHaveAttribute('id', historyAnchor);
            expect(row).toHaveFocus();
            expect(within(row).getByText(later.insurerName)).toBeVisible();
            expect(within(row).getByText('مغایرت با نمونه در بیمه‌گر')).toBeVisible();
            expect(within(row).getByText('تأیید نشده است')).toBeVisible();
            expect(window.location.href).not.toContain(later.policyNumber);
            search(longer.policyNumber);
            expect(input()).toHaveValue(longer.policyNumber);
          } finally {
            window.history.replaceState(null, '', url);
          }
        },
      );

      it.each([
        'ctx=other&policyFocus=policy-other',
        'policyFocus=policy-other',
        'ctx=pinned&policyFocus=policy-other&policyFocus=policy-other',
        'ctx=pinned&ctx=other&policyFocus=policy-other',
        'ctx=pinned&ctx=pinned&policyFocus=policy-other',
        'ctx=pinned',
        'ctx=pinned&policyFocus=',
        'ctx=pinned&policyFocus=policy-missing',
      ])('preserves both filters and focus for an invalid receipt %s', (query) => {
        const props = { ...renewalProps, renewal: undefined };
        const { rerender } = render(<AssetRecords {...props} policies={history} />);
        fireEvent.click(section().getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }));
        search(sooner.policyNumber);
        input().focus();
        const url = window.location.href;
        try {
          window.history.replaceState(null, '', `?${query}`);
          const policies = ok([{ ...sooner, historyAnchor: 'policy-other' }, longer]);
          rerender(<AssetRecords {...props} policies={policies} />);
          expect(input()).toHaveValue(sooner.policyNumber);
          expect(input()).toHaveFocus();
          expect(
            section().getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }),
          ).toBeChecked();
          expect(section().getByRole('listitem')).toHaveAttribute('id', 'policy-other');
        } finally {
          window.history.replaceState(null, '', url);
        }
      });

      it('never substitutes a same-number policy or discloses a missing or forbidden destination', () => {
        const url = window.location.href;
        try {
          window.history.replaceState(
            null,
            '',
            '?ctx=pinned&policyFocus=policy-missing#policy-missing',
          );
          const props = { ...renewalProps, renewal: undefined };
          const policies = ok([{ ...sooner, historyAnchor: 'policy-other' }]);
          const { rerender } = render(<AssetRecords {...props} policies={policies} />);
          expect(section().getByRole('listitem')).not.toHaveFocus();
          expect(screen.queryByText(later.insurerName)).toBeNull();
          rerender(<AssetRecords {...props} policies={{ kind: 'FORBIDDEN' }} />);
          expect(screen.queryByText(later.policyNumber)).toBeNull();
          expect(screen.queryByText(/policy-missing/)).toBeNull();
          expect(document.getElementById('policy-other')).toBeNull();
        } finally {
          window.history.replaceState(null, '', url);
        }
      });

      it('keeps duplicate insurers distinct in history and in expiry order without submitting the number', () => {
        render(<AssetRecords {...renewalProps} policies={history} renewal={undefined} />);
        expect(input()).not.toHaveAttribute('name');
        expect(input().closest('form')).toBeNull();
        const url = window.location.href;
        search('  POL-۰۰۷ ');
        expect(
          section()
            .getAllByRole('listitem')
            .map((row) => row.textContent),
        ).toEqual([
          expect.stringContaining(later.insurerName),
          expect.stringContaining(sooner.insurerName),
        ]);
        fireEvent.click(section().getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۲)' }));
        search('POL-007');
        const cards = section().getAllByRole('listitem');
        expect(cards).toHaveLength(2);
        [sooner, later].forEach((item, index) => {
          const card = within(cards[index]!);
          expect(card.getByText(item.insurerName)).toBeVisible();
          expect(card.getByText('شخص ثالث')).toBeVisible();
          expect(card.getByText(formatJalaliDateTime(item.validTo))).toBeVisible();
          expect(card.getByRole('link')).toHaveAttribute(
            'href',
            `/assets/AST-TEST?renewalPolicyId=${item.id}&ctx=pinned#insurance-quotes`,
          );
        });
        expect(window.location.href).toBe(url);
      });

      it('keeps verification filters through absent matches and clearing', () => {
        render(<AssetRecords {...renewalProps} policies={history} renewal={undefined} />);
        const mismatch = section().getByRole('radio', { name: 'مغایرت با نمونه (۲)' });
        fireEvent.click(mismatch);
        for (const value of ['POL-00', 'pol-007', 'POL007', 'POL-7', 'missing']) {
          search(value);
          expect(section().getByRole('status')).toHaveTextContent(
            'بیمه‌نامه‌ای با این شماره پیدا نشد',
          );
          expect(section().queryByRole('listitem')).toBeNull();
          expect(section().queryByRole('link')).toBeNull();
        }
        search(later.policyNumber);
        expect(mismatch).toBeChecked();
        expect(mismatch).toHaveAccessibleName('مغایرت با نمونه (۱)');
        expect(section().getByRole('listitem')).toHaveTextContent(later.insurerName);
        fireEvent.click(section().getByRole('button', { name: 'پاک کردن جست‌وجو' }));
        expect(input()).toHaveValue('');
        expect(input()).toHaveFocus();
        expect(mismatch).toBeChecked();
        expect(section().getAllByRole('listitem')).toHaveLength(2);
        fireEvent.click(section().getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }));
        search(sooner.policyNumber);
        expect(section().getByRole('listitem')).toHaveTextContent(sooner.insurerName);
      });

      it('resets the query when the asset or pinned context changes', () => {
        const props = { ...renewalProps, policies: history, renewal: undefined };
        const { rerender } = render(<AssetRecords {...props} />);
        for (const links of [
          { ...quoteLinks, assetId: 'AST-OTHER' },
          { assetId: 'AST-OTHER', context: 'other' },
        ]) {
          search(longer.policyNumber);
          rerender(<AssetRecords {...props} quoteLinks={links} />);
          expect(input()).toHaveValue('');
          expect(section().getAllByRole('listitem')).toHaveLength(3);
        }
      });

      it('resets read-only histories without exposing actions or withheld amounts', () => {
        const props = { inspections: ok([]), now: NOW };
        const hiddenAmounts = { premiumMinor: null, insuredValueMinor: null };
        const { rerender } = render(
          <AssetRecords {...props} policies={ok([renewal, another(5, hiddenAmounts)])} />,
        );
        search('POL-TEST-5');
        expect(section().getByRole('listitem')).toHaveAttribute('data-policy-number', 'POL-TEST-5');
        expect(section().queryByRole('link')).toBeNull();
        expect(section().queryByText('حق بیمه')).toBeNull();
        expect(section().queryByText('سرمایهٔ بیمه')).toBeNull();
        rerender(<AssetRecords {...props} policies={ok([another(6, {})])} />);
        expect(input()).toHaveValue('');
        expect(section().getByRole('listitem')).toHaveAttribute('data-policy-number', 'POL-TEST-6');
      });
    });

    it('separates fixture issues while preserving explanations, history and renewal eligibility', () => {
      const mismatch = another(2, {
        verification: {
          ...fixture,
          result: 'MISMATCH',
          mismatchedFields: ['insurerName', 'coverage'],
        },
      });
      const unavailable = another(3, {
        renewalEligible: false,
        verification: { ...fixture, result: 'UNAVAILABLE' },
      });
      const olderMismatch = another(4, {
        renewalEligible: false,
        verification: { ...fixture, result: 'MISMATCH' },
      });
      const history = [matched, mismatch, unavailable, renewal, olderMismatch];
      render(<AssetRecords {...renewalProps} policies={ok(history)} />);
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const all = section.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۵)' });
      const ready = section.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۳)' });
      const visibleNumbers = (): (string | null)[] =>
        section.getAllByRole('listitem').map((row) => row.getAttribute('data-policy-number'));
      const originalNumbers = history.map(({ policyNumber }) => policyNumber);
      expect(all).toBeChecked();
      expect(visibleNumbers()).toEqual(originalNumbers);

      fireEvent.click(section.getByRole('radio', { name: 'مغایرت با نمونه (۲)' }));
      expect(visibleNumbers()).toEqual([mismatch.policyNumber, olderMismatch.policyNumber]);
      expect(
        within(section.getByRole('list')).getByText('مغایرت با نمونه در بیمه‌گر و نوع پوشش'),
      ).toBeVisible();
      expect(section.getByText('اطلاعات ثبت‌شده با نمونه مغایرت دارد.')).toBeVisible();
      expect(section.getByRole('link')).toHaveAttribute(
        'href',
        `/assets/AST-TEST?renewalPolicyId=${mismatch.id}&ctx=pinned#insurance-quotes`,
      );
      for (const row of section.getAllByRole('listitem')) {
        expect(within(row).getByText('استعلام زنده از بیمه‌گر')).toBeVisible();
        expect(within(row).getByText('تأیید نشده است')).toBeVisible();
      }

      fireEvent.click(section.getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }));
      expect(visibleNumbers()).toEqual([unavailable.policyNumber]);
      const row = within(section.getByRole('listitem'));
      expect(row.getByText('اطلاعات نمونه در دسترس نیست.')).toBeVisible();
      expect(row.getByText('تأیید نشده است')).toBeVisible();
      expect(section.queryByRole('link')).toBeNull();

      fireEvent.click(ready);
      expect(visibleNumbers()).toEqual([
        renewal.policyNumber,
        matched.policyNumber,
        mismatch.policyNumber,
      ]);
      fireEvent.click(all);
      expect(visibleNumbers()).toEqual(originalNumbers);
      expect(section.getAllByRole('link')).toHaveLength(3);
    });

    it('explains each empty fixture view without exposing renewal controls to a reader', () => {
      render(<AssetRecords policies={ok([matched])} inspections={ok([])} now={NOW} />);
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const all = section.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۱)' });
      const noMismatch = section.getByText('مغایرتی با نمونه گزارش نشده است');
      const noUnavailable = section.getByText('موردی از نبود اطلاعات نمونه گزارش نشده است');
      expect(section.getAllByRole('radio')).toHaveLength(3);
      expect(section.queryByRole('link')).toBeNull();
      expect(section.getByRole('listitem')).not.toHaveAttribute('data-renewal-ready');
      expect(noMismatch).not.toBeVisible();
      expect(noUnavailable).not.toBeVisible();

      fireEvent.click(section.getByRole('radio', { name: 'مغایرت با نمونه (۰)' }));
      expect(noMismatch).toBeVisible();
      expect(noUnavailable).not.toBeVisible();
      expect(section.queryByRole('list')).toBeNull();
      fireEvent.click(section.getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۰)' }));
      expect(noMismatch).not.toBeVisible();
      expect(noUnavailable).toBeVisible();
      expect(section.queryByRole('list')).toBeNull();
      fireEvent.click(all);
      expect(noUnavailable).not.toBeVisible();
      expect(section.getByRole('listitem')).toHaveTextContent(matched.policyNumber);
      expect(section.getByText('تأیید نشده است')).toBeVisible();
    });

    it('filters by the server snapshot and restores the ordered history with pinned links', () => {
      render(<AssetRecords {...renewalProps} policies={ok(mixed)} />);
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const all = section.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۸)' });
      const ready = section.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۲)' });
      const visibleNumbers = (): (string | null)[] =>
        section.getAllByRole('listitem').map((row) => row.getAttribute('data-policy-number'));
      const history = mixed.map((record) => record.policyNumber);
      expect(all).toBeChecked();
      expect(visibleNumbers()).toEqual(history);

      fireEvent.click(ready);
      expect(ready).toBeChecked();
      expect(visibleNumbers()).toEqual([renewal.policyNumber, opened.policyNumber]);
      expect(section.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
        [renewal, opened].map(
          ({ id }) => `/assets/AST-TEST?renewalPolicyId=${id}&ctx=pinned#insurance-quotes`,
        ),
      );
      fireEvent.click(all);
      expect(visibleNumbers()).toEqual(history);
      expect(section.getAllByRole('link')).toHaveLength(2);
    });

    describe('upcoming renewals', () => {
      const opens = '2027-01-10T09:00:00.000Z';
      const pending = {
        renewalEligible: false,
        renewalUnavailableReason: 'TOO_EARLY',
        renewalOpensAt: opens,
      } as const;
      const first = another(1, { ...pending, validTo: '2027-01-12T08:00:00Z' });
      const tied = another(2, pending);
      const later = another(3, { ...pending, renewalOpensAt: '2027-01-10T10:00:00Z' });
      const props = { ...renewalProps, renewal: undefined };
      const section = () => within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const upcoming = () => section().getByRole('radio', { name: /^تمدیدهای پیش رو/ });

      it('orders only current future openings by instant then ID, keeping Tehran dates paired', () => {
        const history = [
          later,
          another(4, {
            ...pending,
            validTo: NOW.toISOString(),
            renewalOpensAt: '2027-01-09T08:00:00Z',
          }),
          tied,
          another(5, { ...pending, validFrom: '2027-01-10T08:30:00Z' }),
          another(6, { ...pending, status: 'CANCELLED' }),
          another(7, { ...pending, renewalUnavailableReason: 'OVERLAP' }),
          another(8, { ...pending, id: 'AST-FOREIGN' }),
          another(9, { ...pending, coverage: 'COMPREHENSIVE' }),
          first,
          renewal,
        ];
        render(<AssetRecords {...props} policies={ok(history)} />);
        expect(upcoming()).toHaveAccessibleName('تمدیدهای پیش رو (۳)');
        fireEvent.click(upcoming());
        expect(section().getByTestId('policy-list')).not.toBeVisible();
        const list = section().getByRole('list', {
          name: 'تمدیدهای پیش رو به ترتیب آغاز بازهٔ بررسی',
        });
        expect(list.closest('[dir]')).toHaveAttribute('dir', 'rtl');
        const rows = section().getAllByRole('listitem');
        expect(rows.map((row) => row.dataset.policyNumber)).toEqual(
          [first, tied, later].map((row) => row.policyNumber),
        );
        [first, tied, later].forEach((row, index) => {
          const card = within(rows[index]!);
          expect(card.getByText(row.insurerName)).toBeVisible();
          expect(card.getByText('آغاز بازهٔ بررسی تمدید')).toBeVisible();
          expect(card.getByText('انقضای بیمه‌نامه')).toBeVisible();
          expect(card.getByText('تأیید نشده است')).toBeVisible();
          expect(rows[index]).toHaveTextContent(
            row === first ? 'دوره‌ای پس از انقضا دیده نمی‌شود' : 'هم‌پوشانی دوره‌ها',
          );
          for (const instant of [row.renewalOpensAt!, row.validTo]) {
            expect(card.getByText(formatJalaliDateTime(instant)).closest('time')).toHaveAttribute(
              'datetime',
              instant,
            );
          }
        });
        expect(list.textContent).not.toContain('ریال');
        expect(section().queryByRole('link')).toBeNull();
        fireEvent.change(section().getByRole('searchbox'), { target: { value: 'POL-TEST-۲' } });
        expect(upcoming()).toHaveAccessibleName('تمدیدهای پیش رو (۱)');
        expect(section().getByRole('listitem')).toHaveTextContent(tied.policyNumber);
      });

      it('requires an eligible server refresh even at the opening instant', () => {
        const at = new Date(opens);
        const { rerender } = render(
          <AssetRecords {...props} policies={ok([first])} now={new Date(at.getTime() - 1)} />,
        );
        expect(section().queryByRole('link', { hidden: true })).toBeNull();
        fireEvent.click(upcoming());
        expect(section().getByRole('listitem')).toHaveTextContent(first.policyNumber);
        rerender(<AssetRecords {...props} policies={ok([first])} now={at} />);
        expect(section().getByText('تمدیدی در پیش نیست')).toBeVisible();
        expect(section().queryByRole('link', { hidden: true })).toBeNull();
        expect(
          section().getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۰)' }),
        ).toBeVisible();

        const eligible = { ...first, renewalEligible: true, renewalUnavailableReason: undefined };
        rerender(<AssetRecords {...props} policies={ok([eligible])} now={at} />);
        expect(upcoming()).toHaveAccessibleName('تمدیدهای پیش رو (۰)');
        fireEvent.click(section().getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' }));
        expect(section().getByRole('link')).toHaveAttribute(
          'href',
          `/assets/AST-TEST?renewalPolicyId=${first.id}&ctx=pinned#insurance-quotes`,
        );
      });

      it('drops the previous organization’s cards and ignores a foreign selection', () => {
        const { rerender } = render(<AssetRecords {...props} policies={ok([first])} />);
        fireEvent.click(upcoming());
        expect(section().getByRole('listitem')).toHaveTextContent(first.policyNumber);
        const policies = ok([later]);
        const target = insuranceComparisonTarget(
          { kind: 'valid', params: { renewalPolicyId: first.id } },
          policies,
        );
        expect(target?.renewal).toBeNull();
        rerender(
          <AssetRecords
            {...props}
            quoteLinks={{ ...quoteLinks, context: 'other-org' }}
            policies={policies}
            renewal={target?.renewal}
            quotes={undefined}
          />,
        );
        expect(upcoming()).not.toBeChecked();
        fireEvent.click(upcoming());
        expect(section().getByRole('listitem')).toHaveTextContent(later.policyNumber);
        expect(screen.queryByText(first.policyNumber)).toBeNull();
        expect(section().queryByRole('link', { hidden: true })).toBeNull();
        rerender(<AssetRecords {...props} policies={ok([later])} quotes={{ kind: 'FORBIDDEN' }} />);
        expect(section().queryByRole('radio')).toBeNull();
        expect(section().queryByText('آغاز بازهٔ بررسی تمدید')).toBeNull();
      });
    });

    describe('renewals by expiry', () => {
      beforeEach(() => {
        jest.useFakeTimers({ now: NOW });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      const nearest = another(4, { validTo: '2027-01-10T08:00:00.001Z' });
      const later = another(2, { validTo: '2027-01-12T09:05:00Z', daysUntilExpiry: 3 });
      const tied = another(3, { validTo: '2027-01-10T20:30:00.000Z' });
      const order = [nearest, opened, tied, later];
      const listName = 'تمدیدهای آزمایشی به ترتیب نزدیک‌ترین انقضا';
      const cutoff = (): HTMLElement => screen.getByLabelText(/انقضا تا پایان روز/);
      const enterCutoff = (value: string): void => {
        fireEvent.change(cutoff(), { target: { value } });
      };

      it('includes the last Tehran millisecond, preserving duplicate-number links and search on clear', () => {
        const last = another(5, {
          policyNumber: tied.policyNumber,
          insurerName: 'بیمهٔ نمونه ب',
          validTo: '2027-01-10T20:29:59.999Z',
        });
        const blocked = another(6, {
          policyNumber: tied.policyNumber,
          validTo: last.validTo,
          renewalEligible: false,
        });
        const policies = ok([tied, blocked, last, nearest]);
        render(<AssetRecords {...renewalProps} policies={policies} renewal={undefined} />);
        const url = window.location.href;
        const ready = screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۳)' });
        fireEvent.click(ready);
        const links = (): (string | null)[] =>
          within(screen.getByRole('list', { name: listName }))
            .getAllByRole('link')
            .map((link) => link.getAttribute('href'));
        const href = ({ id }: InsurancePolicySummary): string =>
          `/assets/AST-TEST?renewalPolicyId=${id}&ctx=pinned#insurance-quotes`;
        expect(cutoff()).toBeVisible();
        expect(cutoff().closest('form')).toBeNull();
        enterCutoff('۱۴۰۵/۱۰/۲۰');
        expect(links()).toEqual([href(nearest), href(last)]);
        const search = screen.getByRole('searchbox', { name: 'جست‌وجوی شمارهٔ کامل بیمه‌نامه' });
        fireEvent.change(search, { target: { value: tied.policyNumber } });
        expect(ready).toHaveAccessibleName('آمادهٔ بررسی تمدید آزمایشی (۱)');
        expect(links()).toEqual([href(last)]);
        expect(
          within(screen.getByRole('list', { name: listName })).getByRole('listitem'),
        ).toHaveTextContent(last.insurerName);
        fireEvent.click(screen.getByRole('button', { name: 'پاک کردن تاریخ انقضا' }));
        expect(cutoff()).toHaveValue('');
        expect(cutoff()).toHaveFocus();
        expect(ready).toBeChecked();
        expect(search).toHaveValue(tied.policyNumber);
        expect(links()).toEqual([href(last), href(tied)]);
        expect(window.location.href).toBe(url);
      });

      it('keeps empty and invalid cutoffs editable and scoped to the ready view', () => {
        render(<AssetRecords {...renewalProps} policies={ok([tied])} renewal={undefined} />);
        const ready = screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' });
        fireEvent.click(ready);
        enterCutoff('۱۴۰۵/۱۰/۲۰');
        expect(screen.getByText(/تا پایان این روز منقضی نمی‌شود/)).toBeVisible();
        expect(screen.queryByRole('link')).toBeNull();
        fireEvent.click(screen.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۱)' }));
        expect(screen.getByRole('link')).toBeVisible();
        fireEvent.click(ready);
        enterCutoff('۱۴۰۵/۱۳/۲۰');
        expect(cutoff()).toHaveAttribute('aria-invalid', 'true');
        expect(screen.queryByRole('list', { name: listName })).toBeNull();
        enterCutoff('');
        expect(screen.getByRole('list', { name: listName })).toBeVisible();
      });

      it.each([
        { history: [later, tied, nearest, opened] },
        { history: [opened, nearest, tied, later] },
      ])(
        'sorts by instant then ID, keeping each period and pinned link together (#$#)',
        ({ history }) => {
          const now = new Date();
          jest.setSystemTime(new Date('2090-01-01T00:00:00Z'));
          render(
            <AssetRecords {...renewalProps} now={now} policies={ok(history)} renewal={undefined} />,
          );
          fireEvent.click(screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۴)' }));
          const list = screen.getByRole('list', { name: listName });
          const rows = within(list).getAllByRole('listitem');
          expect(rows.map((row) => row.dataset.policyNumber)).toEqual(
            order.map((item) => item.policyNumber),
          );
          const remaining = [
            'کمتر از یک دقیقه',
            '۱۲ ساعت و ۳۰ دقیقه',
            '۱۲ ساعت و ۳۰ دقیقه',
            '۲ روز و ۱ ساعت و ۵ دقیقه',
          ];
          order.forEach((item, index) => {
            const row = within(rows[index]!);
            expect(row.getByText('زمان باقی‌مانده از پوشش')).toBeVisible();
            expect(row.getByText(remaining[index]!)).toBeVisible();
            expect(row.getByText(formatJalaliDateTime(item.validTo))).toBeVisible();
            expect(row.getByRole('link', { name: new RegExp(item.policyNumber) })).toHaveAttribute(
              'href',
              `/assets/AST-TEST?renewalPolicyId=${item.id}&ctx=pinned#insurance-quotes`,
            );
          });
          fireEvent.click(screen.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۴)' }));
          expect(list).not.toBeVisible();
          expect(screen.getAllByRole('listitem').map((row) => row.dataset.policyNumber)).toEqual(
            history.map((item) => item.policyNumber),
          );
        },
      );

      it('drops the expiring link at the exact end and excludes overlaps and a late rejection', () => {
        const blocked = another(5, {
          renewalEligible: false,
          renewalUnavailableReason: 'OVERLAP',
          renewalBlockingPolicyIds: [later.id],
          renewalOpensAt: NOW.toISOString(),
        });
        const props = {
          ...renewalProps,
          policies: ok([renewal, blocked, nearest, later]),
          quotes: { kind: 'UNAVAILABLE' as const, status: 422, correlationId: 'test' },
        };
        const { rerender } = render(<AssetRecords {...props} now={new Date()} />);
        fireEvent.click(screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۲)' }));
        const visible = (): (string | undefined)[] =>
          within(screen.getByRole('list', { name: listName }))
            .getAllByRole('listitem')
            .map((row) => row.dataset.policyNumber);
        expect(visible()).toEqual([nearest.policyNumber, later.policyNumber]);
        jest.setSystemTime(new Date(nearest.validTo));
        rerender(<AssetRecords {...props} now={new Date()} />);
        expect(screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' })).toBeChecked();
        expect(visible()).toEqual([later.policyNumber]);
      });
    });

    it('only removes the rejected comparison from the ready view', () => {
      render(
        <AssetRecords
          {...renewalProps}
          policies={ok([renewal, opened])}
          quotes={{ kind: 'UNAVAILABLE', status: 422, correlationId: 'test' }}
        />,
      );
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      fireEvent.click(section.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۱)' }));
      expect(section.getByRole('listitem')).toHaveTextContent(opened.policyNumber);
      expect(section.getByRole('link')).toHaveAttribute(
        'href',
        `/assets/AST-TEST?renewalPolicyId=${opened.id}&ctx=pinned#insurance-quotes`,
      );
    });

    it('explains zero results and returns to the saved policy', () => {
      render(
        <AssetRecords
          {...renewalProps}
          quotes={{ kind: 'UNAVAILABLE', status: 422, correlationId: 'test' }}
        />,
      );
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      const empty = section.getByText('بیمه‌نامه‌ای آمادهٔ بررسی تمدید آزمایشی نیست');
      expect(empty).not.toBeVisible();
      fireEvent.click(section.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۰)' }));
      expect(empty).toBeVisible();
      expect(section.queryByRole('list')).toBeNull();
      expect(section.queryByRole('link')).toBeNull();
      fireEvent.click(section.getByRole('radio', { name: 'همهٔ بیمه‌نامه‌ها (۱)' }));
      expect(empty).not.toBeVisible();
      expect(section.getByText(renewal.policyNumber)).toBeVisible();
      expect(section.queryByRole('link')).toBeNull();
    });

    it.each([
      { quoteLinks: undefined, quotes: undefined },
      { quotes: { kind: 'FORBIDDEN' as const } },
      { quotes: { kind: 'NOT_FOUND' as const } },
    ])('withholds controls and eligibility markers without comparison access (%o)', (access) => {
      render(<AssetRecords {...renewalProps} {...access} />);
      const section = within(screen.getByRole('region', { name: 'بیمه‌نامه‌ها' }));
      expect(section.queryByRole('radio')).toBeNull();
      expect(section.queryByRole('link')).toBeNull();
      expect(section.getByRole('listitem')).not.toHaveAttribute('data-renewal-ready');
      expect(section.queryByText('زمان باقی‌مانده از پوشش')).toBeNull();
    });
  });

  const selectable = {
    ...ok(comparison),
    review: {
      assetId: quoteLinks.assetId,
      renewalPolicyId: null,
      csrfToken: 'csrf',
      tokens: { sampleA: 'selection' },
    },
  };

  describe('new insurance after expiry', () => {
    const expired = {
      ...renewal,
      validTo: NOW.toISOString(),
      daysUntilExpiry: 0,
      renewalEligible: false,
      renewalUnavailableReason: 'EXPIRED' as const,
    };
    const props = { ...renewalProps, renewal: undefined, policies: ok([expired]) };
    const name = /مقایسهٔ آزمایشی برای خرید بیمهٔ شخص ثالث جدید/;
    const difference = 'تفاوت با حق بیمهٔ ثبت‌شده';
    const interval = 'فاصلهٔ پایان ثبت‌شدهٔ بیمه‌نامهٔ انتخابی تا شروع پیشنهادی بیمهٔ جدید';
    const second = {
      ...expired,
      id: 'INS_01J00000000000000000000001',
      policyNumber: 'POL-SECOND',
      premiumMinor: '9223372036854775806',
    };
    const selectedLinks = { ...quoteLinks, expiredPolicyId: second.id, requireSelection: true };

    it.each([
      ['renewal', 503, { renewalPolicyId: renewal.id }],
      ['expired', 429, { expiredPolicyId: second.id }],
      ['general', 408, {}],
    ] as const)(
      'retries a transient %s comparison, keeps usable offers on provider timeout and requires a fresh choice on recovery',
      async (_, status, selection) => {
        jest.useFakeTimers({ now: NOW });
        try {
          const session = managerSession('ORG_1');
          const assetId = 'AST_01J00000000000000000000000';
          const policies = ok([renewal, second]);
          const action = jest.mocked(submitInsuranceReview).mockClear();
          const fresh = { ...comparison.offers.sampleA, premiumMinor: '1234567' };
          const updated = { ...fresh, premiumMinor: '2345678' };
          const recovered = { ...fresh, premiumMinor: '3456789', deductibleMinor: '45000' };
          const gateway = jest.mocked(readFromGateway).mockClear();
          const binding =
            'renewalPolicyId' in selection ? { ownershipBinding: 'x'.repeat(43) } : {};
          gateway
            .mockResolvedValueOnce(ok({ ...comparison, ...binding }))
            .mockResolvedValueOnce({ ...outage, status })
            .mockResolvedValueOnce({ ...outage, status })
            .mockResolvedValueOnce(
              ok({ ...comparison, ...binding, offers: { ...comparison.offers, sampleA: fresh } }),
            )
            .mockResolvedValueOnce(
              ok({ ...comparison, ...binding, offers: { sampleA: updated, sampleB: recovered } }),
            );

          async function load(params: Record<string, string>): Promise<AssetRecordsProps> {
            const target = insuranceComparisonTarget({ kind: 'valid', params }, policies);
            if (!target || target.renewal === null) throw new Error('Invalid comparison target');
            return {
              ...props,
              policies,
              renewal: target.renewal,
              quoteLinks: { ...quoteLinks, assetId, ...target },
              quotes: await fetchInsuranceQuotes(session, assetId, target.renewal),
            };
          }

          let params: Record<string, string> = {
            ...selection,
            ctx: quoteLinks.context,
            recompare: 'c3cf98dd-9574-4270-bdd5-549703ab00db',
          };
          const section = () =>
            within(
              screen.getByRole('region', {
                name: 'renewalPolicyId' in selection ? 'مقایسهٔ آزمایشی تمدید' : title,
              }),
            );
          function followRetry(label: { name: string }): void {
            const link = section().getByRole<HTMLAnchorElement>('link', label);
            const url = new URL(link.href);
            expect(url.pathname).toBe(`/assets/${assetId}`);
            expect(url.hash).toBe('#insurance-quotes');
            expect(url.searchParams.get('recompare')).not.toBe(params.recompare);
            params = Object.fromEntries(url.searchParams);
            expect(params).toEqual({
              ctx: quoteLinks.context,
              ...selection,
              recompare: expect.any(String),
            });
            expect(
              insuranceComparisonTarget({ kind: 'rejected', params }, policies),
            ).toBeUndefined();
          }
          const previous = formatMoney(comparison.offers.sampleA.premiumMinor);
          const { rerender } = render(<AssetRecords {...await load(params)} />);
          expect(section().getAllByText(previous)[0]).toBeVisible();
          fireEvent.click(section().getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' }));
          expect(section().getByRole('button', { name: /بررسی پیشنهاد/ })).toBeEnabled();
          for (let attempt = 0; attempt < 2; attempt++) {
            rerender(<AssetRecords {...await load(params)} />);
            expect(section().queryByText(previous)).toBeNull();
            expect(section().queryByRole('radio')).toBeNull();
            expect(section().queryByRole('button')).toBeNull();
            followRetry(retryComparison);
          }
          rerender(<AssetRecords {...await load(params)} />);
          expect(gateway).toHaveBeenCalledTimes(4);
          expect(gateway.mock.calls[3]?.[1]).toBe(gateway.mock.calls[0]?.[1]);
          expect(section().getAllByText(formatMoney(fresh.premiumMinor))[0]).toBeVisible();
          expect(section().queryByText(previous)).toBeNull();
          expect(section().queryByRole('link', retryComparison)).toBeNull();
          expect(section().getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' })).not.toBeChecked();
          expect(section().queryByRole('button', { name: /بررسی پیشنهاد/ })).toBeNull();
          expect(action).not.toHaveBeenCalled();

          // A provider timeout is deliberately exposed only as an unavailable offer.
          expect(section().getByText('پیشنهاد در دسترس نیست.')).toBeVisible();
          expect(section().queryByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' })).toBeNull();
          fireEvent.click(section().getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' }));
          expect(
            section().getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }),
          ).toBeEnabled();
          followRetry(retryProviders);
          rerender(<AssetRecords {...await load(params)} />);
          expect(gateway).toHaveBeenCalledTimes(5);
          expect(gateway.mock.calls[4]?.[1]).toBe(gateway.mock.calls[0]?.[1]);
          expect(section().queryByRole('link', retryProviders)).toBeNull();
          expect(section().queryByText(formatMoney(fresh.premiumMinor))).toBeNull();
          for (const amount of [
            updated.premiumMinor,
            recovered.premiumMinor,
            recovered.deductibleMinor,
          ])
            expect(section().getAllByText(formatMoney(amount))[0]).toBeVisible();
          expect(section().getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' })).not.toBeChecked();
          const provider = section().getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' });
          expect(provider).not.toBeChecked();
          expect(section().queryByRole('button', { name: /بررسی پیشنهاد/ })).toBeNull();
          fireEvent.click(provider);
          expect(
            section().getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' }),
          ).toBeEnabled();
          expect(action).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      },
    );

    describe('new-sale provider retry with manual ceilings', () => {
      const refresh = jest.mocked(refreshInsuranceComparison);
      const review = { ...selectable.review, recoveryKey: 'sale-retry' };
      const available = { ...comparison.offers.sampleA, premiumMinor: '9007199254740991' };
      const unavailable = comparison.offers.sampleB;
      const quote = { ...comparison, offers: { sampleA: available, sampleB: unavailable } };
      const sale = { ...props, quotes: { ...ok(quote), review } };
      const premium = { name: 'سقف حق بیمه (ریال)' };
      const deductible = { name: 'سقف فرانشیز (ریال)' };
      const first = { name: 'بیمه‌گر نمونهٔ الف' };
      const secondProvider = { name: 'بیمه‌گر نمونهٔ ب' };
      const provider = { name: /بیمه‌گر نمونهٔ/ };
      const checkOffer = { name: /بررسی پیشنهاد بیمه‌گر/ };
      const baseline = (): FormDataEntryValue | null =>
        new FormData(screen.getByRole('button', checkOffer).closest('form')!).get(BASELINE_FIELD);

      function deferRefresh(): (value: ComparisonState) => void {
        let finish!: (value: ComparisonState) => void;
        refresh.mockReturnValueOnce(
          new Promise<ComparisonState>((resolve) => {
            finish = resolve;
          }),
        );
        return finish;
      }

      beforeEach(() => {
        refresh.mockReset();
        jest.mocked(submitInsuranceReview).mockClear();
      });

      it('recomputes each excess to the rial and requires a fresh selection even for one match', async () => {
        const finish = deferRefresh();
        const { container } = render(<AssetRecords {...sale} />);
        expect(screen.getByRole('link', retryProviders)).toBeVisible();
        const premiumLimit = '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۲';
        const deductibleLimit = '۳۵٬۰۰۰';
        fireEvent.change(screen.getByRole('textbox', premium), { target: { value: premiumLimit } });
        fireEvent.change(screen.getByRole('textbox', deductible), {
          target: { value: deductibleLimit },
        });
        expect(baseline()).toBe('selection');
        expect(screen.queryByRole('link', retryProviders)).toBeNull();
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(screen.getByText('در حال دریافت پیشنهادهای تازه…')).toBeVisible();
        expect(screen.queryByRole('button', retryProviders)).toBeNull();
        expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toBeNull();
        expect(refresh).toHaveBeenCalledTimes(1);
        const [assetId, renewalId, key, form] = refresh.mock.calls[0]!;
        expect([assetId, renewalId, key]).toEqual([quoteLinks.assetId, null, review.recoveryKey]);
        expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);

        const sampleA = { ...available, premiumMinor: '9007199254740993' };
        const sampleB = {
          ...available,
          premiumMinor: '9007199254740992',
          deductibleMinor: '35001',
        };
        await act(async () =>
          finish({
            kind: 'COMPARISON',
            quote: { ...quote, offers: { sampleA, sampleB } },
            tokens: { sampleA: 'fresh-a', sampleB: 'fresh-b' },
          }),
        );
        expect(screen.getByRole('textbox', premium)).toHaveValue(premiumLimit);
        expect(screen.getByRole('textbox', deductible)).toHaveValue(deductibleLimit);
        expect(screen.getByText(/پیشنهادهای بالای صفحه مربوط به مقایسهٔ قبلی‌اند/)).toBeVisible();
        expect(screen.queryByRole('button', retryProviders)).toBeNull();
        expect(screen.queryByRole('radio', provider)).toBeNull();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        const excesses = within(
          screen.getByRole('table', { name: 'مبلغ مازاد بر سقف‌ها برای هر پیشنهاد' }),
        );
        expect(excesses.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(
          ['1', '0', '0', '1'].map((value) => formatMoney(value)),
        );
        fireEvent.change(screen.getByRole('textbox', deductible), { target: { value: '۳۵٬۰۰۱' } });
        expect(screen.queryByRole('radio', first)).toBeNull();
        const choice = screen.getByRole('radio', secondProvider);
        expect(choice).not.toBeChecked();
        expect(choice).toHaveAccessibleDescription(
          `حق بیمه ${formatMoney(sampleB.premiumMinor)} فرانشیز ${formatMoney(sampleB.deductibleMinor)}`,
        );
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        fireEvent.click(choice);
        expect(baseline()).toBe('fresh-b');
        expect(
          screen.getByText(/هیچ پرداختی انجام نمی‌شود.*بیمه‌نامه‌ای صادر یا تمدید نمی‌شود/),
        ).toBeVisible();
        expect(jest.mocked(submitInsuranceReview)).not.toHaveBeenCalled();
      });

      it('drops the selected token on every retry, including when all providers become unavailable', async () => {
        const changed = { ...available, premiumMinor: '9007199254740994' };
        refresh
          .mockResolvedValueOnce({
            kind: 'COMPARISON',
            quote: { ...quote, offers: { sampleA: changed, sampleB: unavailable } },
            tokens: { sampleA: 'repriced-a' },
          })
          .mockResolvedValueOnce({
            kind: 'COMPARISON',
            quote: { ...quote, offers: { sampleA: unavailable, sampleB: unavailable } },
            tokens: {},
          });
        render(<AssetRecords {...sale} policies={ok([second])} quoteLinks={selectedLinks} />);
        fireEvent.change(screen.getByRole('textbox', deductible), { target: { value: '۰' } });
        fireEvent.click(screen.getByRole('radio', first));
        expect(baseline()).toBe('selection');
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(
          await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ ب در دسترس نیست/),
        ).toBeVisible();
        expect(screen.getByRole('textbox', deductible)).toHaveValue('۰');
        expect(screen.queryByRole('radio', secondProvider)).toBeNull();
        expect(screen.getByRole('radio', first)).not.toBeChecked();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        fireEvent.click(screen.getByRole('radio', first));
        expect(baseline()).toBe('repriced-a');
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(
          await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/),
        ).toBeVisible();
        expect(screen.getByRole('textbox', deductible)).toHaveValue('۰');
        expect(screen.queryByText(/هیچ‌یک از پیشنهادهای موجود/)).toBeNull();
        expect(screen.queryByRole('radio', provider)).toBeNull();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        expect(screen.getByRole('button', retryProviders)).toBeEnabled();
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it('keeps the input after a failed read without reviving old offers or retrying a refusal', async () => {
        refresh.mockRejectedValueOnce(new Error('private error')).mockResolvedValueOnce({
          kind: 'REFUSED',
          reason: 'CSRF',
        });
        render(<AssetRecords {...sale} />);
        fireEvent.change(screen.getByRole('textbox', premium), {
          target: { value: '9007199254740991' },
        });
        expect(baseline()).toBe('selection');
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
        expect(screen.queryByText(/private error/)).toBeNull();
        expect(screen.getByRole('textbox', premium)).toHaveValue('9007199254740991');
        expect(screen.queryByRole('radio', provider)).toBeNull();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(await screen.findByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
        expect(screen.queryByRole('button', retryProviders)).toBeNull();
        expect(screen.queryByRole('link', retryProviders)).toBeNull();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it('keeps invalid input blocked across an outage and offers only the recovered alternative', async () => {
        refresh.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockResolvedValueOnce({
          kind: 'COMPARISON',
          quote: { ...quote, offers: { sampleA: unavailable, sampleB: available } },
          tokens: { sampleB: 'recovered-b' },
        });
        render(<AssetRecords {...sale} />);
        fireEvent.change(screen.getByRole('textbox', premium), { target: { value: '۱٫۵' } });
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(await screen.findByText(/دریافت پیشنهادهای تازه ممکن نشد/)).toBeVisible();
        expect(screen.getByRole('textbox', premium)).toHaveValue('۱٫۵');
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(
          await screen.findByText(/پیشنهاد تازهٔ بیمه‌گر نمونهٔ الف در دسترس نیست/),
        ).toBeVisible();
        expect(screen.getByRole('textbox', premium)).toBeInvalid();
        expect(screen.queryByRole('radio', provider)).toBeNull();
        fireEvent.change(screen.getByRole('textbox', premium), {
          target: { value: available.premiumMinor },
        });
        expect(screen.queryByRole('radio', first)).toBeNull();
        expect(screen.queryByRole('button', checkOffer)).toBeNull();
        fireEvent.click(screen.getByRole('radio', secondProvider));
        expect(baseline()).toBe('recovered-b');
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it('isolates ceilings and late results when the review scope changes mid-retry', async () => {
        const finish = deferRefresh();
        const { rerender } = render(<AssetRecords {...sale} />);
        fireEvent.change(screen.getByRole('textbox', deductible), { target: { value: '۰' } });
        fireEvent.click(screen.getByRole('button', retryProviders));
        expect(refresh).toHaveBeenCalledTimes(1);
        const next = { ...review, recoveryKey: 'other-scope' };
        rerender(<AssetRecords {...sale} quotes={{ ...ok(quote), review: next }} />);
        await act(async () =>
          finish({
            kind: 'COMPARISON',
            quote: { ...quote, offers: { sampleA: unavailable, sampleB: available } },
            tokens: { sampleB: 'late-b' },
          }),
        );
        expect(screen.getByRole('textbox', deductible)).toHaveValue('');
        expect(screen.getByRole('link', retryProviders)).toBeVisible();
        expect(screen.queryByRole('radio', secondProvider)).toBeNull();
        expect(baseline()).toBe(next.tokens.sampleA);
        expect(submitInsuranceReview).not.toHaveBeenCalled();
      });

      it('requires page authorization and a scoped recovery key for in-place reads', () => {
        const { rerender } = render(<AssetRecords {...sale} policies={{ kind: 'FORBIDDEN' }} />);
        fireEvent.change(screen.getByRole('textbox', deductible), { target: { value: '۰' } });
        expect(screen.queryByRole('button', retryProviders)).toBeNull();
        expect(screen.queryByRole('link', retryProviders)).toBeNull();
        rerender(<AssetRecords {...props} quotes={selectable} />);
        fireEvent.change(screen.getByRole('textbox', deductible), { target: { value: '۰' } });
        expect(screen.queryByRole('button', retryProviders)).toBeNull();
        expect(screen.getByRole('link', retryProviders)).toBeVisible();
        expect(refresh).not.toHaveBeenCalled();
      });
    });

    it('allows retry with no usable offers only for an authorized, matching comparison', () => {
      const unavailable = comparison.offers.sampleB;
      const quotes = {
        ...ok({ ...comparison, offers: { sampleA: unavailable, sampleB: unavailable } }),
        review: { ...selectable.review, tokens: {} },
      };
      const { rerender } = render(<AssetRecords {...props} quotes={quotes} />);
      expect(screen.getByRole('link', retryProviders)).toBeVisible();
      expect(screen.queryByRole('button', { name: /بررسی پیشنهاد/ })).toBeNull();
      for (const restricted of [
        { quotes: ok(comparison) },
        { quotes: { ...quotes, review: { ...quotes.review, assetId: 'AST-OTHER' } } },
        { quotes: { ...quotes, review: { ...quotes.review, renewalPolicyId: renewal.id } } },
        { quotes, policies: { kind: 'FORBIDDEN' as const } },
        { quotes, quoteLinks: selectedLinks },
      ]) {
        rerender(<AssetRecords {...props} {...restricted} />);
        expect(screen.queryByRole('link', retryProviders)).toBeNull();
      }
    });

    it('never retries a missing, ambiguous or ineligible comparison selection', () => {
      const { rerender } = render(
        <AssetRecords {...props} quotes={outage} quoteLinks={selectedLinks} />,
      );
      for (const records of [
        [expired],
        [second, second],
        [{ ...second, renewalUnavailableReason: 'INACTIVE' as const }],
      ]) {
        rerender(
          <AssetRecords
            {...props}
            policies={ok(records)}
            quotes={outage}
            quoteLinks={selectedLinks}
          />,
        );
        expect(screen.queryByRole('link', retryComparison)).toBeNull();
      }
      for (const selected of [null, expired, { ...renewal, renewalEligible: false }]) {
        rerender(<AssetRecords {...renewalProps} renewal={selected} quotes={outage} />);
        expect(screen.queryByRole('link', retryComparison)).toBeNull();
      }
    });

    describe('simulation links in the history comparison', () => {
      const current = { ...renewal, historyAnchor: 'current-record' };
      const past = { ...second, historyAnchor: 'past-record' };
      const history = { ...props, policies: ok([past, current]), quotes: selectable };
      const firstChoice = (): HTMLElement =>
        screen.getByRole('combobox', { name: 'بیمه‌نامهٔ اول' });
      const secondChoice = (): HTMLElement =>
        screen.getByRole('combobox', { name: 'بیمه‌نامهٔ دوم' });
      const compare = (): void => {
        fireEvent.change(firstChoice(), { target: { value: current.historyAnchor } });
        fireEvent.change(secondChoice(), { target: { value: past.historyAnchor } });
      };
      const table = (): HTMLElement => screen.getByRole('table', { name: /مقایسهٔ سوابق بیمه/ });

      it.each([
        [0, /بررسی پیشنهادهای تمدید آزمایشی/, 'مقایسهٔ آزمایشی تمدید', current],
        [1, name, title, past],
      ] as const)(
        'follows column %i to its pinned simulation without submitting',
        (column, label, heading, record) => {
          const action = jest.mocked(submitInsuranceReview).mockClear();
          const { rerender } = render(<AssetRecords {...history} />);
          compare();
          const scroller = screen.getByRole('group', { name: 'مقایسهٔ سوابق بیمه' });
          expect(scroller).toHaveAttribute('tabindex', '0');
          expect(scroller).toContainElement(table());
          const row = within(table()).getByRole('row', { name: /پیشنهادهای آزمایشی/ });
          const cell = within(row).getAllByRole('cell')[column]!;
          const link = within(cell).getByRole<HTMLAnchorElement>('link', { name: label });
          expect(link).toHaveAccessibleName(expect.stringContaining(record.policyNumber));
          link.addEventListener('click', (event) => event.preventDefault(), { once: true });
          fireEvent.click(link);
          const url = new URL(link.href);
          expect(url.pathname).toBe('/assets/AST-TEST');
          expect(url.hash).toBe('#insurance-quotes');
          const params = Object.fromEntries(url.searchParams);
          expect(params).toEqual({
            ctx: quoteLinks.context,
            ...(record === current
              ? { renewalPolicyId: current.id }
              : { expiredPolicyId: past.id, recompare: expect.any(String) }),
          });
          const refreshed = ok([current, past]);
          const target = insuranceComparisonTarget({ kind: 'valid', params }, refreshed);
          expect(target?.renewal).toBe(record === current ? current : undefined);
          expect(target?.expiredPolicyId).toBe(record === past ? past.id : undefined);
          expect(target?.requireSelection).toBe(record === past);
          rerender(
            <AssetRecords
              {...history}
              policies={refreshed}
              renewal={target?.renewal}
              quoteLinks={{ ...quoteLinks, ...target }}
              quotes={{
                ...selectable,
                review: { ...selectable.review, renewalPolicyId: target?.renewal?.id ?? null },
              }}
            />,
          );
          const section = within(screen.getByRole('region', { name: heading }));
          expect(section.getByText(record.policyNumber)).toBeInTheDocument();
          if (record === past) expect(section.getByText(interval)).toBeInTheDocument();
          expect(action).not.toHaveBeenCalled();
        },
      );

      it('drops a rejected renewal, then removes the last link when expiry is no longer authorized', () => {
        const { rerender } = render(<AssetRecords {...history} />);
        compare();
        expect(within(table()).getAllByRole('link')).toHaveLength(2);
        const rejected = {
          ...history,
          renewal: current,
          quotes: { kind: 'UNAVAILABLE' as const, status: 422, correlationId: 'test' },
        };
        rerender(<AssetRecords {...rejected} />);
        expect(within(table()).getByRole('link')).toHaveAccessibleName(name);
        const ineligible = { ...past, renewalUnavailableReason: undefined };
        rerender(<AssetRecords {...rejected} policies={ok([ineligible, current])} />);
        expect(within(table()).queryByRole('link')).toBeNull();
        rerender(<AssetRecords {...history} quotes={{ kind: 'FORBIDDEN' }} />);
        expect(within(table()).queryByRole('link')).toBeNull();
      });

      it('clears both actionable selections across organizations even with identical records', () => {
        const action = jest.mocked(submitInsuranceReview).mockClear();
        const { rerender } = render(<AssetRecords {...history} />);
        compare();
        const links = within(table()).getAllByRole('link');
        expect(links).toHaveLength(2);
        rerender(
          <AssetRecords {...history} quoteLinks={{ ...quoteLinks, context: 'other-org' }} />,
        );
        expect(firstChoice()).toHaveValue('');
        expect(secondChoice()).toHaveValue('');
        expect(secondChoice()).toBeDisabled();
        expect(screen.queryByRole('table', { name: /مقایسهٔ سوابق بیمه/ })).toBeNull();
        for (const link of links) expect(link).not.toBeInTheDocument();
        expect(action).not.toHaveBeenCalled();
      });
    });

    it.each([
      ['2027-01-10T20:29:59.999Z', '۱۴۰۵/۱۰/۲۰ ۲۳:۵۹:۵۹٫۹۹۹', null],
      ['2027-01-10T20:30:00Z', '۱۴۰۵/۱۰/۲۱ ۰۰:۰۰', '۳ ساعت و ۳۰ دقیقه'],
    ] as const)(
      'shows the selected dates across Tehran midnight without a premium (%s)',
      (validTo, end, duration) => {
        render(
          <AssetRecords
            {...props}
            now={new Date('2027-01-10T21:00:00Z')}
            policies={ok([expired, { ...second, validTo, premiumMinor: null }])}
            quoteLinks={selectedLinks}
          />,
        );
        const section = within(screen.getByRole('region', { name: title }));
        const period = section.getByText(interval).nextElementSibling!;
        expect(period).toHaveTextContent(`از ${end} تا پیش از ۱۴۰۵/۱۰/۲۱ ۰۳:۳۰ به وقت تهران`);
        expect(period.querySelector('strong')?.textContent ?? null).toBe(duration);
        expect(section.getByText(/وضعیت واقعی پوشش/)).toBeInTheDocument();
        expect(section.queryByText(difference)).toBeNull();
        expect(section.queryByText(second.policyNumber)).toBeNull();
      },
    );

    it('withholds both comparisons when the review belongs to another asset', () => {
      render(
        <AssetRecords
          {...props}
          policies={ok([second])}
          quoteLinks={selectedLinks}
          quotes={{ ...selectable, review: { ...selectable.review, assetId: 'AST-OTHER' } }}
        />,
      );
      const section = within(screen.getByRole('region', { name: title }));
      expect(section.queryByText(interval)).toBeNull();
      expect(section.queryByText(second.policyNumber)).toBeNull();
      expect(section.queryByText(difference)).toBeNull();
      expect(section.queryByRole('radio')).toBeNull();
    });

    it('uses the second expired record for exact fixture differences but reviews a new sale', async () => {
      const policies = ok([expired, second]);
      const { rerender } = render(<AssetRecords {...props} policies={policies} />);
      const links = screen.getAllByRole<HTMLAnchorElement>('link', { name });
      expect(links).toHaveLength(2);
      expect(links[1]).toHaveAccessibleName(expect.stringContaining(second.policyNumber));
      const params = Object.fromEntries(new URL(links[1]!.href).searchParams);
      expect(params).toEqual({
        ctx: quoteLinks.context,
        recompare: expect.any(String),
        expiredPolicyId: second.id,
      });
      const refreshed = ok([second, expired]);
      const target = insuranceComparisonTarget({ kind: 'valid', params }, refreshed);
      expect(target?.renewal).toBeUndefined();
      const offers = {
        ...bothAvailable.offers,
        sampleB: { ...bothAvailable.offers.sampleB, premiumMinor: '9223372036854775805' },
      };
      rerender(
        <AssetRecords
          {...props}
          policies={refreshed}
          renewal={target?.renewal}
          quoteLinks={{ ...quoteLinks, ...target }}
          quotes={{
            ...ok({ ...comparison, offers }),
            review: { ...selectable.review, tokens: { sampleA: 'first', sampleB: 'second' } },
          }}
        />,
      );
      const section = within(screen.getByRole('region', { name: title }));
      expect(section.getByText(second.policyNumber).parentElement).toHaveTextContent(
        '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال',
      );
      expect(section.queryByText(expired.policyNumber)).toBeNull();
      expect(section.getAllByText(difference)).toHaveLength(2);
      expect(section.getByText(interval).nextElementSibling).toHaveTextContent('۱۶ ساعت');
      expect(section.getByText('۱ ریال بیشتر').closest('li')).toHaveTextContent(
        'بیمه‌گر نمونهٔ الف',
      );
      expect(section.getByText('۱ ریال کمتر').closest('li')).toHaveTextContent('بیمه‌گر نمونهٔ ب');
      expect(section.queryByRole('button')).toBeNull();
      const action = jest
        .mocked(submitInsuranceReview)
        .mockClear()
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
      fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' }));
      expect(await section.findByText(/بررسی این پیشنهاد در دسترس نیست/)).toBeInTheDocument();
      const [assetId, renewalId, , form] = action.mock.calls.at(-1)!;
      expect(assetId).toBe(quoteLinks.assetId);
      expect(renewalId).toBeNull();
      expect(form.getAll(BASELINE_FIELD)).toEqual(['second']);
      expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
      expect(form.has('expiredPolicyId')).toBe(false);
    });

    it.each([
      ['foreign ID', ok([expired])],
      ['duplicate ID', ok([second, { ...second, policyNumber: 'POL-DUPLICATE' }])],
      ['prior owner', ok([{ ...second, renewalUnavailableReason: undefined }])],
      ['cancelled', ok([{ ...second, status: 'CANCELLED' as const }])],
      ['different coverage', ok([{ ...second, coverage: 'COMPREHENSIVE' }])],
      ['still active', ok([{ ...second, validTo: renewal.validTo }])],
      ['unavailable list', { kind: 'UNAVAILABLE' as const, status: 503, correlationId: 'test' }],
    ] as const)('omits a stale or unavailable baseline (%s)', (_, policies) => {
      render(<AssetRecords {...props} policies={policies} quoteLinks={selectedLinks} />);
      const section = within(screen.getByRole('region', { name: title }));
      expect(section.queryByText(interval)).toBeNull();
      expect(section.queryByText(second.policyNumber)).toBeNull();
      expect(section.queryByText(difference)).toBeNull();
      expect(
        section.getByText(formatMoney(comparison.offers.sampleA.premiumMinor)),
      ).toBeInTheDocument();
    });

    it('rejects mixed, unpinned and ambiguous expiry selections', () => {
      const params = {
        expiredPolicyId: expired.id,
        recompare: 'c3cf98dd-9574-4270-bdd5-549703ab00db',
      };
      const { policies } = props;
      expect(insuranceComparisonTarget({ kind: 'rejected', params }, policies)).toBeUndefined();
      for (const query of [
        { expiredPolicyId: expired.id },
        { ...params, renewalPolicyId: second.id },
        { ...params, expiredPolicyId: [expired.id, second.id] },
        { ...params, expiredPolicyId: 'invalid' },
      ]) {
        expect(
          insuranceComparisonTarget({ kind: 'valid', params: query }, policies),
        ).toBeUndefined();
      }
    });

    it.each(['ACTIVE', 'EXPIRED'] as const)('opens a fresh comparison at expiry (%s)', (status) => {
      const policies = ok([
        { ...expired, status, premiumMinor: comparison.offers.sampleA.premiumMinor },
      ]);
      const { rerender } = render(<AssetRecords {...props} policies={policies} />);
      const link = screen.getByRole<HTMLAnchorElement>('link', { name });
      expect(link).toHaveAccessibleName(expect.stringContaining(expired.policyNumber));
      expect(
        screen.getByRole('radio', { name: 'آمادهٔ بررسی تمدید آزمایشی (۰)' }),
      ).not.toBeChecked();
      const url = new URL(link.href);
      expect(url.pathname).toBe('/assets/AST-TEST');
      expect(url.hash).toBe('#insurance-quotes');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({
        ctx: quoteLinks.context,
        recompare: expect.any(String),
        expiredPolicyId: expired.id,
      });
      const target = insuranceComparisonTarget({ kind: 'valid', params }, policies);
      expect(target).toEqual({
        renewal: undefined,
        requireSelection: true,
        expiredPolicyId: expired.id,
      });

      rerender(
        <AssetRecords
          {...props}
          policies={policies}
          renewal={target?.renewal}
          quoteLinks={{ ...quoteLinks, ...target }}
          quotes={{ ...selectable, ...ok({ ...comparison, coverageOverlap: true as const }) }}
        />,
      );
      expect(screen.getByRole<HTMLAnchorElement>('link', { name }).href).not.toBe(url.href);
      const section = within(screen.getByRole('region', { name: title }));
      expect(section.getByRole('alert')).toHaveTextContent(/هم‌پوشانی دارد/);
      expect(section.getAllByText(difference)).toHaveLength(1);
      expect(section.getByText('برابر است')).toBeInTheDocument();
      expect(section.getByText('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
      expect(section.getByRole('radio')).not.toBeChecked();
      expect(section.queryByRole('button')).toBeNull();
    });

    it.each([
      { coverage: 'COMPREHENSIVE' as const },
      { status: 'CANCELLED' as const },
      { renewalUnavailableReason: undefined },
      { validTo: renewal.validTo },
    ])('withholds the link for an ineligible record (%o)', (override) => {
      render(<AssetRecords {...props} policies={ok([{ ...expired, ...override }])} />);
      expect(screen.queryByRole('link', { name })).toBeNull();
    });

    it.each([
      { quoteLinks: undefined, quotes: undefined },
      { quotes: { kind: 'FORBIDDEN' as const } },
      { quotes: { kind: 'NOT_FOUND' as const } },
    ])('withholds the link without comparison access (%o)', (access) => {
      render(<AssetRecords {...props} {...access} />);
      expect(screen.queryByRole('link', { name })).toBeNull();
      expect(screen.queryByRole('region', { name: title })).toBeNull();
    });
  });

  it('shows exact opposing differences alongside the overlap warning and sample disclosure', async () => {
    const { container } = render(
      <AssetRecords
        {...renewalProps}
        policies={ok([])}
        renewal={undefined}
        quotes={{
          ...ok({ ...bothAvailable, coverageOverlap: true as const }),
          review: { ...selectable.review, tokens: { sampleA: 'first', sampleB: 'second' } },
        }}
      />,
    );
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.getByRole('heading', { name: differences })).toBeInTheDocument();
    expect(
      section.getByText('نمونهٔ الف ۱ ریال بیشتر از نمونهٔ ب است.').parentElement,
    ).toHaveTextContent(/^حق بیمه/);
    expect(
      section.getByText('نمونهٔ الف ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال کمتر از نمونهٔ ب است.')
        .parentElement,
    ).toHaveTextContent(/^فرانشیز/);
    expect(
      section.getByText(
        /همهٔ نام‌ها و مبالغ نمونه‌اند.*استعلام واقعی، صدور، تمدید و پرداخت انجام نمی‌شود/,
      ),
    ).toBeInTheDocument();
    expect(section.getByText(/بیمهٔ فعال شخص ثالث این دارایی هم‌پوشانی دارد/)).toBeInTheDocument();
    expect(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' })).toBeEnabled();
    expect(section.getByText(/هیچ پرداختی انجام نمی‌شود.*پوششی ایجاد نمی‌شود/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  const overlapping = { ...renewal, validTo: '2027-01-11T00:00:00.001Z' };
  const overlapProps = {
    ...renewalProps,
    renewal: undefined,
    policies: ok([overlapping]),
    quotes: ok({ ...comparison, coverageOverlap: true as const }),
  };

  it('shows the proposed half-open period and clips each hour of overlap in Tehran time', () => {
    const first = { ...overlapping, validTo: '2027-01-11T01:00:00Z' };
    const last = {
      ...overlapping,
      id: 'INS-LAST',
      policyNumber: 'POL-LAST',
      validFrom: '2028-01-10T23:00:00Z',
      validTo: '2028-01-12T00:00:00Z',
      renewalEligible: false,
    };
    render(<AssetRecords {...overlapProps} policies={ok([first, last])} />);
    const section = within(screen.getByRole('region', { name: title }));
    const proposed = section.getByText('دورهٔ پوشش پیشنهادی نمونه').nextElementSibling!;
    expect(proposed.closest('dl')).toHaveAttribute('dir', 'rtl');
    expect(Array.from(proposed.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
      new Date(comparison.window.validFrom).toISOString(),
      new Date(comparison.window.validTo).toISOString(),
    ]);
    expect(proposed).toHaveTextContent(/از .*۰۳:۳۰ تا پیش از .*۰۳:۳۰ به وقت تهران/);
    const warning = within(section.getByRole('alert'));
    for (const [policy, start, end] of [
      [first, comparison.window.validFrom, first.validTo],
      [last, last.validFrom, comparison.window.validTo],
    ] as const) {
      const item = warning.getByText(policy.policyNumber).closest('li')!;
      const overlap = within(item).getByText('بازهٔ هم‌پوشانی').nextElementSibling!;
      expect(overlap).toHaveTextContent(
        `از ${formatJalaliDateTime(start)} تا پیش از ${formatJalaliDateTime(end)} به وقت تهران`,
      );
      expect(overlap).toHaveTextContent('۱ ساعت');
      expect(item).toHaveTextContent(formatJalaliDateTime(policy.validFrom));
      expect(item).toHaveTextContent(formatJalaliDateTime(policy.validTo));
    }
    expect(section.queryByRole('button')).toBeNull();
  });

  it('lists only overlapping active third-party periods and pins the eligible renewal', async () => {
    const future = {
      ...overlapping,
      id: 'INS_01J00000000000000000000001',
      policyNumber: 'POL-FUTURE',
      validFrom: '2028-01-10T23:59:59.999Z',
      validTo: '2028-02-01T00:00:00Z',
      renewalEligible: false,
    };
    const { container } = render(
      <AssetRecords
        {...overlapProps}
        policies={ok([
          overlapping,
          future,
          {
            ...overlapping,
            id: 'before',
            policyNumber: 'BEFORE',
            validTo: comparison.window.validFrom,
          },
          { ...future, id: 'after', policyNumber: 'AFTER', validFrom: comparison.window.validTo },
          { ...overlapping, id: 'cancelled', policyNumber: 'CANCELLED', status: 'CANCELLED' },
          { ...overlapping, id: 'expired', policyNumber: 'EXPIRED', status: 'EXPIRED' },
          policy({ policyNumber: 'OTHER-COVERAGE' }),
        ])}
      />,
    );
    const warning = within(screen.getByRole('alert'));
    expect(warning.getAllByRole('listitem')).toHaveLength(2);
    expect(warning.getByText(overlapping.policyNumber)).toBeVisible();
    const [first, last] = warning.getAllByRole('listitem');
    expect(within(first!).getByText('بازهٔ هم‌پوشانی').nextElementSibling).toHaveTextContent(
      /۰۳:۳۰ تا پیش از .*۰۳:۳۰:۰۰٫۰۰۱/,
    );
    expect(warning.getByText(future.policyNumber)).toBeVisible();
    expect(within(last!).getByText('بازهٔ هم‌پوشانی').nextElementSibling).toHaveTextContent(
      /۰۳:۲۹:۵۹٫۹۹۹ تا پیش از .*۰۳:۳۰/,
    );
    expect(warning.getByRole('link')).toHaveAttribute(
      'href',
      `/assets/AST-TEST?renewalPolicyId=${overlapping.id}&ctx=pinned#insurance-quotes`,
    );
    expect(warning.queryByText(/ریال/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    { kind: 'FORBIDDEN' },
    { kind: 'NOT_FOUND' },
    { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' },
    { kind: 'MALFORMED', correlationId: 'test' },
    ok([renewal]),
  ] as const)('keeps the warning without matching visible policies (%s)', (policies) => {
    render(<AssetRecords {...overlapProps} policies={policies} />);
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.getByRole('alert')).toHaveTextContent(/هم‌پوشانی دارد/);
    expect(section.getByRole('alert').querySelector('time, li')).toBeNull();
    expect(section.queryByText(overlapping.insurerName)).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
    expect(section.queryByText(renewal.policyNumber)).toBeNull();
    expect(section.queryByRole('link')).toBeNull();
  });

  it.each([false, undefined])(
    'requires explicit eligibility for overlapping records (%s)',
    (renewalEligible) => {
      render(
        <AssetRecords {...overlapProps} policies={ok([{ ...overlapping, renewalEligible }])} />,
      );
      expect(within(screen.getByRole('alert')).getByText(overlapping.policyNumber)).toBeVisible();
      expect(screen.queryByRole('link')).toBeNull();
    },
  );

  it('does not infer an overlap or grant renewal access from dates alone', () => {
    const { rerender } = render(<AssetRecords {...overlapProps} quotes={ok(comparison)} />);
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.queryByRole('alert')).toBeNull();
    expect(section.queryByText(overlapping.policyNumber)).toBeNull();
    rerender(<AssetRecords {...overlapProps} quoteLinks={undefined} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/هم‌پوشانی دارد/);
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<AssetRecords {...overlapProps} quotes={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByRole('region', { name: title })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('compares both exact premiums but submits only the simulation-capable offer', async () => {
    const action = jest
      .mocked(submitInsuranceReview)
      .mockClear()
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    const saleCapabilities = { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' } as const;
    render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([])}
        now={NOW}
        quoteLinks={{ ...quoteLinks, requireSelection: true }}
        quotes={{
          ...ok({ ...bothAvailable, saleCapabilities }),
          review: { ...selectable.review, tokens: { sampleB: 'second' } },
        }}
      />,
    );
    const section = within(screen.getByRole('region', { name: title }));
    const first = section.getByText(/فقط برای مقایسه\. امکان شبیه‌سازی/).closest('li');
    expect(first).toHaveTextContent('بیمه‌گر نمونهٔ الف');
    expect(first).toHaveTextContent('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال');
    expect(
      section.getByRole('heading', { name: 'بیمه‌گر نمونهٔ ب' }).closest('li'),
    ).toHaveTextContent('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال');
    expect(section.getByText(differences)).toBeVisible();
    expect(section.getAllByRole('radio')).toHaveLength(1);
    expect(section.queryByRole('radio', { checked: true })).toBeNull();
    expect(section.queryByRole('button', { name: /بررسی پیشنهاد/ })).toBeNull();
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' }));
    expect(await section.findByText(/بررسی این پیشنهاد در دسترس نیست/)).toBeVisible();
    expect(action).toHaveBeenCalledTimes(1);
    const [, , , form] = action.mock.calls[0]!;
    expect(form.getAll(BASELINE_FIELD)).toEqual(['second']);
    expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
  });

  it('compares each amount independently when one or both are tied', () => {
    const { sampleA, sampleB } = bothAvailable.offers;
    const view = (deductibleMinor: string) => (
      <AssetRecords
        policies={ok([])}
        inspections={ok([])}
        now={NOW}
        quotes={ok({
          ...comparison,
          offers: {
            sampleA,
            sampleB: { ...sampleB, premiumMinor: sampleA.premiumMinor, deductibleMinor },
          },
        })}
      />
    );
    const { rerender } = render(view('35000'));
    expect(screen.getByText('هر دو نمونه برابرند.').parentElement).toHaveTextContent(/^حق بیمه/);
    expect(
      screen.getByText('نمونهٔ الف ۳۵٬۰۰۰ ریال کمتر از نمونهٔ ب است.').parentElement,
    ).toHaveTextContent(/^فرانشیز/);
    rerender(view('0'));
    expect(screen.getAllByText('هر دو نمونه برابرند.')).toHaveLength(2);
    expect(screen.queryByText(/کمتر از نمونه/)).toBeNull();
  });

  it.each([
    [comparison.offers.sampleB, bothAvailable.offers.sampleB],
    [comparison.offers.sampleA, comparison.offers.sampleB],
    [comparison.offers.sampleB, comparison.offers.sampleB],
  ] as const)('drops differences when an offer becomes unavailable (%#)', (sampleA, sampleB) => {
    const props = { policies: ok([]), inspections: ok([]), now: NOW };
    const { rerender } = render(<AssetRecords {...props} quotes={ok(bothAvailable)} />);
    expect(screen.getByText(differences)).toBeInTheDocument();
    rerender(
      <AssetRecords {...props} quotes={ok({ ...comparison, offers: { sampleA, sampleB } })} />,
    );
    expect(screen.queryByText(differences)).toBeNull();
    expect(screen.queryByText(/از نمونهٔ ب است|هر دو نمونه برابرند/)).toBeNull();
    expect(screen.getAllByText('پیشنهاد در دسترس نیست.').length).toBeGreaterThan(0);
  });

  it.each([null, renewal.id])(
    'follows a verified receipt to independent policy records and clears them on offer change (policy %s)',
    async (renewalPolicyId) => {
      const localPeriod = {
        kind: 'FORM_DATES',
        validFrom: '2027-01-10T20:30:00.000Z',
        validTo: '2028-01-10T20:30:00.000Z',
      } as const;
      const read = jest
        .mocked(submitReceiptPolicies)
        .mockReset()
        .mockResolvedValueOnce({
          kind: 'POLICIES',
          historyHref: '/assets/current?ctx=buyer#policies',
          policies: [
            {
              insurerName: 'بیمهٔ نخست',
              policyNumber: 'NEW-15',
              period: { kind: 'EXACT' },
              href: '/assets/current?ctx=buyer&policyFocus=policy-abc#policy-abc',
              status: 'ACTIVE',
              issuance: 'ISSUED',
              verificationRefresh: {
                assetId: quoteLinks.assetId,
                policyId: 'INS-NEW',
                token: 'signed-match',
                csrfToken: selectable.review.csrfToken,
              },
            },
            {
              insurerName: 'بیمهٔ دوم',
              policyNumber: 'NEW-16',
              period: localPeriod,
              href: '/assets/current?ctx=buyer&policyFocus=policy-def#policy-def',
              status: 'CANCELLED',
              issuance: 'REVOKED',
            },
          ],
        });
      const terms = {
        sample: 'sampleA',
        window: bothAvailable.window,
        offer: bothAvailable.offers.sampleA,
      } as const;
      const action = jest
        .mocked(submitInsuranceReview)
        .mockClear()
        .mockResolvedValueOnce({
          kind: 'REVIEWED',
          ...terms,
          confirmation: 'signed-confirmation',
          recoveryReference: 'direct-status',
        })
        .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
      const review = {
        ...selectable.review,
        recoveryKey: renewalPolicyId ? 'direct-renewal' : 'direct-sale',
        renewalPolicyId,
        tokens: { sampleA: 'selection', sampleB: 'second-selection' },
        ...(renewalPolicyId && {
          preview: { current: renewal, window: bothAvailable.window, offers: bothAvailable.offers },
        }),
      };
      render(
        <AssetRecords
          {...renewalProps}
          renewal={renewalPolicyId ? renewal : undefined}
          quoteLinks={{ ...quoteLinks, requireSelection: true }}
          quotes={{ ...ok(bothAvailable), review }}
        />,
      );
      const section = within(
        screen.getByRole('region', { name: renewalPolicyId ? 'مقایسهٔ آزمایشی تمدید' : title }),
      );
      fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' }));
      fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }));
      const confirm = await section.findByRole('button', { name: /تأیید شبیه‌سازی/ });
      const lookup = { name: 'بررسی سوابق و مدرک صدور' };
      expect(section.queryByRole('button', lookup)).toBeNull();
      fireEvent.click(confirm);
      expect(
        await section.findByRole('heading', { name: 'رسید شبیه‌سازی بیمه‌گر نمونهٔ الف' }),
      ).toBeVisible();
      const button = section.getByRole('button', lookup);
      expect(section.getAllByRole('button')).toEqual([button]);
      expect(read).not.toHaveBeenCalled();
      fireEvent.click(button);
      const first = await section.findByRole('link', { name: /NEW-15/ });
      expect(first).toHaveAttribute(
        'href',
        '/assets/current?ctx=buyer&policyFocus=policy-abc#policy-abc',
      );
      expect(first.closest('li')).toHaveTextContent(
        'مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند.',
      );
      expect(first.closest('li')).toHaveTextContent('زمان شروع و پایان با رسید یکسان است.');
      const second = section.getByRole('link', { name: /NEW-16/ });
      expect(second).toHaveAttribute(
        'href',
        '/assets/current?ctx=buyer&policyFocus=policy-def#policy-def',
      );
      expect(second.closest('li')).toHaveTextContent('لغوشده');
      expect(second.closest('li')).toHaveTextContent('ساعت‌ها با رسید فرق دارند');
      expect(second.closest('li')).toHaveTextContent(
        `از ${formatJalaliDateTime(localPeriod.validFrom)} تا ${formatJalaliDateTime(localPeriod.validTo)} به وقت تهران`,
      );
      expect(second.closest('li')).toHaveTextContent(
        'طبق مدرک آفلاین، صدور این بیمه‌نامه لغو شده است.',
      );
      expect(section.getByText(/اعتبار فعلی پوشش را ثابت نمی‌کند/)).toBeVisible();
      expect(section.getByText(/هیچ پرداختی انجام نشد/)).toBeVisible();
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(
        review.assetId,
        renewalPolicyId,
        'verified-lookup',
        expect.any(FormData),
      );
      expect(Array.from(read.mock.calls[0]![3].entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
      ]);
      const verify = jest
        .mocked(submitPolicyVerification)
        .mockReset()
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      const matched = within(first.closest('li')!);
      fireEvent.click(matched.getByRole('button', { name: /بررسی دوبارهٔ صدور بیمه‌نامهٔ/ }));
      clickReceiptReturn(await matched.findByRole('link', { name: returnToDossier }));
      expect(first.closest('li')).not.toHaveTextContent(
        'مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند.',
      );
      expect(matched.queryByRole('button')).toBeNull();
      expect(verify).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(2);
      fireEvent.click(section.getByRole('radio', { checked: false }));
      expect(section.queryByText(/^رسید شبیه‌سازی|حق بیمهٔ نمونه|فرانشیز نمونه/)).toBeNull();
      expect(section.queryByRole('button', lookup)).toBeNull();
      expect(section.queryByRole('link', { name: /NEW-15|NEW-16/ })).toBeNull();
      expect(action).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['SIMULATED', 'sampleA', 'بیمه‌گر نمونهٔ الف'],
    ['SIMULATED', 'sampleB', 'بیمه‌گر نمونهٔ ب'],
    ['UNVERIFIED', 'sampleA', 'بیمه‌گر نمونهٔ الف'],
  ] as const)(
    'shows only verified terms for %s on %s after checking the original simulation',
    async (kind, sample, label) => {
      const confirmation = 'signed-confirmation';
      const recoveryReference = 'sale-status';
      const terms = { sample, window: bothAvailable.window, offer: bothAvailable.offers[sample] };
      const action = jest
        .mocked(submitInsuranceReview)
        .mockClear()
        .mockResolvedValueOnce({
          kind: 'REVIEWED',
          ...terms,
          confirmation,
          recoveryReference,
        })
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation })
        .mockResolvedValueOnce(
          kind === 'SIMULATED'
            ? { kind, policyLookup: 'verified-lookup', ...terms }
            : { kind, confirmation },
        );
      const review = {
        ...selectable.review,
        recoveryKey: `sale-${kind}-${sample}`,
        tokens: { sampleA: 'selection', sampleB: 'second-selection' },
      };
      render(
        <AssetRecords
          {...renewalProps}
          renewal={undefined}
          quoteLinks={{ ...quoteLinks, requireSelection: true }}
          quotes={{ ...ok(bothAvailable), review }}
        />,
      );
      const section = within(screen.getByRole('region', { name: title }));
      fireEvent.click(section.getByRole('radio', { name: label }));
      fireEvent.click(section.getByRole('button', { name: `بررسی پیشنهاد ${label}` }));
      const confirm = await section.findByRole('button', { name: 'تأیید شبیه‌سازی پیشنهاد' });
      expect(section.getByText(/این تأیید فقط برای شبیه‌سازی است/)).toBeInTheDocument();
      expect(action).toHaveBeenCalledTimes(1);
      fireEvent.click(confirm);
      const retry = await section.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' });
      expect(section.getByText(/درخواست شبیه‌سازی دوباره ارسال نمی‌شود/)).toBeVisible();
      expect(section.queryByText(/رسید شبیه‌سازی|حق بیمهٔ نمونه/)).toBeNull();
      fireEvent.click(retry);
      const disclaimer = 'هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.';
      if (kind === 'SIMULATED') {
        const heading = await section.findByRole('heading', { name: `رسید شبیه‌سازی ${label}` });
        expect(heading).toBeVisible();
        const receipt = within(heading.parentElement!);
        expect(receipt.getAllByRole('button')).toEqual([
          receipt.getByRole('button', { name: 'بررسی سوابق و مدرک صدور' }),
        ]);
        expect(section.getByText(disclaimer)).toBeVisible();
        expect(section.getByText(/پوشش پیشنهادی .*شخص ثالث/)).toBeVisible();
        expect(receipt.getByText(formatJalaliDateTime(terms.window.validFrom))).toBeVisible();
        expect(receipt.getByText(formatJalaliDateTime(terms.window.validTo))).toBeVisible();
        expect(
          section.getByText(`حق بیمهٔ نمونه ${formatMoney(terms.offer.premiumMinor)}`),
        ).toBeVisible();
        expect(
          section.getByText(`فرانشیز نمونه ${formatMoney(terms.offer.deductibleMinor)}`),
        ).toBeVisible();
      } else {
        expect(await section.findByText(`پاسخ شبیه‌ساز تأیید نشد. ${disclaimer}`)).toBeVisible();
        expect(section.queryByText(/رسید شبیه‌سازی|حق بیمهٔ نمونه|فرانشیز نمونه/)).toBeNull();
      }
      if (kind === 'UNVERIFIED') {
        expect(section.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toBeVisible();
      } else {
        const back = section.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' });
        expect(section.getAllByRole('button')).toEqual([
          section.getByRole('button', { name: 'بررسی سوابق و مدرک صدور' }),
          back,
        ]);
        fireEvent.click(back);
        const other = sample === 'sampleA' ? 'بیمه‌گر نمونهٔ ب' : 'بیمه‌گر نمونهٔ الف';
        fireEvent.click(section.getByRole('radio', { checked: false, name: other }));
        expect(section.queryByText(/^رسید شبیه‌سازی|حق بیمهٔ نمونه|فرانشیز نمونه/)).toBeNull();
        expect(section.getByRole('button', { name: /نمایش آخرین رسید شبیه‌سازی/ })).toBeVisible();
      }
      expect(action).toHaveBeenCalledTimes(3);
      for (const [index, [assetId, renewalId, , form]] of action.mock.calls.slice(1).entries()) {
        expect(assetId).toBe(quoteLinks.assetId);
        expect(renewalId).toBeNull();
        expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
        expect(form.getAll(SUBMISSION_FIELD)).toEqual(index === 0 ? [confirmation] : []);
        expect(form.getAll(NEW_SALE_STATUS_FIELD)).toEqual(index === 1 ? [recoveryReference] : []);
        expect(form.has(BASELINE_FIELD)).toBe(false);
      }
    },
  );

  it('keeps the failed quote visible and removes individual review when the survivor becomes comparison-only', () => {
    const bound = {
      ...selectable.review,
      recoveryKey: 'individual-sale',
      selections: { sampleA: 'a'.repeat(43) },
    };
    const props = { ...renewalProps, renewal: undefined };
    const { rerender } = render(
      <AssetRecords {...props} quotes={{ ...selectable, review: bound }} />,
    );
    const choice = { name: 'بیمه‌گر نمونهٔ الف' };
    const submission = { name: /بررسی پیشنهاد بیمه‌گر|تأیید شبیه‌سازی/ };
    expect(screen.getByText('پیشنهاد در دسترس نیست.')).toBeVisible();
    expect(screen.getByRole('radio', choice)).not.toBeChecked();
    expect(screen.queryByRole('button', submission)).toBeNull();
    fireEvent.click(screen.getByRole('radio', choice));
    expect(screen.getByRole('button', submission)).toBeEnabled();
    rerender(
      <AssetRecords
        {...props}
        quotes={{
          ...ok({
            ...comparison,
            saleCapabilities: {
              sampleA: 'COMPARISON_ONLY' as const,
              sampleB: 'SIMULATION' as const,
            },
          }),
          review: { ...selectable.review, recoveryKey: 'individual-sale', tokens: {} },
        }}
      />,
    );
    expect(screen.getByText(/فقط برای مقایسه. امکان شبیه‌سازی/)).toBeVisible();
    expect(screen.getByText('پیشنهاد در دسترس نیست.')).toBeVisible();
    expect(screen.queryByRole('radio', choice)).toBeNull();
    expect(screen.queryByRole('button', submission)).toBeNull();
  });

  it('submits only an available selection, shows exact simulated terms and clears a stale review', async () => {
    const action = jest.mocked(submitInsuranceReview);
    const comparisonHref = '/assets/AST-TEST?recompare=fresh&ctx=pinned#insurance-quotes';
    action
      .mockClear()
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        confirmation: 'signed-confirmation',
        recoveryReference: 'changed-status',
        sample: 'sampleA',
        window: comparison.window,
        offer: comparison.offers.sampleA,
      })
      .mockResolvedValueOnce({ kind: 'CHANGED', comparisonHref });
    const { container, rerender } = render(
      <AssetRecords
        {...renewalProps}
        renewal={undefined}
        quotes={{ ...selectable, review: { ...selectable.review, recoveryKey: 'changed-sale' } }}
      />,
    );
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.queryByText(/هم‌پوشانی دارد/)).toBeNull();
    expect(section.getByText(/هیچ پرداختی انجام نمی‌شود.*پوششی ایجاد نمی‌شود/)).toBeInTheDocument();
    expect(section.queryByText(/شرایط آزمایشی/)).toBeNull();
    const button = section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' });
    expect(section.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(button);
    const heading = await section.findByText('شرایط آزمایشی بیمه‌گر نمونهٔ الف');
    const terms = within(heading.parentElement!);
    const [assetId, renewalPolicyId, , form] = action.mock.calls.at(-1)!;
    expect(assetId).toBe(quoteLinks.assetId);
    expect(renewalPolicyId).toBeNull();
    expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
    expect(form.getAll(BASELINE_FIELD)).toEqual(['selection']);
    expect(section.getByText('حق بیمهٔ نمونه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
    expect(section.getByText('فرانشیز نمونه ۰ ریال')).toBeInTheDocument();
    expect(terms.getByText(formatJalaliDateTime(comparison.window.validFrom))).toBeInTheDocument();
    expect(terms.getByText(formatJalaliDateTime(comparison.window.validTo))).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(section.getByRole('button', { name: 'تأیید شبیه‌سازی پیشنهاد' }));
    expect(await section.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeInTheDocument();
    expect(section.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
    expect(section.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ بیمه' })).toHaveAttribute(
      'href',
      comparisonHref,
    );
    rerender(
      <AssetRecords
        {...renewalProps}
        renewal={undefined}
        quotes={selectable}
        quoteLinks={{ ...quoteLinks, requireSelection: true }}
      />,
    );
    expect(section.queryByRole('button')).toBeNull();
    expect(section.getByRole('radio')).not.toBeChecked();
    fireEvent.click(section.getByRole('radio'));
    expect(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' })).toBeEnabled();
    expect(section.queryByText(/شرایط آزمایشی/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['35001', '۳۵٬۰۰۱ ریال', '۱ ریال افزایش'],
    ['35000', '۳۵٬۰۰۰ ریال', 'بدون تغییر'],
  ])(
    'shows exact new-sale differences and requires fresh review (deductible %s)',
    async (deductibleMinor, amount, difference) => {
      const comparisonHref = '/assets/AST-TEST?recompare=fresh&ctx=pinned#insurance-quotes';
      const action = jest
        .mocked(submitInsuranceReview)
        .mockClear()
        .mockResolvedValueOnce({
          kind: 'CHANGED',
          comparisonHref,
          repricing: {
            sample: 'sampleA',
            original: { premiumMinor: '9223372036854775807', deductibleMinor: '35000' },
            fresh: { premiumMinor: '9223372036854775806', deductibleMinor },
          },
        });
      const quotes = {
        ...selectable,
        data: {
          ...comparison,
          offers: {
            ...comparison.offers,
            sampleA: { ...comparison.offers.sampleA, deductibleMinor: '35000' },
          },
        },
      };
      const { rerender } = render(
        <AssetRecords {...renewalProps} renewal={undefined} quotes={quotes} />,
      );
      const section = within(screen.getByRole('region', { name: title }));
      fireEvent.click(section.getByRole('button'));
      const name = 'تغییر مبالغ پیشنهادی بیمه‌گر نمونهٔ الف در همان دورهٔ پوشش';
      const table = within(await section.findByRole('table', { name }));
      const cells = (label: RegExp) =>
        within(table.getByRole('row', { name: label }))
          .getAllByRole('cell')
          .map((cell) => cell.textContent);
      expect(cells(/^حق بیمه/)).toEqual([
        '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال',
        '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال',
        '۱ ریال کاهش',
      ]);
      expect(cells(/^فرانشیز/)).toEqual(['۳۵٬۰۰۰ ریال', amount, difference]);
      expect(section.queryByText(/شرایط آزمایشی/)).toBeNull();
      expect(section.queryByRole('button')).toBeNull();
      expect(section.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ بیمه' })).toHaveAttribute(
        'href',
        comparisonHref,
      );
      rerender(
        <AssetRecords
          {...renewalProps}
          renewal={undefined}
          quotes={quotes}
          quoteLinks={{ ...quoteLinks, requireSelection: true }}
        />,
      );
      expect(section.queryByRole('table', { name })).toBeNull();
      expect(section.queryByRole('button')).toBeNull();
      fireEvent.click(section.getByRole('radio'));
      expect(section.getByRole('button')).toBeEnabled();
      expect(action).toHaveBeenCalledTimes(1);
    },
  );

  it('offers no retry link or stale form after an unverified review', async () => {
    jest.mocked(submitInsuranceReview).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
    render(<AssetRecords {...renewalProps} renewal={undefined} quotes={selectable} />);
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.getByRole('link', retryProviders)).toBeVisible();
    fireEvent.click(section.getByRole('button'));
    expect(await section.findByText(/بررسی این پیشنهاد در دسترس نیست/)).toBeInTheDocument();
    expect(section.queryByRole('link')).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
  });

  it('reviews only the pinned renewal, displaying the exact rial amount and both Tehran dates', async () => {
    const action = jest.mocked(submitInsuranceReview);
    action.mockClear().mockResolvedValueOnce({
      kind: 'REVIEWED',
      sample: 'sampleA',
      window: comparison.window,
      offer: comparison.offers.sampleA,
    });
    const review = {
      ...selectable.review,
      renewalPolicyId: renewal.id,
      preview: { current: renewal, window: comparison.window, offers: comparison.offers },
    };
    const { container } = render(
      <AssetRecords {...renewalProps} quotes={{ ...selectable, review }} />,
    );
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    expect(section.getByText('بررسی آزمایشی تمدید بیمه‌نامه')).toBeInTheDocument();
    expect(section.getByText(/صادر یا تمدید نمی‌شود و پوششی ایجاد نمی‌شود/)).toBeInTheDocument();
    const table = within(section.getByRole('table'));
    expect(table.getByRole('columnheader', { name: 'بیمه‌نامهٔ فعلی' })).toBeInTheDocument();
    expect(table.getByRole('columnheader', { name: 'بیمه‌گر نمونهٔ الف' })).toBeInTheDocument();
    for (const period of [renewal, comparison.window]) {
      expect(table.getByText(formatJalaliDateTime(period.validFrom))).toBeInTheDocument();
      expect(table.getByText(formatJalaliDateTime(period.validTo))).toBeInTheDocument();
    }
    expect(table.getByText('۱۲۰٬۰۰۰٬۰۰۰ ریال')).toBeInTheDocument();
    expect(table.getByText('۵٬۰۰۰٬۰۰۰٬۰۰۰ ریال')).toBeInTheDocument();
    expect(table.getByText('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
    expect(table.getByText('۰ ریال')).toBeInTheDocument();
    expect(section.getByRole('status', premiumStatus)).toHaveTextContent(
      'حق بیمهٔ پیشنهادی ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۷۳۴٬۷۷۵٬۸۰۷ ریال بیشتر از حق بیمهٔ فعلی است.',
    );
    expect(section.getByText(/مدت وقفه ۲۱۰ دقیقه/)).toBeInTheDocument();
    expect(section.queryByRole('radio')).toBeNull();
    const reviewButton = section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' });
    expect(
      section.getAllByRole('button').filter((control) => control.getAttribute('type') === 'submit'),
    ).toEqual([reviewButton]);
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(reviewButton);
    const heading = await section.findByText('شرایط آزمایشی بیمه‌گر نمونهٔ الف');
    const terms = within(heading.parentElement!);
    expect(terms.getByText('حق بیمهٔ نمونه ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
    expect(terms.getByText(formatJalaliDateTime(comparison.window.validFrom))).toBeInTheDocument();
    expect(terms.getByText(formatJalaliDateTime(comparison.window.validTo))).toBeInTheDocument();
    const [assetId, policyId, , form] = action.mock.calls.at(-1)!;
    expect([assetId, policyId]).toEqual([quoteLinks.assetId, renewal.id]);
    expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
    expect(form.getAll(BASELINE_FIELD)).toEqual(['selection']);
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    ['1', 'حق بیمهٔ پیشنهادی ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۵ ریال کمتر از حق بیمهٔ فعلی است.'],
    ['9223372036854775806', 'حق بیمهٔ پیشنهادی با حق بیمهٔ فعلی برابر است.'],
  ] as const)(
    'compares the selected renewal premium of %s rials without submitting',
    (premiumMinor, expected) => {
      const action = jest.mocked(submitInsuranceReview).mockClear();
      const current = { ...renewal, premiumMinor: '9223372036854775806' };
      const offers = {
        ...bothAvailable.offers,
        sampleB: { ...bothAvailable.offers.sampleB, premiumMinor },
      };
      const review = {
        ...selectable.review,
        renewalPolicyId: current.id,
        tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
        preview: { current, window: comparison.window, offers },
      };
      render(
        <AssetRecords
          {...renewalProps}
          policies={ok([current])}
          renewal={current}
          quotes={{ ...ok({ ...comparison, offers }), review }}
          quoteLinks={{ ...quoteLinks, requireSelection: true }}
        />,
      );
      const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
      expect(section.queryByRole('status', premiumStatus)).toBeNull();
      const selectA = () =>
        fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' }));
      const increase = 'حق بیمهٔ پیشنهادی ۱ ریال بیشتر از حق بیمهٔ فعلی است.';
      selectA();
      expect(section.getByRole('status', premiumStatus)).toHaveTextContent(increase);
      fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
      expect(section.getByRole('status', premiumStatus)).toHaveTextContent(expected);
      expect(section.getByText(/یکسان بودن پوشش‌ها را نشان نمی‌دهد/)).toBeInTheDocument();
      expect(section.getByText(/صادر یا تمدید نمی‌شود/)).toBeInTheDocument();
      selectA();
      expect(section.getByRole('status', premiumStatus)).toHaveTextContent(increase);
      expect(action).not.toHaveBeenCalled();
    },
  );

  it('keeps tied renewal offers distinct from the selected offer’s change against the policy', () => {
    const action = jest.mocked(submitInsuranceReview).mockClear();
    const offer = {
      ...comparison.offers.sampleA,
      premiumMinor: '120000001',
      deductibleMinor: '35000',
    };
    const offers = { sampleA: offer, sampleB: { ...offer } };
    const review = {
      ...selectable.review,
      renewalPolicyId: renewal.id,
      tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
      preview: { current: renewal, window: comparison.window, offers },
    };
    render(
      <AssetRecords
        {...renewalProps}
        quotes={{ ...ok({ ...comparison, offers }), review }}
        quoteLinks={{ ...quoteLinks, requireSelection: true }}
      />,
    );
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    const ties = section.getAllByText('هر دو نمونه برابرند.');
    expect(ties.map((tie) => tie.parentElement?.querySelector('dt')?.textContent)).toEqual([
      'حق بیمه',
      'فرانشیز',
    ]);
    expect(section.queryByRole('table')).toBeNull();
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    expect(section.getByRole('status', premiumStatus)).toHaveTextContent(
      'حق بیمهٔ پیشنهادی ۱ ریال بیشتر از حق بیمهٔ فعلی است.',
    );
    expect(section.getAllByText('هر دو نمونه برابرند.')).toHaveLength(2);
    expect(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' })).toBeEnabled();
    expect(action).not.toHaveBeenCalled();
  });

  it('compares the selected renewal fixture to its refresh and requires a new selection', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const comparisonHref = `/assets/AST-TEST?renewalPolicyId=${renewal.id}&recompare=fresh&ctx=pinned#insurance-quotes`;
      const { window, offers } = bothAvailable;
      const { premiumMinor, deductibleMinor } = offers.sampleB;
      const action = jest
        .mocked(submitInsuranceReview)
        .mockReset()
        .mockResolvedValueOnce({
          kind: 'CHANGED',
          comparisonHref,
          repricing: {
            sample: 'sampleB',
            original: { premiumMinor, deductibleMinor },
            fresh: { premiumMinor: '9223372036854775807', deductibleMinor: '9223372036854775806' },
          },
        });
      const review = {
        ...selectable.review,
        renewalPolicyId: renewal.id,
        tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
        preview: { current: renewal, window, offers },
      };
      const quotes = { ...ok(bothAvailable), review };
      const { rerender } = render(<AssetRecords {...renewalProps} quotes={quotes} />);
      const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
      const sampleB = { name: 'بیمه‌گر نمونهٔ ب' };
      fireEvent.click(section.getByRole('radio', sampleB));
      fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' }));
      const name = 'تغییر مبالغ پیشنهادی بیمه‌گر نمونهٔ ب در همان دورهٔ پوشش';
      const table = within(await section.findByRole('table', { name }));
      const high = '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال';
      const low = '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال';
      expect(table.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
        low,
        high,
        '۱ ریال افزایش',
        high,
        low,
        '۱ ریال کاهش',
      ]);
      expect(section.queryByRole('status', premiumStatus)).toBeNull();
      expect(section.queryByRole('button')).toBeNull();
      expect(section.queryByRole('radio')).toBeNull();
      expect(section.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ تمدید' })).toHaveAttribute(
        'href',
        comparisonHref,
      );
      rerender(
        <AssetRecords
          {...renewalProps}
          quotes={quotes}
          quoteLinks={{ ...quoteLinks, requireSelection: true }}
        />,
      );
      expect(section.queryByRole('table')).toBeNull();
      for (const control of section.getAllByRole('button'))
        expect(control).toHaveAttribute('type', 'button');
      fireEvent.click(section.getByRole('radio', sampleB));
      expect(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' })).toBeEnabled();
      expect(action).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('saved renewal receipts in policy history', () => {
    const first = { ...renewal, historyAnchor: 'policy-renewal-a', renewalRecoveryKey: 'scope-a' };
    const second = {
      ...renewal,
      id: 'INS_01J00000000000000000000001',
      policyNumber: 'POL-1405-78',
      historyAnchor: 'policy-renewal-b',
      renewalRecoveryKey: 'scope-b',
    };
    const review = {
      assetId: quoteLinks.assetId,
      csrfToken: 'csrf',
      tokens: {},
      renewalPolicyId: null,
      recoveryKey: 'new-sale',
    };
    const home = {
      ...renewalProps,
      renewal: undefined,
      policies: ok([first, second]),
      quotes: { ...ok(comparison), review },
    };
    const action = jest.mocked(submitInsuranceReview);
    const slot = 'rasta:insurance:scope-a';
    const saved = slot + ':receipt';
    const otherSaved = 'rasta:insurance:scope-b:receipt';
    const receipt = /نمایش رسید شبیه‌سازی تمدید/;
    const compareAgain = { name: 'مقایسهٔ تازهٔ پیشنهادهای تمدید' };
    const row = (item: InsurancePolicySummary) =>
      within(
        screen
          .getByTestId('policy-list')
          .querySelector<HTMLElement>(`[data-policy-number="${item.policyNumber}"]`)!,
      );
    const open = (item: InsurancePolicySummary) =>
      fireEvent.click(row(item).getByRole('button', { name: receipt }));

    beforeEach(() => {
      action.mockReset();
      sessionStorage.setItem(saved, 'opaque-a');
      sessionStorage.setItem(otherSaved, 'opaque-b');
    });
    afterEach(() => {
      sessionStorage.clear();
      action.mockReset();
    });

    describe('original policy verification from a simulated receipt', () => {
      const verify = jest.mocked(submitPolicyVerification);
      const refresh = {
        assetId: review.assetId,
        policyId: first.id,
        csrfToken: review.csrfToken,
        token: 'signed-original-view',
      };
      const original = {
        ...first,
        verification: { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'UNAVAILABLE' },
        verificationRefresh: refresh,
      } as const;
      const missingEvidence = {
        ...original,
        verification: { ...original.verification, result: 'MATCH' },
        issuance: 'UNAVAILABLE',
      } as const;
      const known = { ...missingEvidence, issuance: 'ISSUED' } as const;
      const scoped = {
        ...review,
        recoveryKey: first.renewalRecoveryKey,
        renewalPolicyId: first.id,
        tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
        preview: { current: first, window: bothAvailable.window, offers: bothAvailable.offers },
      };
      const terms = {
        sample: 'sampleA',
        window: bothAvailable.window,
        offer: bothAvailable.offers.sampleA,
      } as const;
      const simulated = { kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms } as const;
      const check = { name: 'بررسی دوبارهٔ نمونهٔ بیمه‌نامهٔ فعلی' };
      const checkIssuance = { name: 'بررسی دوبارهٔ صدور و نمونهٔ بیمه‌نامهٔ فعلی' };
      const retryComparison = { name: 'تلاش دوباره برای مقایسهٔ بیمه‌نامهٔ فعلی با نمونه' };
      const unavailable = /مدرک معتبری برای بررسی صدور در دسترس نیست/;
      const issued = /صدور این بیمه‌نامه را تأیید می‌کند/;
      const revoked = /صدور این بیمه‌نامه لغو شده است/;
      const group = { name: 'بررسی بیمه‌نامهٔ فعلی' };
      const issuanceGroup = { name: 'مدرک صدور بیمه‌نامهٔ فعلی' };
      const match = 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.';
      const mismatch = 'مغایرت با نمونه در تاریخ پایان اعتبار';
      const fresh = { name: 'بررسی دوبارهٔ وضعیت نمونه' };
      const receiptFresh = { name: 'بررسی دوبارهٔ وضعیت نمونهٔ بیمه‌نامهٔ فعلی' };
      const renderEvidence = (
        evidence: NonNullable<ReceiptRefresh['evidence']>,
        dossier?: typeof quoteLinks,
      ): ReturnType<typeof within> => {
        render(
          <VerificationProvider dossier={dossier}>
            <RenewalPolicyVerification review={scoped} refresh={{ ...refresh, evidence }} />
          </VerificationProvider>,
        );
        return within(screen.getByRole('group', issuanceGroup));
      };
      afterEach(() => {
        verify.mockReset();
      });

      it('retries an unavailable comparison after a wording change without replacing issuance', async () => {
        const evidence = {
          issuance: 'REVOKED',
          comparisonResult: 'UNAVAILABLE',
          comparison: 'امکان مقایسه با نمونه فعلاً وجود ندارد.',
        } as const;
        const stillUnavailable = 'نمونه فعلاً پاسخ نمی‌دهد.';
        verify
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: stillUnavailable,
          })
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'MATCH',
            message: match,
            issuance: 'ISSUED',
          });
        const status = renderEvidence(evidence);
        expect(status.getByText(evidence.comparison)).toBeVisible();
        expect(status.getByText(revoked)).toBeVisible();
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(await status.findByText(stillUnavailable)).toBeVisible();
        expect(status.getByText(revoked)).toBeVisible();
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(await status.findByText(match)).toBeVisible();
        expect(status.queryByRole('button', retryComparison)).toBeNull();
        expect(status.getByRole('button', checkIssuance)).toBeEnabled();
        expect(status.getByText(revoked)).toBeVisible();
        expect(status.queryByText(issued)).toBeNull();
        expect(status.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
        expect(verify).toHaveBeenCalledTimes(2);
        for (const [assetId, policyId, token, form] of verify.mock.calls) {
          expect([assetId, policyId, token]).toEqual([review.assetId, first.id, refresh.token]);
          expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);
        }
        expect(action).not.toHaveBeenCalled();
      });

      it.each([undefined, { ...quoteLinks, assetId: 'AST-OTHER' }])(
        'clears initial evidence and both retry controls on organization refusal without a matching dossier %#',
        async (dossier) => {
          verify.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_ORGANIZATION' });
          const comparison = 'بررسی نمونه فعلاً ممکن نیست.';
          const status = renderEvidence(
            {
              issuance: 'ISSUED',
              comparisonResult: 'UNAVAILABLE',
              comparison,
            },
            dossier,
          );
          expect(status.getByText(issued)).toBeVisible();
          fireEvent.click(status.getByRole('button', retryComparison));
          expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
          expect(status.getByText(unavailable)).toBeVisible();
          expect(status.queryByText(issued)).toBeNull();
          expect(status.queryByText(comparison)).toBeNull();
          expect(status.queryByRole('button')).toBeNull();
          expect(status.queryByRole('link')).toBeNull();
          expect(verify).toHaveBeenCalledTimes(1);
          expect(action).not.toHaveBeenCalled();
        },
      );

      it.each(['MATCH', 'MISMATCH'] as const)(
        'does not offer a comparison retry for %s based on localized wording',
        (comparisonResult) => {
          const evidence = {
            issuance: 'ISSUED',
            comparisonResult,
            comparison: 'اطلاعات نمونه در دسترس نیست.',
          } as const;
          const status = renderEvidence(evidence);
          expect(status.getByText(evidence.comparison)).toBeVisible();
          expect(status.getByText(issued)).toBeVisible();
          expect(status.queryByRole('button', retryComparison)).toBeNull();
          expect(status.getByRole('button', checkIssuance)).toBeEnabled();
          expect(verify).not.toHaveBeenCalled();
          expect(action).not.toHaveBeenCalled();
        },
      );

      it('shows a revocation on a saved receipt even while the original policy still matches the fixture', async () => {
        action.mockResolvedValueOnce(simulated);
        verify.mockResolvedValueOnce({
          kind: 'CHECKED',
          result: 'MATCH',
          message: match,
          issuance: 'REVOKED',
        });
        const page = render(<AssetRecords {...home} policies={ok([known, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', issuanceGroup));
        expect(status.getByText(issued)).toBeVisible();
        expect(status.getByText(match)).toBeVisible();
        expect(status.queryByRole('button', retryComparison)).toBeNull();
        expect(status.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
        expect(verify).not.toHaveBeenCalled();

        const recheck = status.getByRole('button', checkIssuance);
        expect(recheck).toHaveAttribute('type', 'button');
        fireEvent.click(recheck);
        expect(recheck).toBeDisabled();
        expect(history.getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' })).toBeDisabled();
        expect(history.queryByText(issued)).toBeNull();
        expect(await status.findByText(revoked)).toBeVisible();
        expect(history.getAllByText(revoked)).toHaveLength(2);
        expect(history.getAllByText(match)).toHaveLength(2);
        expect(status.getByRole('button', checkIssuance)).toBeEnabled();
        expect(screen.queryByText(issued)).toBeNull();
        expect(row(second).queryByText(revoked)).toBeNull();
        expect(history.getByText('معتبر')).toBeVisible();
        expect(history.getByText('تأیید نشده است')).toBeVisible();
        expect(history.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        expect(verify).toHaveBeenCalledTimes(1);
        const [assetId, policyId, token, form] = verify.mock.calls[0]!;
        expect([assetId, policyId, token]).toEqual([review.assetId, first.id, refresh.token]);
        expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);
        expect(page.container.innerHTML).not.toContain(refresh.token);
        expect(action).toHaveBeenCalledTimes(1);
        expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, 'opaque-a'],
        ]);
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      });

      it.each(['ISSUED', 'REVOKED'] as const)(
        'retains %s evidence across a failed renewal comparison and fixture recovery',
        async (issuance) => {
          const current = { ...original, issuance };
          const evidence = issuance === 'ISSUED' ? issued : revoked;
          action.mockResolvedValueOnce(simulated);
          verify.mockRejectedValueOnce(new Error('private-error')).mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'MATCH',
            message: match,
            ...(issuance === 'REVOKED' ? { issuance: 'ISSUED' as const } : {}),
          });
          const page = render(<AssetRecords {...home} policies={ok([current, second])} />);
          open(first);
          const history = row(first);
          const status = within(await history.findByRole('group', issuanceGroup));
          expect(verify).not.toHaveBeenCalled();
          const retry = status.getByRole('button', retryComparison);
          expect(retry).toHaveAttribute('type', 'button');
          fireEvent.click(retry);
          expect(retry).toBeDisabled();
          expect(retry).toHaveAttribute('aria-busy', 'true');
          expect(status.getByText('در حال بررسی نمونه…')).toBeVisible();
          expect(history.getAllByText(evidence)).toHaveLength(2);
          fireEvent.click(retry);
          expect(verify).toHaveBeenCalledTimes(1);
          expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
          expect(history.getAllByText(evidence)).toHaveLength(2);
          expect(screen.queryByText(/private-error/)).toBeNull();
          expect(retry).toBeEnabled();
          fireEvent.click(retry);
          expect(await status.findByText(match)).toBeVisible();
          expect(history.getAllByText(match)).toHaveLength(2);
          expect(history.getAllByText(evidence)).toHaveLength(2);
          expect(status.queryByRole('button', retryComparison)).toBeNull();
          expect(status.getByRole('button', checkIssuance)).toBeEnabled();
          expect(status.getByText(/به معنی تأیید صدور یا تمدید بیمه‌نامه نیست/)).toBeVisible();
          expect(
            history.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
          ).toBeVisible();
          expect(row(second).queryByText(evidence)).toBeNull();
          expect(verify).toHaveBeenCalledTimes(2);
          for (const [assetId, policyId, token, form] of verify.mock.calls) {
            expect([assetId, policyId, token]).toEqual([review.assetId, first.id, refresh.token]);
            expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);
          }
          expect(page.container.innerHTML).not.toContain(refresh.token);
          expect(action).toHaveBeenCalledTimes(1);
          expect(sessionStorage.getItem(saved)).toBe('opaque-a');
        },
      );

      it('keeps a newly discovered revocation through a retry that only resolves the comparison', async () => {
        action.mockResolvedValueOnce(simulated);
        verify
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: 'اطلاعات نمونه در دسترس نیست.',
            issuance: 'REVOKED',
          })
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'MATCH',
            message: match,
            issuance: 'UNAVAILABLE',
          });
        render(<AssetRecords {...home} policies={ok([missingEvidence, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', group));
        expect(status.queryByRole('button', retryComparison)).toBeNull();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(revoked)).toBeVisible();
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(status.getByRole('button', checkIssuance)).toBeEnabled();
        expect(history.getAllByText(revoked)).toHaveLength(2);
        expect(await status.findByText(match)).toBeVisible();
        expect(history.getAllByText(revoked)).toHaveLength(2);
        expect(history.queryByText(issued)).toBeNull();
        expect(status.queryByRole('button', retryComparison)).toBeNull();
        expect(verify).toHaveBeenCalledTimes(2);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('shares comparison retries from history with a receipt that learned of issuance', async () => {
        action.mockResolvedValueOnce(simulated);
        verify
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: 'اطلاعات نمونه در دسترس نیست.',
            issuance: 'ISSUED',
          })
          .mockResolvedValueOnce({ kind: 'CHECKED', result: 'MISMATCH', message: mismatch });
        render(<AssetRecords {...home} policies={ok([original, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', group));
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(issued)).toBeVisible();
        fireEvent.click(history.getByRole('button', { name: 'بررسی دوبارهٔ نمونه' }));
        expect(status.getByRole('button', check)).toBeDisabled();
        expect(status.getByText(issued)).toBeVisible();
        expect(await status.findByText(mismatch)).toBeVisible();
        expect(status.getByText(issued)).toBeVisible();
        expect(verify).toHaveBeenCalledTimes(2);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('ignores a late fixture match after a concurrent history check revokes issuance', async () => {
        const current = { ...original, issuance: 'ISSUED' } as const;
        let finish!: (value: VerificationState) => void;
        action.mockResolvedValueOnce(simulated);
        verify
          .mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          )
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'MISMATCH',
            message: mismatch,
            issuance: 'REVOKED',
          });
        render(<AssetRecords {...home} policies={ok([current, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', issuanceGroup));
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(status.getByText(issued)).toBeVisible();
        fireEvent.click(history.getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' }));
        expect(await status.findByText(revoked)).toBeVisible();
        await act(async () =>
          finish({ kind: 'CHECKED', result: 'MATCH', message: match, issuance: 'ISSUED' }),
        );
        expect(history.getAllByText(revoked)).toHaveLength(2);
        expect(history.getAllByText(mismatch)).toHaveLength(2);
        expect(screen.queryByText(issued)).toBeNull();
        expect(history.queryByText(match)).toBeNull();
        expect(verify).toHaveBeenCalledTimes(2);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('honours revocation on a comparison retry and drops both verdicts on refusal', async () => {
        const current = { ...original, issuance: 'ISSUED' } as const;
        action.mockResolvedValueOnce(simulated);
        verify
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: 'اطلاعات نمونه در دسترس نیست.',
            issuance: 'REVOKED',
          })
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        render(<AssetRecords {...home} policies={ok([current, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', issuanceGroup));
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(await status.findByText(revoked)).toBeVisible();
        expect(screen.queryByText(issued)).toBeNull();
        fireEvent.click(status.getByRole('button', retryComparison));
        expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
        expect(history.getAllByText(unavailable)).toHaveLength(2);
        expect(status.queryByRole('button')).toBeNull();
        expect(history.queryByText(revoked)).toBeNull();
        clickReceiptReturn(status.getByRole('link', { name: returnToDossier }));
        expect(verify).toHaveBeenCalledTimes(2);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('retries known issuance from a renewal receipt while the fixture stays unavailable', async () => {
        const current = { ...original, issuance: 'REVOKED' } as const;
        const noFixture = 'اطلاعات نمونه در دسترس نیست.';
        action.mockResolvedValueOnce(simulated);
        verify
          .mockRejectedValueOnce(new Error('private-error'))
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: noFixture,
            issuance: 'ISSUED',
          })
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        render(
          <AssetRecords
            {...renewalProps}
            renewal={current}
            policies={ok([second, current])}
            quotes={{ ...ok(bothAvailable), review: scoped }}
          />,
        );
        const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
        fireEvent.click(section.getByRole('button', { name: /نمایش آخرین رسید/ }));
        const status = within(await section.findByRole('group', issuanceGroup));
        expect(status.getByText(revoked)).toBeVisible();
        expect(status.getByText(noFixture)).toBeVisible();
        expect(status.queryByRole('button', check)).toBeNull();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
        expect(status.getByText(unavailable)).toBeVisible();
        expect(screen.queryByText(revoked)).toBeNull();
        expect(screen.queryByText(/private-error/)).toBeNull();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(issued)).toBeVisible();
        expect(status.getByText(noFixture)).toBeVisible();
        expect(row(first).getByText(issued)).toBeInTheDocument();
        expect(section.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
        expect(status.getByText(unavailable)).toBeVisible();
        expect(screen.queryByText(issued)).toBeNull();
        expect(status.queryByRole('button')).toBeNull();
        expect(verify).toHaveBeenCalledTimes(3);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('withholds the issuance check when the saved receipt no longer matches the terms', async () => {
        action.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'opaque-a' });
        render(<AssetRecords {...home} policies={ok([known, second])} />);
        open(first);
        expect(await row(first).findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
        expect(row(first).queryByRole('group', issuanceGroup)).toBeNull();
        expect(screen.queryByRole('button', checkIssuance)).toBeNull();
        expect(verify).not.toHaveBeenCalled();
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('recovers missing issuance from history without treating a fixture match or simulation as proof', async () => {
        const checked = { kind: 'CHECKED', result: 'MATCH', message: match } as const;
        action.mockResolvedValueOnce(simulated);
        verify
          .mockResolvedValueOnce(checked)
          .mockResolvedValueOnce({ ...checked, issuance: 'REVOKED' });
        render(<AssetRecords {...home} policies={ok([missingEvidence, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', group));
        expect(status.getByText(match)).toBeVisible();
        expect(status.queryByText('اطلاعات نمونه در دسترس نیست.')).toBeNull();
        expect(status.getByText(unavailable)).toBeVisible();
        expect(status.getByText(/رسید شبیه‌سازی، مدرک صدور نیست/)).toBeVisible();
        expect(screen.queryByText(issued)).toBeNull();
        expect(verify).not.toHaveBeenCalled();

        const retry = status.getByRole('button', checkIssuance);
        expect(retry).toHaveAttribute('type', 'button');
        fireEvent.click(retry);
        expect(retry).toBeDisabled();
        expect(history.getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' })).toBeDisabled();
        expect(await status.findByText(match)).toBeVisible();
        expect(status.getByText(unavailable)).toBeVisible();
        expect(screen.queryByText(issued)).toBeNull();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(revoked)).toBeVisible();
        expect(history.getAllByText(revoked)).toHaveLength(2);
        expect(status.getByText(match)).toBeVisible();
        expect(status.queryByText(unavailable)).toBeNull();
        expect(history.getByText('معتبر')).toBeInTheDocument();
        expect(history.getByText('تأیید نشده است')).toBeInTheDocument();
        expect(row(second).queryByText(revoked)).toBeNull();
        expect(verify).toHaveBeenCalledTimes(2);
        for (const [assetId, policyId, token, form] of verify.mock.calls) {
          expect([assetId, policyId, token]).toEqual([review.assetId, first.id, refresh.token]);
          expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);
        }
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      });

      it('recovers missing issuance on a renewal receipt while preserving the fixture mismatch', async () => {
        const current: InsurancePolicySummary = {
          ...missingEvidence,
          verification: {
            ...original.verification,
            result: 'MISMATCH',
            mismatchedFields: ['validTo'],
          },
        };
        action.mockResolvedValueOnce(simulated);
        verify.mockResolvedValueOnce({
          kind: 'CHECKED',
          result: 'MISMATCH',
          message: mismatch,
          issuance: 'REVOKED',
        });
        render(
          <AssetRecords
            {...renewalProps}
            renewal={current}
            policies={ok([second, current])}
            quotes={{ ...ok(bothAvailable), review: scoped }}
          />,
        );
        const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
        fireEvent.click(section.getByRole('button', { name: /نمایش آخرین رسید/ }));
        const status = within(await section.findByRole('group', group));
        expect(status.getByText(mismatch)).toBeVisible();
        expect(status.getByText(unavailable)).toBeVisible();
        expect(verify).not.toHaveBeenCalled();
        fireEvent.click(status.getByRole('button', checkIssuance));
        expect(await status.findByText(revoked)).toBeVisible();
        expect(status.getByText(mismatch)).toBeVisible();
        expect(row(first).getByText(revoked)).toBeInTheDocument();
        expect(section.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        expect(screen.queryByText(issued)).toBeNull();
        expect(action).toHaveBeenCalledTimes(1);
      });

      it('shares each fresh verdict and pending read across history, ready and receipt cards', async () => {
        let finish!: (value: VerificationState) => void;
        action.mockResolvedValueOnce(simulated);
        verify
          .mockResolvedValueOnce({ kind: 'CHECKED', result: 'MATCH', message: match })
          .mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          )
          .mockResolvedValueOnce({ kind: 'CHECKED', result: 'MATCH', message: match });
        render(<AssetRecords {...home} policies={ok([original, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', group));
        expect(history.queryByRole('button', fresh)).toBeNull();
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(match)).toBeVisible();
        expect(history.getAllByText(match)).toHaveLength(2);
        expect(history.getByRole('button', receiptFresh)).toHaveAttribute('type', 'button');

        showReady();
        const ready = within(
          readyCards().find((card) => card.dataset.policyNumber === first.policyNumber)!,
        );
        expect(ready.getAllByText(match)).toHaveLength(2);
        const fromReady = ready.getByText(fresh.name);
        const fromReceipt = ready.getByText(receiptFresh.name);
        expect(fromReady).toHaveAccessibleName(fresh.name);
        expect(fromReceipt).toHaveAccessibleName(receiptFresh.name);
        expect(fromReady).toBeVisible();
        expect(fromReceipt).toBeVisible();
        fireEvent.click(fromReady);
        expect(fromReady).toBeDisabled();
        expect(fromReceipt).toBeDisabled();
        expect(ready.queryByText(match)).toBeNull();
        showHistory();
        expect(history.getByRole('button', fresh)).toBeDisabled();
        expect(history.getByRole('button', receiptFresh)).toBeDisabled();
        expect(history.getAllByText('در حال بررسی نمونه…')).toHaveLength(2);
        fireEvent.click(history.getByRole('button', receiptFresh));
        expect(verify).toHaveBeenCalledTimes(2);
        await act(async () => finish({ kind: 'CHECKED', result: 'MISMATCH', message: mismatch }));
        expect(history.getAllByText(mismatch)).toHaveLength(2);
        expect(history.queryByText(match)).toBeNull();
        expect(row(second).queryByText(mismatch)).toBeNull();
        expect(ready.getByText(mismatch)).toBeInTheDocument();
        const mismatches = screen.getByRole('radio', { name: 'مغایرت با نمونه (۱)' });
        fireEvent.click(mismatches);

        fireEvent.click(history.getByRole('button', receiptFresh));
        expect(mismatches).toBeChecked();
        expect(history.getByRole('button', fresh)).toBeDisabled();
        expect(await status.findByText(match)).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'مغایرت با نمونه (۰)' })).toBeVisible();
        showHistory();
        expect(status.getByText(match)).toBeVisible();
        expect(history.getAllByText(match)).toHaveLength(2);
        expect(ready.getByText(match)).toBeInTheDocument();
        expect(screen.queryByText(mismatch)).toBeNull();
        expect(history.getByText('تأیید نشده است')).toBeVisible();
        expect(history.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        expect(screen.queryByText(/صدور این بیمه‌نامه را تأیید می‌کند/)).toBeNull();
        expect(verify).toHaveBeenCalledTimes(3);
        for (const [assetId, policyId, token, form] of verify.mock.calls) {
          expect([assetId, policyId, token]).toEqual([review.assetId, first.id, refresh.token]);
          expect(Array.from(form.entries())).toEqual([[CSRF_FIELD, review.csrfToken]]);
        }
        expect(action).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      });

      it('clears a resolved comparison on outage, allows retry and stops all checks on refusal', async () => {
        action.mockResolvedValueOnce(simulated);
        const checked = { kind: 'CHECKED', result: 'MATCH', message: match } as const;
        verify
          .mockResolvedValueOnce(checked)
          .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
          .mockResolvedValueOnce(checked)
          .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
        render(<AssetRecords {...home} policies={ok([original, second])} />);
        open(first);
        const history = row(first);
        const status = within(await history.findByRole('group', group));
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(match)).toBeVisible();
        fireEvent.click(history.getByRole('button', fresh));
        expect(await status.findByText(/دوباره تلاش کنید/)).toBeVisible();
        expect(screen.queryByText(match)).toBeNull();
        expect(
          screen.getByRole('radio', { name: 'اطلاعات نمونه در دسترس نیست (۱)' }),
        ).toBeVisible();
        expect(history.queryByRole('button', receiptFresh)).toBeNull();
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(match)).toBeVisible();
        fireEvent.click(history.getByRole('button', receiptFresh));
        expect(await status.findByText(/صفحه را تازه کنید/)).toBeVisible();
        expect(
          history.getAllByText(/بررسی دوبارهٔ نمونه ممکن نشد. صفحه را تازه کنید/),
        ).toHaveLength(2);
        expect(screen.queryByText(match)).toBeNull();
        expect(
          screen.queryByRole('button', { name: /بررسی دوبارهٔ (وضعیت )?نمونه/, hidden: true }),
        ).toBeNull();
        expect(verify).toHaveBeenCalledTimes(4);
        expect(action).toHaveBeenCalledTimes(1);
      });

      it.each(['fresh', 'reopened'])(
        'shares a successful %s receipt recheck with history',
        async (mode) => {
          if (mode === 'fresh') {
            sessionStorage.removeItem(saved);
            action.mockResolvedValueOnce({
              kind: 'REVIEWED',
              ...terms,
              confirmation: 'signed-renewal',
              recoveryReference: 'opaque-a',
            });
          }
          action.mockResolvedValueOnce(simulated);
          verify.mockResolvedValueOnce({ kind: 'CHECKED', result: 'MATCH', message: match });
          const page = render(
            <AssetRecords
              {...renewalProps}
              renewal={original}
              policies={ok([second, original])}
              quotes={{ ...ok(bothAvailable), review: scoped }}
            />,
          );
          const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
          if (mode === 'fresh') {
            fireEvent.click(
              section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }),
            );
            const confirm = await section.findByRole('button', { name: 'تأیید شبیه‌سازی تمدید' });
            expect(section.queryByRole('group', group)).toBeNull();
            fireEvent.click(confirm);
          } else {
            fireEvent.click(section.getByRole('button', { name: /نمایش آخرین رسید/ }));
          }
          const status = within(await section.findByRole('group', group));
          expect(verify).not.toHaveBeenCalled();
          const recheck = status.getByRole('button', check);
          expect(recheck).toHaveAttribute('type', 'button');
          fireEvent.click(recheck);
          expect(recheck).toBeDisabled();
          expect(row(first).getByRole('button', { name: 'بررسی دوبارهٔ نمونه' })).toBeDisabled();
          expect(await status.findByText(match)).toBeVisible();
          expect(status.queryByRole('button')).toBeNull();
          expect(
            section.getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
          ).toBeVisible();
          expect(row(first).getByText(match)).toBeInTheDocument();
          expect(row(first).getByText('معتبر')).toBeInTheDocument();
          expect(row(first).getByText('تأیید نشده است')).toBeInTheDocument();
          expect(row(second).queryByText(match)).toBeNull();
          expect(verify).toHaveBeenCalledTimes(1);
          expect(verify).toHaveBeenCalledWith(
            review.assetId,
            first.id,
            refresh.token,
            expect.any(FormData),
          );
          expect(Array.from(verify.mock.calls[0]![3].entries())).toEqual([
            [CSRF_FIELD, review.csrfToken],
          ]);
          expect(action).toHaveBeenCalledTimes(mode === 'fresh' ? 2 : 1);
          expect(sessionStorage.getItem(saved)).toBe(
            mode === 'fresh' ? JSON.stringify(['opaque-a']) : 'opaque-a',
          );
          expect(page.container.innerHTML).not.toContain(refresh.token);
        },
      );

      it('retries an outage from history without confirming renewal or replacing coverage', async () => {
        action.mockResolvedValueOnce(simulated);
        const mismatch = 'مغایرت با نمونه در نوع پوشش';
        verify
          .mockRejectedValueOnce(new Error('private-error'))
          .mockResolvedValueOnce({
            kind: 'CHECKED',
            result: 'UNAVAILABLE',
            message: 'اطلاعات نمونه در دسترس نیست.',
          })
          .mockResolvedValueOnce({ kind: 'CHECKED', result: 'MISMATCH', message: mismatch });
        render(<AssetRecords {...home} policies={ok([original, second])} />);
        open(first);
        const status = within(await row(first).findByRole('group', group));
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(/بررسی دوبارهٔ نمونه ممکن نشد/)).toBeVisible();
        expect(screen.queryByText(/private-error/)).toBeNull();
        expect(row(first).getByText('معتبر')).toBeVisible();
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText('اطلاعات نمونه در دسترس نیست.')).toBeVisible();
        fireEvent.click(status.getByRole('button', check));
        expect(await status.findByText(mismatch)).toBeVisible();
        expect(status.queryByRole('button')).toBeNull();
        expect(row(first).getByText('معتبر')).toBeVisible();
        expect(row(first).getByText('تأیید نشده است')).toBeVisible();
        expect(verify).toHaveBeenCalledTimes(3);
        expect(action).toHaveBeenCalledTimes(1);
        expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, 'opaque-a'],
        ]);
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      });

      it.each([undefined, 'ISSUED', 'REVOKED'] as const)(
        'does not reopen fixture recovery or auto-check a receipt match with issuance %s',
        async (issuance) => {
          action.mockResolvedValueOnce(simulated);
          const current = { ...missingEvidence, issuance };
          render(<AssetRecords {...home} policies={ok([current, second])} />);
          open(first);
          expect(await row(first).findByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
          expect(row(first).queryByRole('group', group)).toBeNull();
          expect(row(first).queryByRole('button', check)).toBeNull();
          if (!issuance) expect(row(first).queryByRole('button', checkIssuance)).toBeNull();
          expect(verify).not.toHaveBeenCalled();
        },
      );

      describe.each([original, missingEvidence, known])(
        'fixture verdict $verification.result and issuance $issuance',
        (policy) => {
          it.each([
            { policyId: second.id },
            { assetId: 'AST-OTHER' },
            { csrfToken: 'stale' },
            { token: '' },
          ])('withholds a mismatched refresh %o from a reopened receipt', async (foreign) => {
            action.mockResolvedValueOnce(simulated);
            const invalid = { ...policy, verificationRefresh: { ...refresh, ...foreign } };
            render(<AssetRecords {...home} policies={ok([invalid, second])} />);
            open(first);
            expect(await row(first).findByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
            expect(row(first).queryByRole('group', group)).toBeNull();
            expect(row(first).queryByRole('group', issuanceGroup)).toBeNull();
            expect(screen.queryByRole('button', check)).toBeNull();
            expect(screen.queryByRole('button', checkIssuance)).toBeNull();
            expect(verify).not.toHaveBeenCalled();
          });
        },
      );
    });

    it('keeps a changed receipt read-only without its current policy history link', async () => {
      const unanchored = { ...second, historyAnchor: undefined };
      action.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'opaque-b' });
      render(<AssetRecords {...home} policies={ok([first, unanchored])} />);
      open(unanchored);
      expect(await row(unanchored).findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(row(unanchored).queryByRole('button', { name: /تأیید شبیه‌سازی/ })).toBeNull();
      expect(sessionStorage.getItem(otherSaved)).toBe('opaque-b');
      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(
        review.assetId,
        unanchored.id,
        { kind: 'IDLE' },
        expect.any(FormData),
      );
      expect(Array.from(action.mock.calls[0]![3])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, 'opaque-b'],
      ]);
    });

    it.each([
      { changed: second, other: first, confirmation: 'opaque-b', storageKey: otherSaved },
      { changed: first, other: second, confirmation: 'opaque-a', storageKey: saved },
    ])('reopens each policy after reload and links only $changed.policyNumber', async (pair) => {
      const { changed, other, confirmation, storageKey } = pair;
      action
        .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation })
        .mockResolvedValueOnce({
          kind: 'SIMULATED',
          policyLookup: 'verified-lookup',
          sample: 'sampleB',
          window: bothAvailable.window,
          offer: bothAvailable.offers.sampleB,
        })
        .mockResolvedValueOnce({
          kind: 'SIMULATED',
          policyLookup: 'verified-lookup',
          sample: 'sampleA',
          window: comparison.window,
          offer: comparison.offers.sampleA,
        });
      render(<AssetRecords {...home} />).unmount();
      const page = render(<AssetRecords {...home} />);
      expect(screen.getAllByRole('button', { name: receipt })).toHaveLength(2);
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      expect(action).not.toHaveBeenCalled();
      expect(page.container.innerHTML).not.toContain('opaque-');
      open(changed);
      expect(await row(changed).findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      const link = row(changed).getByRole<HTMLAnchorElement>('link', compareAgain);
      expect(screen.getByRole('link', compareAgain)).toBe(link);
      const url = new URL(link.href);
      expect(url.pathname).toBe('/assets/' + review.assetId);
      expect(url.hash).toBe('#insurance-quotes');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({
        ctx: quoteLinks.context,
        renewalPolicyId: changed.id,
        recompare: expect.any(String),
      });
      expect(insuranceComparisonTarget({ kind: 'valid', params }, home.policies)).toEqual({
        renewal: changed,
        requireSelection: true,
      });
      expect(row(other).queryByRole('link', compareAgain)).toBeNull();
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(page.container.innerHTML).not.toContain('opaque-');
      expect(sessionStorage.getItem(storageKey)).toBe(confirmation);
      open(second);
      expect(await row(second).findByText('رسید شبیه‌سازی بیمه‌گر نمونهٔ ب')).toBeVisible();
      expect(row(second).queryByRole('link', compareAgain)).toBeNull();
      expect(row(first).queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      open(first);
      expect(await row(first).findByText('رسید شبیه‌سازی بیمه‌گر نمونهٔ الف')).toBeVisible();
      expect(screen.queryByRole('link', compareAgain)).toBeNull();
      for (const [item, offer] of [
        [first, comparison.offers.sampleA],
        [second, bothAvailable.offers.sampleB],
      ] as const) {
        expect(
          row(item).getByRole('link', { name: 'مشاهدهٔ سابقهٔ بیمه‌نامهٔ فعلی' }),
        ).toHaveAttribute(
          'href',
          `/assets/${review.assetId}?policyFocus=${item.historyAnchor}&ctx=${quoteLinks.context}#${item.historyAnchor}`,
        );
        expect(
          row(item).getByText(`حق بیمهٔ نمونه ${formatMoney(offer.premiumMinor)}`),
        ).toBeVisible();
        expect(
          row(item).getByText(`فرانشیز نمونه ${formatMoney(offer.deductibleMinor)}`),
        ).toBeVisible();
        expect(
          row(item).getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
        ).toBeVisible();
        expect(row(item).queryByRole('button', { name: /تأیید شبیه‌سازی/ })).toBeNull();
      }
      expect(
        action.mock.calls.map(([asset, id, previous, form]) => [
          asset,
          id,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        [changed, second, first].map((item) => [
          review.assetId,
          item.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, item === first ? 'opaque-a' : 'opaque-b'],
        ]),
      );
      page.rerender(
        <AssetRecords
          {...home}
          quotes={{ ...ok(comparison), review: { ...review, assetId: 'other' } }}
        />,
      );
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(screen.queryByRole('button', { name: receipt })).toBeNull();
    });

    const showReady = () =>
      fireEvent.click(screen.getByRole('radio', { name: /آمادهٔ بررسی تمدید آزمایشی/ }));
    const showHistory = () =>
      fireEvent.click(screen.getByRole('radio', { name: /همهٔ بیمه‌نامه‌ها/ }));
    const readyCards = () =>
      within(
        screen.getByRole('list', { name: /تمدیدهای آزمایشی به ترتیب نزدیک‌ترین انقضا/ }),
      ).getAllByRole('listitem');
    const verified = {
      kind: 'SIMULATED',
      policyLookup: 'verified-lookup',
      sample: 'sampleB',
      window: bothAvailable.window,
      offer: bothAvailable.offers.sampleB,
    } as const;

    const expired = {
      ...first,
      status: 'EXPIRED',
      renewalEligible: false,
      renewalUnavailableReason: 'EXPIRED',
    } as const;
    const expiredHome = {
      ...home,
      now: new Date(first.validTo),
      policies: ok([expired]),
      quotes: { ...outage, review },
    };
    const followUp = /پیگیری وضعیت شبیه‌سازی تمدید/;
    const expiredLink = {
      ...expiredHome,
      renewal: expired,
      quotes: {
        kind: 'RECEIPT_ONLY',
        review: { ...review, recoveryKey: first.renewalRecoveryKey, renewalPolicyId: first.id },
      },
    } as const;

    it('keeps a changed saved receipt read-only after renewal eligibility expires', async () => {
      action.mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: 'opaque-a' });
      render(<AssetRecords {...expiredHome} />);
      open(first);
      expect(await row(first).findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      expect(row(first).queryByRole('link', compareAgain)).toBeNull();
      expect(row(first).queryByRole('button', { name: /تأیید شبیه‌سازی/ })).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(Array.from(action.mock.calls[0]![3])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, 'opaque-a'],
      ]);
      expect(sessionStorage.getItem(saved)).toBe('opaque-a');
    });

    it('rechecks only the same reference on the original expired link across reloads', async () => {
      const reference = 'private-pending-renewal';
      sessionStorage.removeItem(saved);
      sessionStorage.setItem(slot, reference);
      action
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce(verified)
        .mockResolvedValueOnce(verified);

      for (const [index, label] of [followUp, followUp, receipt].entries()) {
        const page = render(<AssetRecords {...expiredLink} />);
        expect(action).toHaveBeenCalledTimes(index);
        expect(page.container.innerHTML).not.toContain(reference);
        expect(screen.queryByRole('button', { name: /تأیید شبیه‌سازی/ })).toBeNull();
        expect(screen.queryByText(/حق بیمهٔ نمونه|رسید شبیه‌سازی بیمه‌گر/)).toBeNull();
        const button = screen.getByRole('button', { name: label });
        fireEvent.click(button);
        if (index === 0) {
          await waitFor(() => expect(button).toBeEnabled());
          expect(sessionStorage.getItem(slot)).toBe(reference);
          expect(sessionStorage.getItem(saved)).toBeNull();
          expect(screen.queryByText(/حق بیمهٔ نمونه|رسید شبیه‌سازی بیمه‌گر/)).toBeNull();
        } else {
          expect(await screen.findByText('رسید شبیه‌سازی بیمه‌گر نمونهٔ ب')).toBeVisible();
          expect(
            screen.getByText(
              /هیچ پرداختی انجام نشد.*بیمه‌نامه‌ای صادر نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
            ),
          ).toBeVisible();
          expect(sessionStorage.getItem(slot)).toBeNull();
          expect(sessionStorage.getItem(saved)).toBe(JSON.stringify([reference]));
        }
        expect(page.container.innerHTML).not.toContain(reference);
        page.unmount();
      }
      expect(
        action.mock.calls.map(([asset, id, previous, form]) => [
          asset,
          id,
          previous,
          ...form.entries(),
        ]),
      ).toEqual(
        Array(3).fill([
          review.assetId,
          first.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, reference],
        ]),
      );
    });

    it('withholds the expired link after ownership changes and never starts a new request', () => {
      sessionStorage.removeItem(saved);
      const page = render(<AssetRecords {...expiredLink} />);
      expect(screen.getByText(/این صفحه را در همان زبانه‌ای باز کنید/)).toBeVisible();
      expect(screen.queryByRole('button', { name: followUp })).toBeNull();
      sessionStorage.setItem(slot, 'private-pending-renewal');
      act(() => {
        window.dispatchEvent(new Event('pageshow'));
      });
      expect(screen.getByRole('button', { name: followUp })).toBeVisible();
      const transferred = { ...first, status: 'EXPIRED' as const, renewalEligible: false };
      page.rerender(<AssetRecords {...expiredLink} policies={ok([transferred])} />);
      expect(screen.queryByRole('button', { name: followUp })).toBeNull();
      expect(screen.queryByText('پیگیری شبیه‌سازی تمدید')).toBeNull();
      expect(screen.queryByRole('button', { name: /تأیید شبیه‌سازی/ })).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });

    it('recovers a lost reply after expiry with one status check and no second submission', async () => {
      const reference = 'pending-expired';
      sessionStorage.removeItem(saved);
      const terms = {
        sample: 'sampleA',
        window: comparison.window,
        offer: comparison.offers.sampleA,
      } as const;
      action
        .mockResolvedValueOnce({
          kind: 'REVIEWED',
          ...terms,
          confirmation: 'signed-renewal',
          recoveryReference: reference,
        })
        .mockRejectedValueOnce(new Error('lost acknowledgement'))
        .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
      const scoped = {
        ...review,
        renewalPolicyId: first.id,
        recoveryKey: first.renewalRecoveryKey,
        tokens: { sampleA: 'first-selection' },
        preview: { current: first, window: comparison.window, offers: comparison.offers },
      };
      const original = render(
        <AssetRecords
          {...renewalProps}
          renewal={first}
          policies={ok([first])}
          quotes={{ ...ok(comparison), review: scoped }}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }));
      fireEvent.click(await screen.findByRole('button', { name: 'تأیید شبیه‌سازی تمدید' }));
      expect(await screen.findByText(/نتیجهٔ شبیه‌سازی مشخص نیست/)).toBeVisible();
      expect(sessionStorage.getItem(slot)).toBe(reference);
      original.unmount();

      const page = render(<AssetRecords {...expiredHome} />);
      expect(action).toHaveBeenCalledTimes(2);
      expect(row(first).queryByRole('link', { name: /تمدید/ })).toBeNull();
      expect(row(first).queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(page.container.innerHTML).not.toContain(reference);
      fireEvent.click(row(first).getByRole('button', { name: followUp }));
      expect(await row(first).findByText('رسید شبیه‌سازی بیمه‌گر نمونهٔ الف')).toBeVisible();
      expect(
        row(first).getByText(
          /هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.*بیمه‌نامهٔ فعلی تمدید نشد/,
        ),
      ).toBeVisible();
      expect(row(first).queryByRole('button', { name: /تأیید شبیه‌سازی|پیگیری وضعیت/ })).toBeNull();
      expect(sessionStorage.getItem(slot)).toBeNull();
      expect(sessionStorage.getItem(saved)).toBe(JSON.stringify([reference]));
      expect(page.container.innerHTML).not.toContain(reference);
      expect(action).toHaveBeenCalledTimes(3);
      expect(action.mock.calls.flatMap(([, , , form]) => form.getAll(SUBMISSION_FIELD))).toEqual([
        'signed-renewal',
      ]);
      const [asset, id, previous, form] = action.mock.calls[2]!;
      expect([asset, id, previous, ...form.entries()]).toEqual([
        review.assetId,
        first.id,
        { kind: 'IDLE' },
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, reference],
      ]);
    });

    it('keeps unresolved checks private and preserves both the pending and saved references', async () => {
      sessionStorage.setItem(slot, 'opaque-pending');
      action
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'opaque-pending' })
        .mockRejectedValueOnce(new Error('lost status'))
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'CSRF' });
      const page = render(<AssetRecords {...expiredHome} />);
      const button = row(first).getByRole('button', { name: followUp });
      for (let attempt = 1; attempt <= 4; attempt++) {
        fireEvent.click(button);
        await waitFor(() => expect(button).toBeEnabled());
        expect(action).toHaveBeenCalledTimes(attempt);
        expect(Array.from(action.mock.calls[attempt - 1]![3].entries())).toEqual([
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, 'opaque-pending'],
        ]);
        expect(row(first).queryByText(/حق بیمهٔ نمونه|رسید شبیه‌سازی بیمه‌گر/)).toBeNull();
        expect(row(first).queryByRole('button', { name: receipt })).toBeNull();
        expect(page.container.innerHTML).not.toContain('opaque-pending');
        expect(sessionStorage.getItem(slot)).toBe('opaque-pending');
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      }
      expect(row(first).getByText(/فرم معتبر نیست/)).toBeVisible();
    });

    it.each(['transfer', 'replacement', 'organization'])(
      'ignores a late renewal status after %s',
      async (change) => {
        let reply!: (result: typeof verified) => void;
        action.mockReturnValueOnce(
          new Promise((resolve) => {
            reply = resolve;
          }),
        );
        sessionStorage.setItem(slot, 'opaque-pending');
        const page = render(<AssetRecords {...expiredHome} />);
        const button = row(first).getByRole('button', { name: followUp });
        fireEvent.click(button);
        expect(button).toBeDisabled();
        if (change === 'replacement') {
          sessionStorage.setItem(slot, 'newer-request');
          act(() => {
            window.dispatchEvent(new Event('pageshow'));
          });
        } else {
          const policy =
            change === 'transfer'
              ? { ...first, status: 'EXPIRED' as const, renewalEligible: false }
              : { ...expired, renewalRecoveryKey: 'foreign-scope' };
          page.rerender(<AssetRecords {...expiredHome} policies={ok([policy])} />);
          expect(screen.queryByRole('button', { name: followUp })).toBeNull();
        }
        await act(async () => reply(verified));
        expect(action).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(/حق بیمهٔ نمونه|رسید شبیه‌سازی بیمه‌گر/)).toBeNull();
        expect(sessionStorage.getItem(slot)).toBe(
          change === 'replacement' ? 'newer-request' : 'opaque-pending',
        );
        expect(sessionStorage.getItem(saved)).toBe('opaque-a');
      },
    );

    it('shows a saved receipt in expired history without offering renewal or verification', async () => {
      action.mockResolvedValueOnce(verified);
      const page = render(
        <AssetRecords
          {...home}
          now={new Date(first.validTo)}
          policies={ok([expired])}
          quotes={{ ...outage, review }}
        />,
      );
      expect(row(first).queryByRole('link', { name: /تمدید/ })).toBeNull();
      expect(row(first).queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      open(first);
      expect(await row(first).findByText('رسید شبیه‌سازی بیمه‌گر نمونهٔ ب')).toBeVisible();
      expect(
        row(first).getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
      ).toBeVisible();
      expect(row(first).queryByRole('button', { name: /تأیید شبیه‌سازی|بررسی دوباره/ })).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(Array.from(action.mock.calls[0]?.[3].entries() ?? [])).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [RENEWAL_STATUS_FIELD, 'opaque-a'],
      ]);
      expect(page.container.innerHTML).not.toContain('opaque-a');
    });

    it('keeps one status lookup across views for the earlier expiry despite a shared number and lost reply', async () => {
      const earlier = {
        ...second,
        policyNumber: first.policyNumber,
        validTo: '2027-01-10T12:00:00Z',
      };
      let reply!: (result: typeof verified) => void;
      action.mockRejectedValueOnce(new Error('lost reply')).mockReturnValueOnce(
        new Promise((resolve) => {
          reply = resolve;
        }),
      );
      const page = render(<AssetRecords {...home} policies={ok([first, earlier])} />);
      showReady();
      const [soon, later] = readyCards();
      const openSoon = () => fireEvent.click(within(soon!).getByRole('button', { name: receipt }));
      expect(action).not.toHaveBeenCalled();
      openSoon();
      expect(await within(soon!).findByText(/تأیید رسید فعلاً ممکن نیست/)).toBeVisible();
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(sessionStorage.getItem(otherSaved)).toBe('opaque-b');
      openSoon();
      showHistory();
      const history = within(screen.getByTestId('policy-list')).getAllByRole('listitem');
      expect(within(history[1]!).getByRole('button', { name: receipt })).toBeDisabled();
      expect(within(history[0]!).getByRole('button', { name: receipt })).toBeEnabled();
      await act(async () => reply(verified));
      const title = 'رسید شبیه‌سازی بیمه‌گر نمونهٔ ب';
      expect(within(history[1]!).getByText(title)).toBeVisible();
      showReady();
      expect(within(soon!).getByText(title)).toBeVisible();
      expect(
        within(soon!).getByText(/هیچ پرداختی انجام نشد.*بیمه‌نامهٔ فعلی تمدید نشد/),
      ).toBeVisible();
      expect(within(later!).queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(screen.getAllByText(title)).toHaveLength(1);
      expect(action).toHaveBeenCalledTimes(2);
      for (const [asset, id, previous, form] of action.mock.calls) {
        expect([asset, id, previous, ...form.entries()]).toEqual([
          review.assetId,
          earlier.id,
          { kind: 'IDLE' },
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, 'opaque-b'],
        ]);
      }
      page.rerender(<AssetRecords {...home} quotes={{ kind: 'FORBIDDEN' }} />);
      expect(screen.queryByText(title)).toBeNull();
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(screen.queryByRole('button', { name: receipt, hidden: true })).toBeNull();
    });

    it('ignores a late ready receipt after policy access is revoked', async () => {
      let reply!: (result: typeof verified) => void;
      action.mockReturnValueOnce(
        new Promise((resolve) => {
          reply = resolve;
        }),
      );
      const page = render(<AssetRecords {...home} />);
      showReady();
      fireEvent.click(within(readyCards()[1]!).getByRole('button', { name: receipt }));
      expect(action).toHaveBeenCalledTimes(1);
      page.rerender(<AssetRecords {...home} policies={{ kind: 'FORBIDDEN' }} />);
      await act(async () => reply(verified));
      expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
      expect(screen.queryByRole('button', { name: receipt, hidden: true })).toBeNull();
      expect(sessionStorage.getItem(otherSaved)).toBe('opaque-b');
    });

    it('gives pending recovery precedence and skips ineligible policies', () => {
      sessionStorage.setItem(slot, 'pending');
      const page = render(<AssetRecords {...home} />);
      expect(row(first).getByRole('link', { name: /پیگیری وضعیت/ })).toBeVisible();
      expect(row(first).queryByRole('button', { name: receipt })).toBeNull();
      expect(row(second).getByRole('button', { name: receipt })).toBeVisible();
      showReady();
      const [pending, savedCard] = readyCards();
      expect(within(pending!).getByRole('link', { name: /پیگیری وضعیت/ })).toBeVisible();
      expect(within(pending!).queryByRole('button', { name: receipt })).toBeNull();
      expect(within(savedCard!).getByRole('button', { name: receipt })).toBeVisible();
      page.rerender(
        <AssetRecords {...home} policies={ok([first, { ...second, renewalEligible: false }])} />,
      );
      expect(screen.queryByRole('button', { name: receipt })).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });

    it.each(['tampered', 'opaque-b'])(
      'discards only the rejected reference %s',
      async (reference) => {
        sessionStorage.setItem(saved, reference);
        action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
        const page = render(<AssetRecords {...home} />);
        open(first);
        expect(await row(first).findByText(/رسید در دسترس نیست/)).toBeVisible();
        expect(action).toHaveBeenCalledTimes(1);
        expect(action.mock.calls[0]?.[1]).toBe(first.id);
        expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
          [CSRF_FIELD, review.csrfToken],
          [RENEWAL_STATUS_FIELD, reference],
        ]);
        expect(sessionStorage.getItem(saved)).toBeNull();
        expect(sessionStorage.getItem(otherSaved)).toBe('opaque-b');
        expect(page.container.innerHTML).not.toContain(reference);
        expect(screen.queryByText(/حق بیمهٔ نمونه/)).toBeNull();
        expect(row(second).getByRole('button', { name: receipt })).toBeVisible();
      },
    );
  });

  it('resumes a lost renewal acknowledgement from its default dossier by status only', async () => {
    const asset = 'AST_01J00000000000000000000000';
    const otherAsset = 'AST_01J00000000000000000000001';
    const resume = /پیگیری وضعیت شبیه‌سازی تمدید/;
    const reference = 'opaque-status-reference';
    const terms = {
      sample: 'sampleA',
      window: comparison.window,
      offer: comparison.offers.sampleA,
    } as const;
    const action = jest
      .mocked(submitInsuranceReview)
      .mockClear()
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        ...terms,
        confirmation: 'signed-renewal',
        recoveryReference: reference,
      })
      .mockRejectedValueOnce(new Error('lost acknowledgement'))
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });

    // Keep the same policy, operator and login across dossiers. Only the acting scope changes.
    async function dossier(
      organizationId: string,
      assetId: string,
      renewalPolicyId?: string,
    ): Promise<AssetRecordsProps> {
      const session = managerSession(organizationId);
      jest.mocked(readFromGateway).mockResolvedValueOnce(ok([renewal]));
      const policies = await fetchInsurancePolicies(session, assetId);
      if (policies?.kind !== 'OK') throw new Error('Missing fixture policy');
      const params = renewalPolicyId ? { renewalPolicyId } : {};
      const selected = insuranceComparisonTarget({ kind: 'valid', params }, policies)?.renewal;
      if (selected === null) throw new Error('Invalid fixture target');
      jest
        .mocked(readFromGateway)
        .mockResolvedValueOnce(
          ok(selected ? { ...comparison, ownershipBinding: 'x'.repeat(43) } : comparison),
        );
      return {
        policies,
        inspections: ok([]),
        now: NOW,
        quoteLinks: { ...quoteLinks, assetId },
        renewal: selected,
        quotes: await fetchInsuranceQuotes(session, assetId, selected),
      };
    }

    jest.useFakeTimers({ now: NOW });
    try {
      const original = render(<AssetRecords {...await dossier('ORG_1', asset, renewal.id)} />);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }));
      fireEvent.click(await screen.findByRole('button', { name: 'تأیید شبیه‌سازی تمدید' }));
      expect(await screen.findByText(/نتیجهٔ شبیه‌سازی مشخص نیست/)).toBeInTheDocument();
      original.unmount();

      const home = await dossier('ORG_1', asset);
      const history = render(<AssetRecords {...home} />);
      const link = screen.getByRole('link', { name: resume });
      expect(link).toHaveAccessibleName(
        `پیگیری وضعیت شبیه‌سازی تمدید برای بیمه‌نامهٔ ${renewal.policyNumber}`,
      );
      expect(link).toHaveAttribute(
        'href',
        `/assets/${asset}?renewalPolicyId=${renewal.id}&ctx=pinned#insurance-quotes`,
      );
      const target = new URL((link as HTMLAnchorElement).href).searchParams.get('renewalPolicyId');
      for (const foreign of [await dossier('ORG_2', asset), await dossier('ORG_1', otherAsset)]) {
        history.rerender(<AssetRecords {...foreign} />);
        expect(screen.queryByRole('link', { name: resume })).toBeNull();
        expect(screen.getByRole('link', { name: /بررسی پیشنهادهای تمدید آزمایشی/ })).toBeVisible();
      }
      history.unmount();

      const pinned = render(
        <AssetRecords {...await dossier('ORG_1', asset, target ?? undefined)} />,
      );
      const status = await screen.findByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' });
      expect(screen.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      expect(action).toHaveBeenCalledTimes(2);
      fireEvent.click(status);
      expect(
        await screen.findByRole('heading', { name: 'رسید شبیه‌سازی بیمه‌گر نمونهٔ الف' }),
      ).toBeInTheDocument();
      expect(action).toHaveBeenCalledTimes(3);
      expect(action.mock.calls[2]?.slice(0, 2)).toEqual([asset, renewal.id]);
      expect(Array.from(action.mock.calls[2]![3].entries())).toEqual([
        [CSRF_FIELD, 'csrf'],
        [RENEWAL_STATUS_FIELD, reference],
      ]);
      pinned.unmount();
      render(<AssetRecords {...home} />);
      expect(screen.queryByRole('link', { name: resume })).toBeNull();
      expect(screen.getByRole('button', { name: /نمایش رسید شبیه‌سازی تمدید/ })).toBeVisible();
      expect(action).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
      sessionStorage.clear();
    }
  });

  it('checks an uncertain renewal repeatedly without confirming again or showing an unverified receipt', async () => {
    const terms = {
      sample: 'sampleA',
      window: bothAvailable.window,
      offer: bothAvailable.offers.sampleA,
    } as const;
    const action = jest
      .mocked(submitInsuranceReview)
      .mockClear()
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        ...terms,
        confirmation: 'signed-renewal',
        recoveryReference: 'renewal-status',
      })
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation: 'signed-renewal' })
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation: 'signed-renewal' })
      .mockResolvedValueOnce({ kind: 'SIMULATED', policyLookup: 'verified-lookup', ...terms });
    const review = {
      ...selectable.review,
      recoveryKey: 'uncertain-renewal',
      renewalPolicyId: renewal.id,
      tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
      preview: { current: renewal, window: bothAvailable.window, offers: bothAvailable.offers },
    };
    render(<AssetRecords {...renewalProps} quotes={{ ...ok(bothAvailable), review }} />);
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }));
    const confirm = await section.findByRole('button', { name: 'تأیید شبیه‌سازی تمدید' });
    expect(section.queryByText(/رسید شبیه‌سازی/)).toBeNull();
    fireEvent.click(confirm);
    for (const message of [/نتیجهٔ شبیه‌سازی مشخص نیست/, /پاسخ شبیه‌ساز تأیید نشد/]) {
      expect(await section.findByText(message)).toBeInTheDocument();
      expect(section.queryByText(/رسید شبیه‌سازی/)).toBeNull();
      expect(section.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      fireEvent.click(section.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' }));
    }
    const heading = await section.findByRole('heading', {
      name: 'رسید شبیه‌سازی بیمه‌گر نمونهٔ الف',
    });
    expect(heading).toBeInTheDocument();
    expect(section.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeInTheDocument();
    const receipt = within(heading.parentElement!);
    const lookup = receipt.getByRole('button', { name: 'بررسی سوابق و مدرک صدور' });
    expect(receipt.getAllByRole('button')).toEqual([lookup]);
    const back = section.getByRole('button', { name: 'بازگشت به انتخاب پیشنهاد' });
    expect(section.getAllByRole('button')).toEqual([
      lookup,
      section.getByRole('button', { name: 'استفاده از حق بیمهٔ فعلی به‌عنوان سقف' }),
      section.getByRole('button', { name: 'پاک کردن سقف حق بیمه' }),
      back,
    ]);
    expect(section.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد/)).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(4);
    for (const [index, [assetId, policyId, , form]] of action.mock.calls.slice(1).entries()) {
      expect([assetId, policyId]).toEqual([quoteLinks.assetId, renewal.id]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        index === 0
          ? [SUBMISSION_FIELD, 'signed-renewal']
          : [RENEWAL_STATUS_FIELD, 'renewal-status'],
      ]);
    }
    fireEvent.click(back);
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    expect(section.queryByText(/^رسید شبیه‌سازی|حق بیمهٔ نمونه|فرانشیز نمونه/)).toBeNull();
    expect(section.getByRole('button', { name: /نمایش آخرین رسید شبیه‌سازی/ })).toBeVisible();
  });

  it('requires a fresh review after switching renewal offers and a new comparison on changed terms', async () => {
    const comparisonHref = `/assets/AST-TEST?renewalPolicyId=${renewal.id}&recompare=fresh&ctx=pinned#insurance-quotes`;
    const action = jest.mocked(submitInsuranceReview);
    const reviewedA = {
      kind: 'REVIEWED',
      confirmation: 'signed-renewal',
      recoveryReference: 'changed-renewal-status',
      sample: 'sampleA',
      window: bothAvailable.window,
      offer: bothAvailable.offers.sampleA,
    } as const;
    action
      .mockClear()
      .mockResolvedValueOnce(reviewedA)
      .mockResolvedValueOnce(reviewedA)
      .mockResolvedValueOnce({ kind: 'CHANGED', comparisonHref });
    const review = {
      ...selectable.review,
      recoveryKey: 'changed-renewal',
      renewalPolicyId: renewal.id,
      tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
      preview: { current: renewal, window: bothAvailable.window, offers: bothAvailable.offers },
    };
    render(<AssetRecords {...renewalProps} quotes={{ ...ok(bothAvailable), review }} />);
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    const submitA = () => section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' });
    const reviewed = 'شرایط آزمایشی بیمه‌گر نمونهٔ الف';
    expect(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' })).not.toHaveFocus();
    fireEvent.click(submitA());
    expect(await section.findByText(reviewed)).toBeInTheDocument();
    expect(section.getByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeEnabled();

    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    expect(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' })).toHaveFocus();
    expect(section.queryByText(reviewed)).toBeNull();
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' }));
    expect(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' })).toHaveFocus();
    expect(section.queryByText(reviewed)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);

    fireEvent.click(submitA());
    expect(await section.findByText(reviewed)).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(2);
    expect(action.mock.calls[1]![2]).toEqual({ kind: 'IDLE' });

    fireEvent.click(submitA());
    expect(await section.findByText(/شرایط پیشنهاد تغییر کرده است/)).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(3);
    for (const [assetId, policyId, , form] of action.mock.calls) {
      expect([assetId, policyId]).toEqual([quoteLinks.assetId, renewal.id]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleA],
      ]);
    }
    expect(section.queryByText(reviewed)).toBeNull();
    expect(section.queryByRole('table')).toBeNull();
    expect(section.queryByRole('status', premiumStatus)).toBeNull();
    expect(section.queryByRole('radio')).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
    expect(section.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ تمدید' })).toHaveAttribute(
      'href',
      comparisonHref,
    );
  });

  function renderContiguousOffers() {
    const action = jest.mocked(submitInsuranceReview);
    const comparisonHref = `/assets/AST-TEST?renewalPolicyId=${renewal.id}&recompare=fresh&ctx=pinned#insurance-quotes`;
    action.mockClear();
    const current = {
      ...renewal,
      validTo: comparison.window.validFrom,
      premiumMinor: null,
      insuredValueMinor: null,
    };
    const offers = {
      ...comparison.offers,
      sampleB: { ...comparison.offers.sampleA, premiumMinor: '500001', deductibleMinor: '35000' },
    };
    const review = {
      ...selectable.review,
      renewalPolicyId: current.id,
      tokens: { ...selectable.review.tokens, sampleB: 'second-selection' },
      preview: { current, window: comparison.window, offers },
    };
    const { container, rerender } = render(
      <AssetRecords
        {...renewalProps}
        policies={ok([current])}
        renewal={current}
        quotes={{ ...ok({ ...comparison, offers }), review }}
      />,
    );
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    return { action, comparisonHref, current, review, container, rerender, section };
  }

  it('compares contiguous offers without inventing missing terms', async () => {
    const { action, container, section } = renderContiguousOffers();
    expect(section.getByRole('heading', { name: differences })).toBeVisible();
    expect(
      section.getByText('نمونهٔ الف ۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۲۷۵٬۸۰۶ ریال بیشتر از نمونهٔ ب است.')
        .parentElement,
    ).toHaveTextContent(/^حق بیمه/);
    expect(
      section.getByText('نمونهٔ الف ۳۵٬۰۰۰ ریال کمتر از نمونهٔ ب است.').parentElement,
    ).toHaveTextContent(/^فرانشیز/);
    expect(
      section.getByText(/همهٔ نام‌ها و مبالغ نمونه‌اند.*تمدید و پرداخت انجام نمی‌شود/),
    ).toBeVisible();
    expect(section.getByText(/پایان بیمه‌نامهٔ فعلی هم‌زمان است/)).toBeInTheDocument();
    expect(section.queryByText(/وقفهٔ پوشش/)).toBeNull();
    expect(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ الف' })).toBeChecked();
    const missing = 'حق بیمهٔ فعلی ثبت نشده و محاسبهٔ تفاوت ممکن نیست.';
    expect(section.getByRole('status', premiumStatus).textContent).toBe(missing);
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    expect(section.getByRole('status', premiumStatus).textContent).toBe(missing);
    expect(section.queryByText(/حق بیمهٔ پیشنهادی/)).toBeNull();
    const table = within(section.getByRole('table'));
    expect(table.getByRole('columnheader', { name: 'بیمه‌گر نمونهٔ ب' })).toBeInTheDocument();
    expect(table.getAllByText('ثبت نشده')).toHaveLength(2);
    expect(table.getByText('در دسترس نیست')).toBeInTheDocument();
    expect(table.getByText('در پیشنهاد نیامده')).toBeInTheDocument();
    expect(table.getByText('۵۰۰٬۰۰۱ ریال')).toBeInTheDocument();
    expect(table.getByText('۳۵٬۰۰۰ ریال')).toBeInTheDocument();
    expect(section.getAllByRole('button')).toHaveLength(1);
    expect(action).not.toHaveBeenCalled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('drops an unavailable contiguous review and requires a fresh choice', async () => {
    const { action, comparisonHref, current, review, container, rerender, section } =
      renderContiguousOffers();
    action.mockResolvedValueOnce({ kind: 'UNAVAILABLE', comparisonHref });
    fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
    fireEvent.click(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ ب' }));
    expect(await section.findByText(/بررسی این پیشنهاد در دسترس نیست/)).toBeInTheDocument();
    expect(section.queryByRole('table')).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
    const [, , , form] = action.mock.calls[0]!;
    expect(Array.from(form.entries())).toEqual([
      [CSRF_FIELD, 'csrf'],
      [BASELINE_FIELD, 'second-selection'],
    ]);
    expect(section.getByRole('link', { name: 'بازگشت به مقایسهٔ تازهٔ تمدید' })).toHaveAttribute(
      'href',
      comparisonHref,
    );
    const freshReview = {
      ...review,
      tokens: { sampleA: 'fresh-selection' },
      preview: { current, window: comparison.window, offers: comparison.offers },
    };
    rerender(
      <AssetRecords
        {...renewalProps}
        policies={ok([current])}
        renewal={current}
        quotes={{ ...ok(comparison), review: freshReview }}
        quoteLinks={{ ...quoteLinks, requireSelection: true }}
      />,
    );
    expect(section.queryByText(differences)).toBeNull();
    expect(section.queryByText(/از نمونهٔ ب است/)).toBeNull();
    expect(section.queryByRole('table')).toBeNull();
    expect(section.queryByRole('button')).toBeNull();
    expect(section.getByRole('radio')).not.toBeChecked();
    fireEvent.click(section.getByRole('radio'));
    expect(section.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' })).toBeEnabled();
    expect(section.queryByText(/شرایط آزمایشی/)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('hides review controls on a mismatched review mode, policy or asset', () => {
    const { rerender } = render(<AssetRecords {...renewalProps} quotes={selectable} />);
    expect(screen.queryByRole('button')).toBeNull();
    const review = { ...selectable.review, renewalPolicyId: 'INS_01J00000000000000000000001' };
    rerender(<AssetRecords {...renewalProps} quotes={{ ...selectable, review }} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(
      <AssetRecords
        {...renewalProps}
        renewal={undefined}
        quotes={selectable}
        quoteLinks={{ ...quoteLinks, assetId: 'other' }}
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  function expectGeneralComparisonReturn(): void {
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    const link = section.getByRole<HTMLAnchorElement>('link', {
      name: 'بازگشت به مقایسهٔ عمومی بیمه',
    });
    const url = new URL(link.href);
    expect(url.pathname).toBe('/assets/AST-TEST');
    expect(url.hash).toBe('#insurance-quotes');
    expect(url.searchParams.getAll('ctx')).toEqual(['pinned']);
    expect(url.searchParams.has('renewalPolicyId')).toBe(false);
    const params = Object.fromEntries(url.searchParams);
    expect(insuranceComparisonTarget({ kind: 'valid', params }, renewalProps.policies)).toEqual({
      renewal: undefined,
      requireSelection: true,
    });
  }

  describe('recorded periods alongside a proposed renewal', () => {
    const region = { name: 'مقایسهٔ آزمایشی تمدید' };
    const source = { ...renewal, validTo: '2027-01-14T20:30:00Z' };
    const window = {
      ...comparison.window,
      validFrom: '2027-01-15T00:00:00Z',
      validTo: '2028-01-15T00:00:00Z',
    };
    const props = { ...renewalProps, renewal: source, quotes: ok({ ...comparison, window }) };
    const first = policy({
      id: 'INS-FIRST',
      policyNumber: 'POL-FIRST',
      coverage: source.coverage,
      validTo: '2027-01-15T00:00:00.001Z',
    });
    const last = {
      ...first,
      id: 'INS-LAST',
      policyNumber: 'POL-LAST',
      validFrom: '2028-01-14T23:59:59.999Z',
      validTo: '2028-02-01T00:00:00Z',
    };
    const current = { ...source, historyAnchor: 'policy-current' };
    const earlier = {
      ...first,
      policyNumber: current.policyNumber,
      insurerName: 'بیمه‌گر نخست',
      historyAnchor: 'policy-earlier',
    };
    const later = {
      ...last,
      policyNumber: current.policyNumber,
      insurerName: 'بیمه‌گر دوم',
      historyAnchor: 'policy-later',
    };
    const review = {
      ...selectable.review,
      renewalPolicyId: current.id,
      tokens: { sampleA: 'first-selection', sampleB: 'second-selection' },
      preview: { current, window, offers: bothAvailable.offers },
    };
    const linked = {
      ...props,
      renewal: current,
      policies: ok([current, earlier, later]),
      quotes: { ...ok({ ...bothAvailable, window }), review },
    };
    const laterHref = '/assets/AST-TEST?policyFocus=policy-later&ctx=pinned#policy-later';
    const blocked = {
      ...current,
      renewalEligible: false,
      renewalUnavailableReason: 'OVERLAP' as const,
      renewalBlockingPolicyIds: [later.id],
      renewalRecoveryKey: 'blocked-status',
    };
    const selected = { name: 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ پیشنهاد انتخاب‌شده' };
    const reviewedWindow = { ...window, validFrom: earlier.validTo };
    function reviewOffer(): ReturnType<typeof render> {
      jest.mocked(submitInsuranceReview).mockClear().mockResolvedValueOnce({
        kind: 'REVIEWED',
        confirmation: 'signed-renewal',
        recoveryReference: 'renewal-status',
        sample: 'sampleA',
        window: reviewedWindow,
        offer: bothAvailable.offers.sampleA,
      });
      const view = render(<AssetRecords {...linked} />);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد بیمه‌گر نمونهٔ الف' }));
      return view;
    }

    it('links each renewal window to its exact visible records and clears a stale offer without submitting', async () => {
      reviewOffer();
      const section = within(screen.getByRole('region', region));
      const list = within(await section.findByRole('list', selected));
      const proposed = section.getByText(
        'بیمه‌نامه‌های دارای هم‌پوشانی زمانی در سوابق قابل مشاهده',
      );
      const links = within(proposed.parentElement!).getAllByRole('link');
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        '/assets/AST-TEST?policyFocus=policy-earlier&ctx=pinned#policy-earlier',
        laterHref,
      ]);
      const target = list.getByRole('link');
      expect(target).toHaveAttribute('href', laterHref);
      expect(target).toHaveTextContent(later.insurerName);
      expect(target).toHaveTextContent(current.policyNumber);
      expect(document.getElementById(later.historyAnchor)).toHaveTextContent(later.insurerName);
      expect(list.queryByText(/ریال/)).toBeNull();
      target.addEventListener('click', (event) => event.preventDefault(), { once: true });
      fireEvent.click(target);
      fireEvent.click(section.getByRole('radio', { name: 'بیمه‌گر نمونهٔ ب' }));
      expect(section.queryByRole('list', selected)).toBeNull();
      expect(section.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      const action = jest.mocked(submitInsuranceReview);
      expect(action).toHaveBeenCalledTimes(1);
      expect(Array.from(action.mock.calls[0]![3].entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [BASELINE_FIELD, review.tokens.sampleA],
      ]);
    });

    it('drops links at touching endpoints, on inaccessible history and on a stale renewal selection', async () => {
      const { rerender } = reviewOffer();
      const section = within(screen.getByRole('region', region));
      expect(await section.findByRole('list', selected)).toBeVisible();
      const adjacent = { ...later, validFrom: reviewedWindow.validTo };
      rerender(<AssetRecords {...linked} policies={ok([current, earlier, adjacent])} />);
      expect(section.queryByRole('list', selected)).toBeNull();
      expect(section.queryByText(later.insurerName)).toBeNull();
      rerender(<AssetRecords {...linked} policies={{ kind: 'FORBIDDEN' }} />);
      expect(section.queryByText(earlier.insurerName)).toBeNull();
      expect(section.getByText(/اطلاعات برای بررسی کامل هم‌پوشانی/)).toBeVisible();
      rerender(<AssetRecords {...linked} />);
      expect(within(section.getByRole('list', selected)).getByRole('link')).toBeVisible();
      rerender(
        <AssetRecords
          {...linked}
          quotes={{ ...linked.quotes, review: { ...review, renewalPolicyId: 'INS-OTHER' } }}
        />,
      );
      expect(screen.queryByRole('list', selected)).toBeNull();
      expect(screen.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      expect(jest.mocked(submitInsuranceReview)).toHaveBeenCalledTimes(1);
    });

    it('keeps only the confirmed blocker navigable when a refreshed policy invalidates a reviewed renewal', async () => {
      const { rerender } = reviewOffer();
      expect(await screen.findByRole('list', selected)).toBeVisible();
      rerender(<AssetRecords {...linked} policies={ok([blocked, earlier, later])} />);
      const blockers = within(screen.getByRole('list', { name: 'بیمه‌نامه‌های مانع تمدید' }));
      expect(blockers.getByRole('link')).toHaveAttribute('href', laterHref);
      expect(screen.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      expect(screen.queryByRole('list', selected)).toBeNull();
      expect(jest.mocked(submitInsuranceReview)).toHaveBeenCalledTimes(1);
    });

    it('links a visible blocker without a quote or with receipt-only access, unless the asset scope is stale', () => {
      const action = jest.mocked(submitInsuranceReview).mockClear();
      const noQuote = {
        ...linked,
        renewal: blocked,
        policies: ok([blocked, earlier, later]),
        quotes: { kind: 'NOT_FOUND' as const },
      };
      const receipt = {
        kind: 'RECEIPT_ONLY' as const,
        review: {
          assetId: quoteLinks.assetId,
          renewalPolicyId: blocked.id,
          csrfToken: review.csrfToken,
          recoveryKey: blocked.renewalRecoveryKey,
          tokens: {},
        },
      };
      const { rerender } = render(<AssetRecords {...noQuote} />);
      const list = { name: 'بیمه‌نامه‌های مانع تمدید' };
      expect(within(screen.getByRole('list', list)).getByRole('link')).toHaveAttribute(
        'href',
        laterHref,
      );
      rerender(<AssetRecords {...noQuote} quotes={receipt} />);
      expect(within(screen.getByRole('list', list)).getByRole('link')).toHaveAttribute(
        'href',
        laterHref,
      );
      expect(screen.queryByRole('button', { name: 'تأیید شبیه‌سازی تمدید' })).toBeNull();
      rerender(
        <AssetRecords
          {...noQuote}
          quotes={{ ...receipt, review: { ...receipt.review, assetId: 'AST-OTHER' } }}
        />,
      );
      expect(within(screen.getByRole('list', list)).queryByRole('link')).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });

    it('clips both ends of the proposed renewal to exact Tehran instants without implying issuance', async () => {
      const { container } = render(
        <AssetRecords {...props} policies={ok([source, first, last])} />,
      );
      const section = within(screen.getByRole('region', region));
      const warning = section.getByRole('alert');
      expect(warning).toHaveTextContent(/دورهٔ پیشنهادی تمدید/);
      expect(warning).not.toHaveTextContent(/مانع تمدید|ریال/);
      expect(warning.querySelector('button, a')).toBeNull();
      expect(section.getByText(/صدور، تمدید و پرداخت انجام نمی‌شود/)).toBeVisible();
      const rows = within(warning).getAllByRole('listitem');
      expect(rows).toHaveLength(2);
      for (const [index, record, start, end, label] of [
        [0, first, window.validFrom, first.validTo, /۰۳:۳۰ تا پیش از .*۰۳:۳۰:۰۰٫۰۰۱/],
        [1, last, last.validFrom, window.validTo, /۰۳:۲۹:۵۹٫۹۹۹ تا پیش از .*۰۳:۳۰/],
      ] as const) {
        const row = within(rows[index]!);
        expect(row.getByText(record.policyNumber)).toBeVisible();
        const interval = row.getByText('بازهٔ هم‌پوشانی').nextElementSibling!;
        expect(interval.closest('dl')).toHaveAttribute('dir', 'rtl');
        expect(interval).toHaveTextContent(label);
        expect(interval).toHaveTextContent('به وقت تهران');
        expect(Array.from(interval.querySelectorAll('time'), (time) => time.dateTime)).toEqual(
          [start, end].map((instant) => new Date(instant).toISOString()),
        );
      }
      expect(await axe(container)).toHaveNoViolations();
    });

    it('excludes the source by ID, touching endpoints, other coverage and terminal policies', () => {
      const records = [
        { ...first, id: source.id },
        { ...first, id: 'before', validTo: window.validFrom },
        { ...last, id: 'after', validFrom: window.validTo },
        policy({ coverage: 'COMPREHENSIVE' }),
        { ...first, id: 'expired', status: 'EXPIRED' as const },
        { ...first, id: 'cancelled', status: 'CANCELLED' as const },
      ];
      render(<AssetRecords {...props} policies={ok(records)} />);
      const section = within(screen.getByRole('region', region));
      expect(section.getByText('دورهٔ پوشش پیشنهادی نمونه')).toBeVisible();
      expect(section.queryByText(/هم‌پوشانی/)).toBeNull();
    });

    it('clears matches when history or the pinned comparison becomes unavailable', () => {
      const policies = ok([source, first]);
      const { rerender } = render(<AssetRecords {...props} policies={policies} />);
      expect(
        within(screen.getByRole('region', region)).getByText(first.policyNumber),
      ).toBeVisible();
      for (const history of [
        { kind: 'FORBIDDEN' },
        { kind: 'UNAVAILABLE', status: 503, correlationId: 'test' },
        { kind: 'MALFORMED', correlationId: 'test' },
        ok([]),
      ] as const) {
        rerender(<AssetRecords {...props} policies={history} />);
        expect(screen.queryByText(first.policyNumber)).toBeNull();
        expect(within(screen.getByRole('region', region)).queryByText(/هم‌پوشانی/)).toBeNull();
      }
      for (const review of [
        { ...selectable.review, assetId: 'AST-OTHER', renewalPolicyId: source.id },
        { ...selectable.review, renewalPolicyId: 'INS-OTHER' },
      ]) {
        rerender(
          <AssetRecords {...props} policies={policies} quotes={{ ...props.quotes, review }} />,
        );
        expect(
          within(screen.getByRole('region', region)).queryByText(first.policyNumber),
        ).toBeNull();
      }
      rerender(<AssetRecords {...props} policies={policies} quotes={{ kind: 'FORBIDDEN' }} />);
      expect(screen.queryByRole('region', region)).toBeNull();
    });
  });

  it('pins the renewal link, identifies the selected policy and discloses a Tehran-midnight gap', async () => {
    const { container } = render(
      <AssetRecords
        {...renewalProps}
        policies={ok([
          renewal,
          policy(),
          { ...renewal, id: 'INS-CANCELLED', status: 'CANCELLED' },
          { ...renewal, id: 'INS-ENDED', validTo: NOW.toISOString() },
        ])}
      />,
    );
    expect(screen.getByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toHaveAttribute(
      'href',
      `/assets/AST-TEST?renewalPolicyId=${renewal.id}&ctx=pinned#insurance-quotes`,
    );
    const section = within(screen.getByRole('region', { name: 'مقایسهٔ آزمایشی تمدید' }));
    expect(section.getByText(renewal.policyNumber)).toBeInTheDocument();
    expect(section.getByText(/پوشش داده نمی‌شود/)).toBeInTheDocument();
    expect(section.getByText(/صدور، تمدید و پرداخت انجام نمی‌شود/)).toBeInTheDocument();
    expect(section.getByText('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
    expect(section.queryByRole('button')).toBeNull();
    expectGeneralComparisonReturn();
    expect(await axe(container)).toHaveNoViolations();
  });

  const renewalOpensAt = '2027-01-09T20:30:00.000Z';
  const early = {
    ...renewal,
    renewalEligible: false,
    renewalOpensAt,
    renewalUnavailableReason: 'TOO_EARLY' as const,
  };

  it('names only authorized renewal blockers with their Tehran dates and keeps renewal closed', () => {
    const first = {
      ...renewal,
      renewalEligible: false,
      id: 'INS-A',
      policyNumber: 'BLOCK-A',
      validFrom: '2027-01-11T00:00:00Z',
      validTo: '2027-06-11T00:00:00Z',
    };
    const last = {
      ...first,
      id: 'INS-B',
      policyNumber: 'BLOCK-B',
      validFrom: '2028-01-10T23:59:59Z',
      validTo: '2028-04-10T00:00:00Z',
    };
    const before = {
      ...first,
      id: 'INS-BEFORE',
      policyNumber: 'BEFORE',
      validFrom: renewal.validTo,
      validTo: first.validFrom,
    };
    const after = {
      ...last,
      id: 'INS-AFTER',
      policyNumber: 'AFTER',
      validFrom: '2028-01-11T00:00:00Z',
    };
    const priorOwner = { ...first, id: 'INS-OLD', policyNumber: 'OLD' };
    const selected = {
      ...early,
      renewalUnavailableReason: 'OVERLAP' as const,
      // Stale references at the two boundaries must not be presented as overlaps.
      renewalBlockingPolicyIds: [first.id, last.id, before.id, after.id],
    };
    const props = {
      ...renewalProps,
      policies: ok([selected, first, last, before, after, priorOwner]),
      renewal: selected,
    };
    const { rerender } = render(<AssetRecords {...props} />);
    const group = { name: 'بیمه‌نامه‌های مانع تمدید' };
    const blockers = within(screen.getByRole('list', group));
    const items = blockers.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    for (const [index, row] of [first, last].entries()) {
      const item = within(items[index]!);
      expect(item.getByText(row.policyNumber)).toBeInTheDocument();
      expect(item.getByText(formatJalaliDateTime(row.validFrom))).toBeInTheDocument();
      expect(item.getByText(formatJalaliDateTime(row.validTo))).toBeInTheDocument();
    }
    expect(blockers.queryByText(/OLD|BEFORE|AFTER|ریال/)).toBeNull();
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    rerender(<AssetRecords {...props} quotes={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByRole('list', group)).toBeNull();
  });

  const nearer = {
    ...renewal,
    renewalEligible: false,
    id: 'INS-NEAR',
    historyAnchor: 'near-record',
    validFrom: '2027-01-10T20:29:59.999Z',
    validTo: '2027-01-12T00:00:00.000Z',
  };
  const laterBlocker = {
    ...nearer,
    id: 'INS-LATE',
    historyAnchor: 'late-record',
    validFrom: '2028-01-10T23:59:59.999Z',
    validTo: '2028-02-01T00:00:00.000Z',
  };
  const blockedSource = {
    ...early,
    historyAnchor: 'source-record',
    renewalUnavailableReason: 'OVERLAP' as const,
    renewalBlockingPolicyIds: [laterBlocker.id, nearer.id],
  };
  const blockerAction = { name: /مقایسهٔ دو بیمه‌نامهٔ ثبت‌شده/ };

  it('opens the exact pair from each blocker even with identical numbers and reversed references', () => {
    const url = window.location.href;
    const props = {
      ...renewalProps,
      policies: ok([nearer, blockedSource, laterBlocker]),
      renewal: blockedSource,
    };
    const { rerender } = render(<AssetRecords {...props} />);
    const list = within(screen.getByRole('list', { name: 'بیمه‌نامه‌های مانع تمدید' }));
    expect(list.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/assets/AST-TEST?policyFocus=near-record&ctx=pinned#near-record',
      '/assets/AST-TEST?policyFocus=late-record&ctx=pinned#late-record',
    ]);
    const actions = list.getAllByRole('button', blockerAction);
    expect(actions).toHaveLength(2);
    const period = (name: RegExp): string[] =>
      [...screen.getByRole('row', { name }).querySelectorAll('time')].map((time) => time.dateTime);
    const expiry = new Date(renewal.validTo).toISOString();
    const source = screen.getByRole('combobox', { name: 'بیمه‌نامهٔ اول' });
    const target = screen.getByRole('combobox', { name: 'بیمه‌نامهٔ دوم' });
    fireEvent.click(actions[1]!);
    expect(source.closest('fieldset')).toHaveFocus();
    expect(source).toHaveValue(blockedSource.historyAnchor);
    expect(target).toHaveValue(laterBlocker.historyAnchor);
    expect(period(/مقایسهٔ دوره‌ها.*فاصله/)).toEqual([expiry, laterBlocker.validFrom]);
    expect(period(/هم‌پوشانی تمدید پیشنهادی/)).toEqual([
      laterBlocker.validFrom,
      '2028-01-11T00:00:00.000Z',
    ]);
    fireEvent.click(actions[0]!);
    expect(source).toHaveValue(blockedSource.historyAnchor);
    expect(target).toHaveValue(nearer.historyAnchor);
    expect(period(/مقایسهٔ دوره‌ها.*بازهٔ مشترک/)).toEqual([nearer.validFrom, expiry]);
    expect(period(/هم‌پوشانی تمدید پیشنهادی/)).toEqual([
      '2027-01-11T00:00:00.000Z',
      nearer.validTo,
    ]);
    expect(screen.getByRole('table')).toHaveTextContent('تمدید در دسترس نیست.');
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    expect(window.location.href).toBe(url);

    rerender(<AssetRecords {...props} quotes={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByRole('button', blockerAction)).toBeNull();
    expect(screen.queryByRole('link', { name: /شمارهٔ/ })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(source).toHaveValue('');
    expect(target).toBeDisabled();
  });

  it.each([
    ['missing blocker', [nearer]],
    ['duplicate ID', [nearer, laterBlocker, { ...nearer, historyAnchor: 'another' }]],
    ['ambiguous anchor', [nearer, { ...laterBlocker, historyAnchor: nearer.historyAnchor }]],
  ] as const)('rejects a blocker comparison with a %s', (_, records) => {
    render(
      <AssetRecords
        {...renewalProps}
        policies={ok([blockedSource, ...records])}
        renewal={blockedSource}
      />,
    );
    expect(screen.queryByRole('button', blockerAction)).toBeNull();
    expect(screen.queryByRole('link', { name: /شمارهٔ/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'بیمه‌نامهٔ اول' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
  });

  it('explains a blocked direct selection and offers renewal only on fresh eligibility', () => {
    const opening = new Date(renewalOpensAt);
    const { rerender } = render(
      <AssetRecords
        {...renewalProps}
        now={new Date(opening.getTime() - 1)}
        policies={ok([early])}
        renewal={early}
        quotes={{ kind: 'NOT_FOUND' }}
      />,
    );
    expect(screen.getByText('بازهٔ بررسی تمدید هنوز آغاز نشده است.')).toBeInTheDocument();
    expect(screen.getByText(formatJalaliDateTime(renewalOpensAt)).closest('time')).toHaveAttribute(
      'datetime',
      renewalOpensAt,
    );
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();

    const opened = { ...renewal, renewalOpensAt };
    const props = { ...renewalProps, policies: ok([opened]), renewal: opened };
    rerender(<AssetRecords {...props} now={opening} />);
    expect(screen.getByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeInTheDocument();
    expect(screen.queryByText(/هنوز آغاز نشده است/)).toBeNull();

    rerender(<AssetRecords {...props} now={new Date(renewal.validTo)} />);
    expect(screen.getByText('اعتبار بیمه‌نامه به پایان رسیده است.')).toBeInTheDocument();
    expect(screen.queryByText('آغاز بازهٔ بررسی تمدید')).toBeNull();
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
  });

  it.each([
    ['OVERLAP', { renewalOpensAt }, /دورهٔ پیشنهادی تمدید با بیمه‌نامهٔ فعال دیگری هم‌پوشانی دارد/],
    ['EXPIRED', { validTo: NOW.toISOString() }, /اعتبار بیمه‌نامه به پایان رسیده است/],
    ['INACTIVE', { status: 'CANCELLED' }, /این بیمه‌نامه فعال نیست/],
    ['UNSUPPORTED_COVERAGE', { coverage: 'COMPREHENSIVE' }, /فقط برای بیمهٔ شخص ثالث/],
    [
      'NOT_STARTED',
      { validFrom: '2027-01-10T12:00:00Z', renewalOpensAt: '2027-01-10T12:00:00Z' },
      /دورهٔ بیمه‌نامه هنوز آغاز نشده است/,
    ],
  ] as const)(
    'explains %s without a renewal action or sample price',
    (reason, override, wording) => {
      const selected = {
        ...renewal,
        ...override,
        renewalEligible: false,
        renewalUnavailableReason: reason,
      };
      render(<AssetRecords {...renewalProps} policies={ok([selected])} renewal={selected} />);
      expect(screen.getByText(wording)).toBeInTheDocument();
      expect(screen.queryByText(reason)).toBeNull();
      expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
      expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    },
  );

  it('withholds renewal details outside comparison access', () => {
    const props = { ...renewalProps, policies: ok([early]), renewal: early };
    const { rerender } = render(
      <AssetRecords {...props} quoteLinks={undefined} quotes={undefined} />,
    );
    expect(screen.queryByText('آغاز بازهٔ بررسی تمدید')).toBeNull();
    expect(screen.queryByText(/بازهٔ بررسی تمدید هنوز/)).toBeNull();
    rerender(<AssetRecords {...props} quotes={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByText('آغاز بازهٔ بررسی تمدید')).toBeNull();
    expect(screen.queryByText(/بازهٔ بررسی تمدید هنوز/)).toBeNull();
  });

  it.each([false, undefined])(
    'hides renewal without affirmative eligibility (%s)',
    (renewalEligible) => {
      const selected = { ...renewal, renewalEligible };
      render(<AssetRecords {...renewalProps} policies={ok([selected])} renewal={selected} />);
      expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
      expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    },
  );

  it('offers no renewal link or prices when forbidden', () => {
    render(<AssetRecords {...renewalProps} quotes={{ kind: 'FORBIDDEN' }} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
  });

  it.each([
    ['denied', { kind: 'FORBIDDEN' }],
    ['missing', { kind: 'NOT_FOUND' }],
    ['malformed', { kind: 'MALFORMED', correlationId: 'test' }],
    ['unauthorized', { ...outage, status: 401 }],
    ['ineligible', { ...outage, status: 422 }],
    ['wrong policy', { ...outage, review: selectable.review }],
    [
      'wrong asset',
      {
        ...outage,
        review: { ...selectable.review, assetId: 'AST-OTHER', renewalPolicyId: renewal.id },
      },
    ],
  ] as const)('withholds comparison retry for %s responses', (_, quotes) => {
    render(<AssetRecords {...renewalProps} quotes={quotes} />);
    expect(screen.queryByRole('link', retryComparison)).toBeNull();
  });

  it('explains an ineligible period without a price', () => {
    render(
      <AssetRecords
        {...renewalProps}
        quotes={{ kind: 'UNAVAILABLE', status: 422, correlationId: 'test' }}
      />,
    );
    expect(screen.getByText(/بدون هم‌پوشانی/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /بررسی پیشنهادهای تمدید/ })).toBeNull();
    expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    expectGeneralComparisonReturn();
  });

  it.each([null, { ...renewal, validTo: '2027-01-12T00:00:00Z' }])(
    'never shows general prices for an unknown or mismatched selection %j',
    (selection) => {
      render(<AssetRecords {...renewalProps} renewal={selection} />);
      expect(screen.getByText('مقایسهٔ بیمه در دسترس نیست.')).toBeInTheDocument();
      expect(screen.queryByText(/۹٬۲۲۳/)).toBeNull();
    },
  );

  it('labels fixtures, shows exact rials and offers no transaction', async () => {
    const { container } = render(
      <AssetRecords policies={ok([])} inspections={ok([])} now={NOW} quotes={ok(comparison)} />,
    );
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.getByText(/همهٔ نام‌ها و مبالغ نمونه‌اند/)).toBeInTheDocument();
    expect(section.getByText('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال')).toBeInTheDocument();
    expect(section.getByText('۰ ریال')).toBeInTheDocument();
    expect(section.getByText('پیشنهاد در دسترس نیست.')).toBeInTheDocument();
    expect(section.queryByRole('button')).toBeNull();
    expect(section.queryByRole('link')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each(['FORBIDDEN', 'NOT_FOUND'] as const)('hides the section for %s', (kind) => {
    render(<AssetRecords policies={ok([])} inspections={ok([])} now={NOW} quotes={{ kind }} />);
    expect(screen.queryByText(title)).toBeNull();
  });

  it.each([
    ['already started', new Date(comparison.window.validFrom), comparison.window],
    ['one hour', NOW, { ...comparison.window, validTo: '2027-01-11T01:00:00Z' }],
    ['extended', NOW, { ...comparison.window, validTo: '2028-01-12T00:00:00Z' }],
    [
      'shifted',
      NOW,
      { ...comparison.window, validFrom: '2027-01-11T01:00:00Z', validTo: '2028-01-11T01:00:00Z' },
    ],
    ['too early to quote', new Date('2027-01-09T23:59:59.999Z'), comparison.window],
  ] as const)('withholds both samples for an invalid window (%s)', (_, now, window) => {
    render(
      <AssetRecords
        policies={ok([])}
        inspections={ok([])}
        now={now}
        quotes={ok({ ...bothAvailable, window })}
      />,
    );
    expect(screen.getByText('مقایسهٔ بیمه در دسترس نیست.')).toBeInTheDocument();
    expect(screen.queryByText(/بیمه‌گر نمونه/)).toBeNull();
    expect(screen.queryByText(/ریال/)).toBeNull();
  });
});
