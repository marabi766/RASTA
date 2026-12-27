import { fireEvent, render, screen, within } from '@testing-library/react';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { rankedQuotationTag, type RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import RfqPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));

const buyer: WebSession = {
  subject: 'test',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
  accessTokenExpiresAt: 2000000000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1900000000,
};
const reader: WebSession = {
  ...buyer,
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }),
};
const otherIssuer: WebSession = {
  ...buyer,
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-other' }),
};
const rfq: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  version: 4,
  status: 'EVALUATED',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'part',
  totalQuantity: 3,
  procurementNature: 'INQUIRY',
  issuedAt: '2026-12-10T08:00:00.000Z',
  quotationClosingAt: '2026-12-15T08:00:00.000Z',
  closedAt: '2026-12-15T08:00:00.000Z',
  cancelledAt: null,
  buyerFields: false,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
};
const first = {
  quotationId: 'QOT_01J00000000000000000000001',
  supplierOrganizationId: 'ORG-B',
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
};
const second = {
  quotationId: 'QOT_01J00000000000000000000002',
  supplierOrganizationId: 'ORG-C',
  unitPriceMinor: '60',
  amountMinor: '180',
};
const step = {
  stepOrder: 2,
  authorityOrganizationId: 'ORG-D',
  role: 'ORGANIZATION_ADMIN',
  label: 'تأیید مدیر',
};

const third = {
  quotationId: 'QOT_01J00000000000000000000003',
  supplierOrganizationId: 'ORG-E',
  unitPriceMinor: '75',
  amountMinor: '225',
};
const bids = [first, second, third];
const answers = ['درجه یک', 'درجه دو', 'درجه سه'];
const read = jest.mocked(callGateway);
const write = jest.mocked(callGatewayWrite);
const root = '/v1/rfqs/' + rfq.id;
const reads = [root, root + '/evaluation', root + '/quotations'];
const draft = /پیش‌نویس دلیل انتخاب/;
const review = /بررسی پیشنهاد رتبه/;
const filterLabel = /فقط معیارهایی را نشان بده که پاسخ‌های متفاوت دارند/;
const ceilingLabel = /سقف بودجه برای کل مقدار درخواستی/;
const ceilingRow = /اختلاف با سقف بودجه/;

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  read.mockReset();
  write.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
  window.history.replaceState(null, '', '/procurement/discovery/' + rfq.id);
});

function reply(data: unknown): void {
  read.mockResolvedValueOnce({ data, correlationId: 'COR-test' });
}

function frozen(
  items = bids,
  tied = false,
  responses?: readonly { quality: string; delivery: string }[],
): void {
  const quality = { ...rfq.criteria[0], weightBp: 5000 };
  const delivery = { ...quality, code: 'DELIVERY', label: 'زمان تحویل' };
  reply(responses ? { ...rfq, criteria: [quality, delivery] } : rfq);
  reply({
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: items.map(({ quotationId }, index) => ({
      quotationId,
      rank: tied ? 1 : index + 1,
      tied,
      totalScaled: tied ? '10000000' : ['10000000', '5000000', '0'][index],
    })),
  });
  reply({
    rfqId: rfq.id,
    opened: true,
    count: items.length,
    items: items
      .map(({ quotationId, supplierOrganizationId, unitPriceMinor }, index) => ({
        quotationId,
        supplierOrganizationId,
        status: 'SUBMITTED',
        receivedAt: '2026-12-12T08:00:00.000Z',
        content: {
          unitPriceMinor,
          answers: responses
            ? [
                { criterionCode: 'DELIVERY', answer: responses[index].delivery },
                { criterionCode: 'QUALITY', answer: responses[index].quality },
              ]
            : [{ criterionCode: 'QUALITY', answer: answers[index] }],
        },
      }))
      .reverse(),
  });
}

function page(
  query: Record<string, string> = {
    ctx: pageContext(buyer),
    side: 'BUYER',
    evaluation: 'finalists',
  },
): Promise<React.JSX.Element> {
  return RfqPage({ params: Promise.resolve({ id: rfq.id }), searchParams: Promise.resolve(query) });
}

function selection(bid: typeof first): Record<string, string> {
  return {
    ctx: pageContext(buyer),
    side: 'BUYER',
    evaluation: '1',
    ranked: rankedQuotationTag(rfq, bid.quotationId),
  };
}

function cells(name: RegExp): string[] {
  return within(screen.getByRole('row', { name }))
    .getAllByRole('cell')
    .map((cell) => cell.textContent);
}

function preparePreview(chosen: typeof first, history: readonly unknown[]): void {
  frozen();
  write.mockResolvedValueOnce({
    correlationId: 'COR-test',
    data: {
      rfqId: rfq.id,
      rfqVersion: rfq.version,
      revision: 2,
      quantity: rfq.totalQuantity,
      ...chosen,
      steps: [step],
    },
  });
  reply(rfq);
  reply({ items: history });
}

it('compares audited full lots exactly against a Persian ceiling without reordering ranks', async () => {
  frozen();
  render(await page());
  const input = screen.getByRole('textbox', { name: ceilingLabel });
  expect(screen.queryByRole('row', { name: ceilingRow })).toBeNull();
  fireEvent.change(input, { target: { value: '۲۲۵' } });
  expect(cells(ceilingRow)).toEqual([
    '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۷۵۴ ریال بیشتر از سقف',
    '۴۵ ریال کمتر از سقف',
    'برابر با سقف',
  ]);
  fireEvent.change(input, { target: { value: '۲۷۰۲۱۵۹۷۷۶۴۲۲۲۹۸۰' } });
  expect(cells(ceilingRow)[0]).toBe('۱ ریال کمتر از سقف');
  expect(cells(/رتبه نهایی/)).toEqual(['۱', '۲', '۳']);
  expect(screen.queryByRole('link', { name: review })).toBeNull();
  expect(read.mock.calls.map(([call]) => call.path)).toEqual(reads);
  expect(write).not.toHaveBeenCalled();
});

it('keeps shared ranks and both review links even when only one lot fits', async () => {
  frozen([first, second], true);
  render(await page());
  const links = (): (string | null)[] =>
    screen.getAllByRole('link', { name: review }).map((link) => link.getAttribute('href'));
  const original = links();
  expect(original).toHaveLength(2);
  fireEvent.change(screen.getByRole('textbox', { name: ceilingLabel }), {
    target: { value: '180' },
  });
  expect(cells(ceilingRow)).toEqual(['۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۷۹۹ ریال بیشتر از سقف', 'برابر با سقف']);
  expect(cells(/رتبه نهایی/)).toEqual(['۱ (مشترک)', '۱ (مشترک)']);
  expect(links()).toEqual(original);
  expect(write).not.toHaveBeenCalled();
});

it('removes stale balances on invalid or cleared input and distinguishes zero from blank', async () => {
  frozen([second, third]);
  render(await page());
  const input = screen.getByRole('textbox', { name: ceilingLabel });
  for (const value of ['-۱', '۱٫۵', '1e3', '۱۲,۳', '9223372036854775808', '1'.repeat(20)]) {
    fireEvent.change(input, { target: { value: '۰' } });
    expect(cells(ceilingRow)).toEqual(['۱۸۰ ریال بیشتر از سقف', '۲۲۵ ریال بیشتر از سقف']);
    fireEvent.change(input, { target: { value } });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/سقف را با حداکثر/).getAttribute('role')).toBe('alert');
    expect(screen.queryByRole('row', { name: ceilingRow })).toBeNull();
  }
  fireEvent.change(input, { target: { value: '9223372036854775807' } });
  expect(cells(ceilingRow)[0]).toBe('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۶۲۷ ریال کمتر از سقف');
  fireEvent.change(input, { target: { value: '' } });
  expect(input.hasAttribute('aria-invalid')).toBe(false);
  expect(screen.queryByRole('row', { name: ceilingRow })).toBeNull();
  expect(screen.getAllByRole('link', { name: review })).toHaveLength(2);
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { chosen: first, history: [] },
  {
    chosen: second,
    history: [{ status: 'REJECTED', currentStepOrder: null, steps: [step], terms: null }],
  },
])(
  'opens and explicitly previews only the compared terms for $chosen.quotationId',
  async ({ chosen, history }) => {
    frozen();
    const comparison = render(await page());
    fireEvent.change(screen.getByRole('textbox', { name: ceilingLabel }), {
      target: { value: '۱۸۰' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'پیشنهاد اول' }), {
      target: { value: second.quotationId },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'پیشنهاد دوم' }), {
      target: { value: first.quotationId },
    });
    expect(cells(ceilingRow)).toEqual(['برابر با سقف', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۷۹۹ ریال بیشتر از سقف']);
    const choices = screen.getAllByRole('link', { name: review });
    expect(choices).toHaveLength(2);
    const link = choices.find((item) => item.textContent?.includes(chosen.quotationId));
    const url = new URL(link!.getAttribute('href')!, window.location.href);
    expect(url.pathname).toBe(window.location.pathname);
    expect(url.hash).toBe('#rfq-ranked-quotation');
    const query = Object.fromEntries(url.searchParams);
    expect(query).toEqual(selection(chosen));
    expect(screen.queryByRole('textbox', { name: draft })).toBeNull();
    expect(read.mock.calls.map(([call]) => call.path)).toEqual(reads);
    expect(write).not.toHaveBeenCalled();
    comparison.unmount();

    frozen();
    window.history.replaceState(null, '', url);
    const { container } = render(await page(query));
    const details = container.querySelector('#rfq-ranked-quotation')!;
    expect(details.textContent).toContain(chosen.quotationId);
    expect(details.textContent).toContain(chosen.supplierOrganizationId);
    expect(details.textContent).toContain(formatMoney(chosen.amountMinor));
    expect(details.textContent).toContain(answers[bids.indexOf(chosen)]);
    for (const other of bids.filter((bid) => bid !== chosen)) {
      expect(container.textContent).not.toContain(other.supplierOrganizationId);
      expect(container.textContent).not.toContain(answers[bids.indexOf(other)]);
    }
    const justification = 'تحویل به موقع';
    fireEvent.change(screen.getByRole('textbox', { name: draft }), {
      target: { value: justification },
    });
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
    expect(read.mock.calls.map(([call]) => call.path)).toEqual([...reads, ...reads]);
    expect(write).not.toHaveBeenCalled();

    preparePreview(chosen, history);
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
    const preview = await screen.findByRole('region', { name: 'پیش‌نمایش تأیید خرید' });
    expect(preview.textContent).toContain(chosen.quotationId);
    expect(preview.textContent).toContain(chosen.supplierOrganizationId);
    expect(preview.textContent).toContain(formatMoney(chosen.unitPriceMinor));
    expect(preview.textContent).toContain(formatMoney(chosen.amountMinor));
    const beforePost = [...reads, ...reads, ...reads];
    expect(read.mock.calls.map(([call]) => call.path)).toEqual([
      ...beforePost,
      root,
      root + '/purchase-order-approvals',
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    const [postOrder] = write.mock.invocationCallOrder;
    expect(postOrder).toBeGreaterThan(read.mock.invocationCallOrder[beforePost.length - 1]);
    expect(postOrder).toBeLessThan(read.mock.invocationCallOrder[beforePost.length]);
    const [post] = write.mock.calls[0];
    expect(post).toMatchObject({
      method: 'POST',
      path: root + '/purchase-order/approval-preview',
      idempotencyKey: undefined,
    });
    expect(post.body).toEqual({
      expectedVersion: rfq.version,
      quotationId: chosen.quotationId,
      justification,
    });
  },
);

it('filters by the current pair only and restores all criteria when leaving pair view', async () => {
  frozen(bids, false, [
    { quality: 'درجه یک', delivery: 'دو روز' },
    { quality: 'درجه یک', delivery: 'سه روز' },
    { quality: 'درجه دو', delivery: 'دو روز' },
  ]);
  render(await page());
  const right = screen.getByRole('combobox', { name: 'پیشنهاد دوم' });
  fireEvent.change(screen.getByRole('combobox', { name: 'پیشنهاد اول' }), {
    target: { value: first.quotationId },
  });
  expect(screen.queryByRole('checkbox', { name: filterLabel })).toBeNull();
  fireEvent.change(right, { target: { value: second.quotationId } });
  expect(cells(/QUALITY/)).toEqual(['درجه یک', 'درجه یک']);
  fireEvent.click(screen.getByRole('checkbox', { name: filterLabel }));
  expect(screen.queryByRole('row', { name: /QUALITY/ })).toBeNull();
  expect(cells(/DELIVERY/)).toEqual(['دو روز', 'سه روز']);

  fireEvent.change(right, { target: { value: third.quotationId } });
  expect(cells(/QUALITY/)).toEqual(['درجه یک', 'درجه دو']);
  expect(screen.queryByRole('row', { name: /DELIVERY/ })).toBeNull();
  const links = screen.getAllByRole<HTMLAnchorElement>('link', { name: review });
  expect(links.map((link) => Object.fromEntries(new URL(link.href).searchParams))).toEqual([
    selection(first),
    selection(third),
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'نمایش همه پیشنهادهای رتبه‌دار' }));
  expect(screen.queryByRole('checkbox', { name: filterLabel })).toBeNull();
  expect(cells(/DELIVERY/)).toEqual(['دو روز', 'سه روز', 'دو روز']);
  expect(read.mock.calls.map(([call]) => call.path)).toEqual(reads);
  expect(write).not.toHaveBeenCalled();
});

it('explains identical answers without hiding prices or review links for the only pair', async () => {
  const shared = { quality: 'درجه یک', delivery: 'دو روز' };
  frozen([first, second], true, [shared, shared]);
  render(await page());
  const toggle = screen.getByRole('checkbox', { name: filterLabel });
  const links = (): (string | null)[] =>
    screen.getAllByRole('link', { name: review }).map((link) => link.getAttribute('href'));
  const original = links();
  expect(original).toHaveLength(2);
  fireEvent.click(toggle);
  expect(screen.getByRole('status').textContent).toContain(
    'پاسخ‌های دو پیشنهاد به همه معیارها یکسان است',
  );
  expect(screen.queryByRole('row', { name: /QUALITY|DELIVERY/ })).toBeNull();
  expect(cells(/مبلغ کل برای مقدار درخواستی/)).toEqual([
    formatMoney(first.amountMinor),
    formatMoney(second.amountMinor),
  ]);
  expect(links()).toEqual(original);
  fireEvent.click(toggle);
  expect(screen.getByRole('status').textContent).not.toContain('یکسان است');
  expect(cells(/QUALITY/)).toEqual([shared.quality, shared.quality]);
  expect(read.mock.calls.map(([call]) => call.path)).toEqual(reads);
  expect(write).not.toHaveBeenCalled();
});

it.each([first, second])('does not reopen $quotationId after award', async (bid) => {
  reply({ ...rfq, status: 'AWARDED', version: 5 });
  const { container } = render(await page(selection(bid)));
  expect(read.mock.calls.map(([call]) => call.path)).toEqual([root]);
  expect(container.querySelector('#rfq-ranked-quotation')).toBeNull();
  expect(screen.queryByRole('textbox', { name: draft })).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it.each([first, second])(
  'stops before preview if the RFQ advances while drafting $quotationId',
  async (bid) => {
    frozen();
    render(await page(selection(bid)));
    fireEvent.change(screen.getByRole('textbox', { name: draft }), {
      target: { value: 'تحویل به موقع' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
    reply({ ...rfq, status: 'AWARDED', version: 5 });
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
    await screen.findByText(/پیش‌نمایش در دسترس نیست/);
    expect(read.mock.calls.map(([call]) => call.path)).toEqual([...reads, root]);
    expect(write).not.toHaveBeenCalled();
  },
);

describe('same-organization changes on a frozen RFQ', () => {
  const changes = [
    { change: 'a reader', session: reader, canDraft: false },
    { change: 'another issuer', session: otherIssuer, canDraft: true },
    { change: 'another subject', session: { ...buyer, subject: 'test-other' }, canDraft: true },
    { change: 'a new login', session: { ...buyer, csrfToken: 'test-new-csrf' }, canDraft: true },
  ];

  it.each(changes)(
    'clears comparison inputs when switching to $change and back',
    async ({ session, canDraft }) => {
      const ceiling = (): HTMLInputElement => screen.getByRole('textbox', { name: ceilingLabel });
      const filter = (): HTMLInputElement => screen.getByRole('checkbox', { name: filterLabel });
      frozen([first, second]);
      const { rerender } = render(await page());
      expect(screen.getAllByRole('link', { name: review })).toHaveLength(2);
      fireEvent.click(filter());
      fireEvent.change(ceiling(), { target: { value: '۹۰۰' } });
      expect(cells(ceilingRow)[1]).toContain('۷۲۰');

      jest.mocked(currentSession).mockResolvedValue(session);
      frozen([first, second]);
      rerender(await page());
      expect(ceiling().value).toBe('');
      expect(filter().checked).toBe(false);
      expect(screen.queryByRole('row', { name: ceilingRow })).toBeNull();
      expect(screen.queryAllByText(review)).toHaveLength(canDraft ? 2 : 0);
      expect(screen.getByRole('table', { name: 'مقایسه پیشنهادهای رتبه‌دار' })).toBeInTheDocument();
      expect(cells(/QUALITY/)).toEqual(answers.slice(0, 2));
      expect(cells(/مبلغ کل برای مقدار درخواستی/)).toEqual([
        formatMoney(first.amountMinor),
        formatMoney(second.amountMinor),
      ]);
      fireEvent.click(filter());
      fireEvent.change(ceiling(), { target: { value: '۱۸۰' } });
      expect(cells(ceilingRow)[1]).toBe('برابر با سقف');

      jest.mocked(currentSession).mockResolvedValue(buyer);
      frozen([first, second]);
      rerender(await page());
      expect(ceiling().value).toBe('');
      expect(filter().checked).toBe(false);
      expect(screen.queryByRole('row', { name: ceilingRow })).toBeNull();
      expect(screen.getAllByRole('link', { name: review })).toHaveLength(2);
      expect(read.mock.calls.map(([call]) => call.path)).toEqual([...reads, ...reads, ...reads]);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each(changes)(
    'discards the reason and approval preview when switching to $change and back',
    async ({ session, canDraft }) => {
      const query = selection(second);
      const reason = 'تحویل زودتر قطعات';
      const preview = 'پیش‌نمایش تأیید خرید';
      const send = 'ارسال درخواست تأیید خرید';
      frozen();
      const { container, rerender } = render(await page(query));
      fireEvent.change(screen.getByRole('textbox', { name: draft }), { target: { value: reason } });
      fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
      preparePreview(second, []);
      fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
      expect(await screen.findByRole('region', { name: preview })).toBeTruthy();
      expect(container.textContent).toContain(reason);
      expect(screen.getByRole('button', { name: send })).toBeDisabled();

      for (const current of [session, buyer]) {
        jest.mocked(currentSession).mockResolvedValue(current);
        frozen();
        rerender(await page(query));
        expect(container.textContent).toContain(formatMoney(second.amountMinor));
        expect(container.textContent).not.toContain(reason);
        expect(screen.queryByRole('region', { name: preview })).toBeNull();
        expect(screen.queryByRole('button', { name: send })).toBeNull();
        expect(screen.queryByRole('button', { name: 'پیش‌نمایش مراحل تأیید' })).toBeNull();
        if (current === buyer || canDraft) {
          expect(screen.getByRole('textbox', { name: draft })).toHaveValue('');
        } else {
          expect(container.textContent).not.toContain(answers[1]);
          expect(screen.queryByRole('textbox', { name: draft })).toBeNull();
        }
      }
      expect(write.mock.calls.map(([call]) => call.path)).toEqual([
        root + '/purchase-order/approval-preview',
      ]);
    },
  );

  it('keeps a ceiling on token refresh for the same actor and authority', async () => {
    frozen();
    const { rerender } = render(await page());
    fireEvent.change(screen.getByRole('textbox', { name: ceilingLabel }), {
      target: { value: '۲۲۵' },
    });
    jest.mocked(currentSession).mockResolvedValue({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
        rasta_uid: 'USR-test',
        iat: buyer.issuedAt,
      }),
    });
    frozen();
    rerender(await page());
    expect(cells(ceilingRow)[2]).toBe('برابر با سقف');
    expect(write).not.toHaveBeenCalled();
  });
});

it('drops the issuer link on an organization switch before reading any ranks or prices', async () => {
  jest.mocked(currentSession).mockResolvedValue({
    ...buyer,
    organizationId: 'ORG-X',
    accessToken: actingAccessToken('ORG-X', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
  });
  reply({ ...rfq, organizationId: 'ORG-X' });
  const { container } = render(await page(selection(first)));
  expect(read.mock.calls.map(([call]) => call.path)).toEqual([root]);
  expect(container.textContent).not.toContain(first.quotationId);
  expect(screen.queryByRole('textbox', { name: draft })).toBeNull();
  expect(write).not.toHaveBeenCalled();
});
