import { render } from '@testing-library/react';
import { axe } from 'jest-axe';

import { AssetsScreen } from './AssetsScreen';
import { DossierScreen } from './[id]/DossierScreen';
import type { AssetDossier, AssetPage, ReadResult } from '@/server/assets';
import { TEST_CONTEXT } from '@/test/page-context';
import { withContext } from '@/lib/page-context';
import { provincePageEnabled } from '@/server/province';

jest.mock('@/server/province', () => {
  const province = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...province, provincePageEnabled: jest.fn(province.provincePageEnabled) };
});

/**
 * The two asset screens, in every state the server can put them in.
 *
 * Both render without a database, a gateway or a session. The states that matter most are
 * the unhappy ones: they are the ones a developer never sees by accident and a
 * user meets on their worst day.
 */

const ASSET = {
  id: 'AST_1',
  assetTag: '۱۲ ب ۳۴۵',
  name: 'لودر کوماتسو',
  type: 'LOADER',
  status: 'ACTIVE',
  manufacturer: 'کوماتسو',
  model: 'WA320',
  manufactureYear: 2018,
  commissionedAt: '2026-01-01T00:00:00.000Z',
};

const page = (overrides: Partial<AssetPage> = {}): ReadResult<AssetPage> => ({
  kind: 'OK',
  data: { items: [ASSET], nextCursor: null, hasMore: false, ...overrides },
});

describe('the machinery list', () => {
  it('shows a row per asset, linking to its dossier', () => {
    const { getByRole } = render(
      <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
    );
    expect(getByRole('link', { name: 'لودر کوماتسو' })).toHaveAttribute('href', '/assets/AST_1');
  });

  it('translates the type and the status without translating the data', () => {
    // CLAUDE.md: the label is presentation; the value stays Latin everywhere
    // a comparison or a filter could see it. Scoped to the table, because the
    // filter above it offers every label as an option too.
    const { getByRole } = render(
      <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
    );
    const row = getByRole('row', { name: /لودر کوماتسو/ });
    expect(row).toHaveTextContent('لودر');
    expect(row).toHaveTextContent('فعال');
    // And the option that carries that label still carries the Latin value.
    expect(getByRole('option', { name: 'لودر' })).toHaveValue('LOADER');
  });

  it('shows an unknown status as it arrived, rather than hiding it', () => {
    const { getByText } = render(
      <AssetsScreen
        result={page({ items: [{ ...ASSET, status: 'IMPOUNDED' }] })}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(getByText('IMPOUNDED')).toBeInTheDocument();
  });

  it('offers the next page only when there is one', () => {
    const { queryByRole } = render(
      <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
    );
    expect(queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();

    const { getByRole } = render(
      <AssetsScreen
        result={page({ hasMore: true, nextCursor: 'CUR_2' })}
        query={{ context: TEST_CONTEXT, status: 'ACTIVE' }}
      />,
    );
    // The filter travels with the cursor: a second page of a filtered list is
    // still that filtered list.
    expect(getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/assets?status=ACTIVE&cursor=CUR_2'),
    );
  });

  it('says something different when a filter matched nothing', () => {
    // Telling somebody "nothing is registered" when they have simply typed a
    // name that does not match is a small lie with a real cost.
    const empty = page({ items: [] });

    const unfiltered = render(<AssetsScreen result={empty} query={{ context: TEST_CONTEXT }} />);
    expect(unfiltered.getByText('هنوز ماشین‌آلاتی ثبت نشده')).toBeInTheDocument();

    const filtered = render(
      <AssetsScreen result={empty} query={{ context: TEST_CONTEXT, q: 'چیزی' }} />,
    );
    expect(filtered.getByText('چیزی با این پالایش پیدا نشد')).toBeInTheDocument();
    expect(filtered.getByRole('link', { name: 'نمایش همه' })).toHaveAttribute('href', '/assets');
  });

  it('renders a refusal as a refusal and an outage as an outage', () => {
    const forbidden = render(
      <AssetsScreen result={{ kind: 'FORBIDDEN' }} query={{ context: TEST_CONTEXT }} />,
    );
    expect(forbidden.getByText('دسترسی ندارید')).toBeInTheDocument();

    const down = render(
      <AssetsScreen
        result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' }}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    // docs/16 § 16.11: the correlation id is on screen so support can find the
    // rest without the page showing it.
    expect(down.getByText(/COR_9/)).toBeInTheDocument();
  });

  it('filters through the URL, with no javascript', () => {
    // A filtered list is then a link somebody can send to a colleague, which a
    // client-side filter never is.
    const { getByRole } = render(
      <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
    );
    const form = getByRole('form', { name: 'پالایش فهرست' });
    expect(form).toHaveAttribute('method', 'get');
    expect(form).toHaveAttribute('action', '/assets');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  describe('the registration form slot', () => {
    const form = <p>فرم نمونهٔ ثبت ماشین</p>;

    it('keeps the asset list first and links from the title to the registration form', () => {
      const { getByRole, getByText } = render(
        <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} registerForm={form} />,
      );
      const heading = getByRole('heading', { name: 'ثبت ماشین' });
      expect(getByText('فرم نمونهٔ ثبت ماشین')).toBeInTheDocument();
      const list = getByRole('heading', { name: 'فهرست' });
      expect(getByRole('link', { name: 'ثبت ماشین جدید' })).toHaveAttribute(
        'href',
        '#register-asset',
      );
      expect(list.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });

    it('shows nothing where it was not handed one — no empty section, no dead heading', () => {
      const { queryByRole } = render(
        <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
      );
      expect(queryByRole('heading', { name: 'ثبت ماشین' })).toBeNull();
    });

    it('still lists the machines when the person cannot register one', () => {
      const { getByRole } = render(
        <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} />,
      );
      expect(getByRole('link', { name: 'لودر کوماتسو' })).toBeInTheDocument();
    });

    it('has no accessibility violations with the slot filled', async () => {
      const { container } = render(
        <AssetsScreen result={page()} query={{ context: TEST_CONTEXT }} registerForm={form} />,
      );
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});

const DOSSIER: AssetDossier = {
  asset: ASSET,
  organizationName: 'دهیاری نمونه',
  compliance: {
    operable: false,
    // The sentences asset-service's `complianceBlockers()` actually sends —
    // not codes, which it has never sent (L5-02).
    blockers: [
      'Asset status is OUT_OF_SERVICE',
      'No insurance policy is currently in force',
      'The technical inspection certificate has expired',
    ],
    activeInsurance: null,
    latestInspection: {
      certificateNo: 'C-1',
      centerName: 'مرکز نمونه',
      validTo: '2026-01-01T00:00:00.000Z',
      result: 'PASSED',
      daysUntilExpiry: -30,
    },
  },
  costs: {
    totalMinor: '120000000',
    maintenanceMinor: '90000000',
    partsAndOrdersMinor: '30000000',
    entryCount: 7,
  },
  documents: [],
  recentActivity: [
    {
      id: 'TL_1',
      category: 'MAINTENANCE',
      title: 'سرویس دوره‌ای',
      description: null,
      amountMinor: '90000000',
      occurredAt: '2026-02-01T00:00:00.000Z',
    },
  ],
  transferCount: 2,
};

describe('the electronic dossier', () => {
  describe('the edit form slot', () => {
    const form = <p>فرم نمونهٔ ویرایش</p>;

    it('puts the form under its own heading when it is handed one', () => {
      const { getByRole, getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          editForm={form}
        />,
      );
      expect(getByRole('heading', { name: 'ویرایش مشخصات' })).toBeInTheDocument();
      expect(getByText('فرم نمونهٔ ویرایش')).toBeInTheDocument();
    });

    it('shows nothing where it was not handed one', () => {
      const { queryByRole } = render(
        <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
      );
      expect(queryByRole('heading', { name: 'ویرایش مشخصات' })).toBeNull();
    });

    it('has no accessibility violations with the slot filled', async () => {
      const { container } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          editForm={form}
        />,
      );
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  describe('the lifecycle slot', () => {
    const controls = <p>کنترل‌های نمونهٔ چرخهٔ حیات</p>;

    it('puts the controls under their own heading when it is handed some', () => {
      const { getByRole, getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          lifecycle={controls}
        />,
      );
      expect(getByRole('heading', { name: 'وضعیت و چرخهٔ حیات' })).toBeInTheDocument();
      expect(getByText('کنترل‌های نمونهٔ چرخهٔ حیات')).toBeInTheDocument();
    });

    it('shows nothing where it was not handed any — no empty section, no dead heading', () => {
      const { queryByRole } = render(
        <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
      );
      expect(queryByRole('heading', { name: 'وضعیت و چرخهٔ حیات' })).toBeNull();
    });

    it('says a decommissioned machine is final, to everybody who can read it', () => {
      const gone = ok({ ...DOSSIER, asset: { ...ASSET, status: 'DECOMMISSIONED' } });
      const { getByText } = render(
        <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={gone} assetId="AST_1" />,
      );
      expect(getByText('این دارایی اسقاط شده است')).toBeInTheDocument();
    });

    it('does not say so about a machine that is still in the fleet', () => {
      const { queryByText } = render(
        <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
      );
      expect(queryByText('این دارایی اسقاط شده است')).toBeNull();
    });

    it('has no accessibility violations with the slot filled', async () => {
      const { container } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          lifecycle={controls}
          notice="activated"
        />,
      );
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  describe('the insurance and inspection sections (EXP-002 slice 6)', () => {
    const records = <section aria-label="records-slot">records</section>;

    it('draws the records the page built, below the compliance box and above the cost', () => {
      const { getByLabelText, getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          records={records}
        />,
      );
      const slot = getByLabelText('records-slot');
      const compliance = getByText('آمادگی بهره‌برداری').closest('section')!;
      const costs = getByText('هزینه‌ها').closest('section')!;
      expect(
        compliance.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(slot.compareDocumentPosition(costs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it.each([
      [{ kind: 'NOT_FOUND' }],
      [{ kind: 'FORBIDDEN' }],
      [{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' }],
    ] as const)('draws no records on a page whose read failed (%j)', (failed) => {
      const { queryByLabelText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={failed}
          assetId="AST_X"
          records={records}
        />,
      );
      expect(queryByLabelText('records-slot')).toBeNull();
    });
  });

  describe('the confirmation after a write', () => {
    it.each([
      ['created', 'ماشین ثبت شد.'],
      ['updated', 'مشخصات ماشین ذخیره شد.'],
      ['activated', 'دارایی فعال شد و به ناوگان پیوست.'],
      ['statusChanged', 'وضعیت دارایی تغییر کرد.'],
      ['decommissioned', 'دارایی اسقاط شد. این وضعیت نهایی است.'],
      ['policyRecorded', 'بیمه‌نامه ثبت شد.'],
      ['inspectionRecorded', 'معاینهٔ فنی ثبت شد.'],
    ] as const)('confirms %s', (notice, words) => {
      const { getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          notice={notice}
        />,
      );
      // A confirmation is `status`, which waits for a pause in the screen
      // reader; found by its words because the page carries other status
      // regions (the badges).
      expect(getByText(words).closest('[role="status"]')).not.toBeNull();
    });

    it('says that an edit was not saved because the machine changed, as a warning', () => {
      const { getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          notice="conflict"
        />,
      );
      const words = getByText(/ویرایش شما ذخیره نشد/);
      expect(words).toBeInTheDocument();
      // A warning is not a success: it must not read as one to a screen reader.
      expect(words.closest('[role="status"]')).toBeNull();
      expect(words.closest('[role="alert"]')).not.toBeNull();
    });

    it('says a lifecycle command found the machine changed, as a warning that nothing was written this time', () => {
      const { getByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={ok()}
          assetId="AST_1"
          notice="lifecycleConflict"
        />,
      );
      const words = getByText(/این بار چیزی نوشته نشد/);
      expect(words.closest('[role="status"]')).toBeNull();
      expect(words.closest('[role="alert"]')).not.toBeNull();
    });

    it('says nothing when the page was opened without one', () => {
      const { queryByText } = render(
        <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
      );
      expect(queryByText(/ماشین ثبت شد|مشخصات ماشین ذخیره شد/)).toBeNull();
    });

    it.each([
      [{ kind: 'NOT_FOUND' }],
      [{ kind: 'FORBIDDEN' }],
      [{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' }],
    ] as const)('never confirms anything on a page whose read failed (%j)', (failed) => {
      // Even a genuine flash must not put a confirmation in front of a machine
      // the viewer cannot read.
      const { queryByText } = render(
        <DossierScreen
          context={TEST_CONTEXT}
          demoMode="REAL"
          result={failed}
          assetId="AST_X"
          notice="created"
        />,
      );
      expect(queryByText(/ماشین ثبت شد/)).toBeNull();
    });
  });

  it('omits the report action when the province excludes maintenance', () => {
    const { container, queryByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(queryByText('ثبت درخواست نگهداری')).toBeNull();
    expect(container.querySelector('a[href^="/maintenance"]')).toBeNull();
  });

  it('keeps the encoded machine id and organization context when the report page is enabled', () => {
    jest
      .mocked(provincePageEnabled)
      .mockImplementationOnce((href) => href === '/maintenance#report-request');
    const { getByRole } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST/1 x" />,
    );
    expect(getByRole('link', { name: 'ثبت درخواست نگهداری' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/maintenance?assetId=AST%2F1%20x#report-request'),
    );
  });

  const ok = (data: AssetDossier = DOSSIER): ReadResult<AssetDossier> => ({ kind: 'OK', data });

  it('lists every reason the asset cannot be dispatched', () => {
    // asset-service answers with all of them on purpose; a screen that showed
    // the first would send an operator back a second time.
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(getByText('قابل اعزام نیست')).toBeInTheDocument();
    expect(getByText('وضعیت دارایی «خارج از سرویس» است')).toBeInTheDocument();
    expect(getByText('بیمه‌نامهٔ معتبری ندارد')).toBeInTheDocument();
    expect(getByText('گواهی معاینهٔ فنی منقضی شده')).toBeInTheDocument();
  });

  it('says an expiry has passed rather than showing a negative number', () => {
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(getByText(/۳۰ روز از انقضا گذشته/)).toBeInTheDocument();
  });

  it('counts days left in Persian digits too', () => {
    const soon: AssetDossier = {
      ...DOSSIER,
      compliance: {
        ...DOSSIER.compliance,
        latestInspection: { ...DOSSIER.compliance.latestInspection!, daysUntilExpiry: 12 },
      },
    };
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok(soon)} assetId="AST_1" />,
    );
    expect(getByText(/۱۲ روز مانده/)).toBeInTheDocument();
  });

  it('renders the domain’s numbers in Persian digits, and only at render (L5-09)', () => {
    // docs/16 § 16.3: the data stays Latin — the fixture above holds 2018 and
    // 7 — and the conversion happens here, in the page, and nowhere earlier.
    const { container, getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(getByText('۲۰۱۸')).toBeInTheDocument();
    expect(getByText(/بر پایهٔ ۷ رویداد/)).toBeInTheDocument();
    // No Latin digit anywhere a person reads except inside an identifier the
    // service issued (the model code "WA320", the system id) — those are data.
    const prose = [...container.querySelectorAll('dd, p, li, span')]
      .filter((el) => !el.closest('bdi'))
      .map((el) => el.childNodes)
      .flatMap((nodes) => [...nodes])
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? '');
    expect(prose.join(' ')).not.toMatch(/[0-9]/);
  });

  it('labels the latest inspection’s result in Persian', () => {
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(getByText('قبول')).toBeInTheDocument();
  });

  it('says plainly when nothing is blocking', () => {
    const clear: AssetDossier = {
      ...DOSSIER,
      compliance: { ...DOSSIER.compliance, operable: true, blockers: [] },
    };
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok(clear)} assetId="AST_1" />,
    );
    expect(getByText('آمادهٔ بهره‌برداری است')).toBeInTheDocument();
  });

  it('answers a missing asset the same way it answers somebody else’s', () => {
    // A distinct "exists but not yours" would confirm the id to somebody who
    // should not learn it. asset-service answers 404 for both, and so does this.
    const { getByText } = render(
      <DossierScreen
        context={TEST_CONTEXT}
        demoMode="REAL"
        result={{ kind: 'NOT_FOUND' }}
        assetId="AST_X"
      />,
    );
    expect(getByText('این دارایی پیدا نشد')).toBeInTheDocument();
  });

  it('shows an empty history as empty, not as an error', () => {
    const quiet: AssetDossier = { ...DOSSIER, recentActivity: [] };
    const { getByText } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok(quiet)} assetId="AST_1" />,
    );
    expect(getByText('رویدادی ثبت نشده')).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <DossierScreen context={TEST_CONTEXT} demoMode="REAL" result={ok()} assetId="AST_1" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('stored dossier text with a bidi override (#220)', () => {
  it('shows the model and an activity line isolated, and without the override', () => {
    const RLO = String.fromCodePoint(0x202e);
    const dossier: AssetDossier = {
      ...DOSSIER,
      asset: { ...DOSSIER.asset, model: `WA${RLO}320` },
      recentActivity: [{ ...DOSSIER.recentActivity[0]!, description: `خارج از ${RLO}سرویس` }],
    };
    const { container } = render(
      <DossierScreen
        context={TEST_CONTEXT}
        demoMode="REAL"
        result={{ kind: 'OK', data: dossier }}
        assetId="AST_1"
      />,
    );
    expect(container.textContent).not.toContain(RLO);
    const isolated = [...container.querySelectorAll('bdi')].map((bdi) => bdi.textContent);
    expect(isolated).toEqual(
      expect.arrayContaining([expect.stringContaining('WA320'), 'خارج از سرویس']),
    );
  });
});

describe('the dossier: «حالت نمایشی» over its costs and insurance (Q-14)', () => {
  const LABEL = 'حالت نمایشی';
  const UNKNOWN = 'وضعیت درگاه پرداخت معلوم نیست';
  const records = <p>بیمه‌نامه نمونه با حق بیمه</p>;

  it.each([
    ['SIMULATED', LABEL, UNKNOWN],
    ['UNKNOWN', null, LABEL],
  ] as const)('labels the costs and records for provider mode %s', (demoMode, shown, hidden) => {
    const { getByText, queryByText } = render(
      <DossierScreen
        context={TEST_CONTEXT}
        demoMode={demoMode}
        result={{ kind: 'OK', data: DOSSIER }}
        assetId="AST_1"
        records={records}
      />,
    );
    if (shown) expect(getByText(shown)).toBeInTheDocument();
    expect(queryByText(hidden)).toBeNull();
    expect(queryByText(UNKNOWN)).toBeNull();
    // Nothing here moves money: the record forms stay, whatever the provider.
    expect(getByText('بیمه‌نامه نمونه با حق بیمه')).toBeInTheDocument();
  });

  it('draws none once the provider is real', () => {
    const { queryByText } = render(
      <DossierScreen
        context={TEST_CONTEXT}
        demoMode="REAL"
        result={{ kind: 'OK', data: DOSSIER }}
        assetId="AST_1"
        records={records}
      />,
    );
    expect(queryByText(LABEL)).toBeNull();
    expect(queryByText(UNKNOWN)).toBeNull();
  });
});
