import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BASELINE_FIELD, FLASH_PARAM, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatMoney } from '@/lib/format';
import { offerStampField } from '@/lib/place-order-fields';
import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import { fetchOffers } from '@/server/marketplace';
import { stampOffer } from '@/server/offer-stamp';
import { mintSellerForm, type SellerOffer } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { mintSubmissionId } from '@/server/submission';
import { boundQuery, TEST_CONTEXT } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import { OffersScreen } from '../[productId]/OffersScreen';
import { submitPlaceOrder } from '../[productId]/place-order-actions';
import { submitSellerOffer } from './actions';
import { OfferForm } from './OfferForm';
import { sellerForm } from './SellerOffersView';
import ContinueOfferPage from './continue/page';
import SellerOffersPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_INVENTORY_READER_ROLES: ['OPERATOR'],
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const seller: WebSession = {
  subject: 'USR_1',
  username: 'seller',
  organizationId: 'ORG_A',
  accessToken: actingAccessToken('ORG_A', ['SUPPLIER']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const buyer: WebSession = {
  ...seller,
  subject: 'BUYER',
  organizationId: 'ORG_C',
  accessToken: actingAccessToken('ORG_C', ['PROCUREMENT_USER']),
};
const first = {
  id: 'PRD_A',
  sku: 'PAD-A',
  name: 'لنت ترمز جلو',
  category: 'ترمز',
  unit: 'جفت',
  kind: 'GOOD',
  description: null,
  offers: [],
};
const second = { ...first, id: 'PRD_B', sku: 'PAD-B', name: 'لنت ترمز جلو تقویت‌شده' };
const response = (data: unknown) => ({ data, correlationId: 'test-request' });

const price = '9007199254740993';

const terms = {
  productId: second.id,
  unitPriceMinor: price,
  currency: 'IRR' as const,
  availableQuantity: 4,
  minimumQuantity: 1,
  leadTimeDays: 2,
};
const saved: SellerOffer = {
  ...terms,
  id: 'OFR_1',
  version: 1,
  revision: '2026-10-20T12:00:00.000Z',
  status: 'PUBLISHED',
  supplierOrganizationId: 'ORG_A',
};

function prepareSearch(items?: readonly (typeof first)[]): void {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  jest
    .mocked(callGateway)
    .mockReset()
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  if (items) jest.mocked(callGateway).mockResolvedValueOnce(response({ items }));
}

async function sellerPage(
  params: ReturnType<typeof boundQuery>,
  Page = SellerOffersPage,
): Promise<ReactNode> {
  const page = await Page({ searchParams: Promise.resolve(params) });
  return <>{(page.props as { children: ReactNode }).children}</>;
}

async function renderSearch(q: string): Promise<ReturnType<typeof render>> {
  return render(await sellerPage(boundQuery(seller, { q })));
}

const exact = { ...first, id: 'PRD-BRAKE' };
const skuMatch = { ...second, sku: exact.id };

function offerLink(
  name: RegExp | string,
  pathname = '/marketplace/offers',
): Record<string, string> {
  const link = screen.getByRole<HTMLAnchorElement>('link', { name });
  const url = new URL(link.href);
  expect(url.pathname).toBe(pathname);
  return Object.fromEntries(url.searchParams);
}

it('opens all own offers for an exact same-name choice and keeps that product while paging', async () => {
  prepareSearch([first, { ...second, name: first.name }]);
  const view = render(
    await sellerPage(
      boundQuery(seller, { q: 'لنت', status: 'DRAFT', offerQ: 'old', cursor: 'OFR_9' }),
    ),
  );
  fireEvent.click(screen.getByText('بررسی پیشنهادهای سازمان پیش از ثبت پیشنهاد جدید'));
  expect(offerLink(/PAD-A/)).toEqual(boundQuery(seller, { productId: first.id, returnQ: 'لنت' }));
  const selected = offerLink(/PAD-B/);
  expect(selected).toEqual(boundQuery(seller, { productId: second.id, returnQ: 'لنت' }));
  const older = { ...saved, id: 'OFR_0', status: 'DRAFT' };
  const reads = jest
    .mocked(callGateway)
    .mockResolvedValueOnce(response({ items: [saved], nextCursor: saved.id }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [older], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(await sellerPage(selected));
  expect(reads.mock.calls[3]?.[0]).toMatchObject({
    path: '/v1/offers?productId=PRD_B',
    credential: { organizationId: seller.organizationId },
  });
  expect(screen.getByText(saved.id)).toBeInTheDocument();
  expect(offerLink('کمبود موجودی')).toEqual({ ...selected, status: 'LOW_STOCK' });
  for (const name of ['جست‌وجوی پیشنهادهای فروش', 'جست‌وجوی کالا و خدمت']) {
    const form = screen.getByRole<HTMLFormElement>('form', { name });
    expect(new FormData(form).getAll('productId')).toEqual([second.id]);
  }
  const next = offerLink('صفحهٔ بعد');
  expect(next).toEqual({ ...selected, cursor: saved.id });
  view.rerender(await sellerPage(next));
  expect(reads.mock.calls[5]?.[0].path).toBe('/v1/offers?productId=PRD_B&cursor=OFR_1');
  expect(screen.getByText(older.id)).toBeInTheDocument();
  expect(offerLink('صفحهٔ نخست')).toEqual(selected);
  const reset = offerLink('پاک کردن فیلتر کالا یا خدمت');
  expect(reset).toEqual(boundQuery(seller));
  reads
    .mockClear()
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(await sellerPage(reset));
  expect(reads.mock.calls[0]?.[0]).toMatchObject({
    path: '/v1/offers',
    credential: { organizationId: seller.organizationId },
  });
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('keeps seller status and search when clearing the product and page cursor', async () => {
  const filters = { status: 'DRAFT', offerQ: 'لنت' };
  prepareSearch();
  render(
    await sellerPage(boundQuery(seller, { ...filters, productId: second.id, cursor: saved.id })),
  );
  expect(offerLink('پاک کردن فیلتر کالا یا خدمت')).toEqual(boundQuery(seller, filters));
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([
  { ...saved, id: 'OFR_FOREIGN', supplierOrganizationId: 'ORG_B' },
  { ...saved, id: 'OFR_SIBLING', productId: first.id },
])('withholds the entire filtered page if it includes $id', async (other) => {
  prepareSearch();
  jest
    .mocked(callGateway)
    .mockReset()
    .mockResolvedValueOnce(response({ items: [saved, other], nextCursor: null }));
  render(await sellerPage(boundQuery(seller, { productId: second.id })));
  expect(screen.getByText('دریافت پیشنهادها ممکن نشد')).toBeInTheDocument();
  expect(screen.queryByText(saved.id)).not.toBeInTheDocument();
  expect(screen.queryByText(other.id)).not.toBeInTheDocument();
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([{ productId: [first.id, second.id] }, { productId: 'PRD_%' }])(
  'does not broaden an invalid product filter %j',
  async (params) => {
    prepareSearch();
    render(await sellerPage(boundQuery(seller, params)));
    expect(screen.getByText('شناسهٔ کالا یا خدمت معتبر نیست')).toBeInTheDocument();
    expect(callGateway).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  },
);

it('allows a first listing by exact ID even when another product has that SKU', async () => {
  prepareSearch([skuMatch]);
  jest.mocked(callGateway).mockResolvedValueOnce(response(exact));
  await renderSearch(exact.id);
  const [lookup] = jest.mocked(callGateway).mock.calls[3]!;
  expect(lookup.path).toBe('/v1/products/' + exact.id);
  expect(lookup.credential.organizationId).toBe(seller.organizationId);
  const choices = screen.getAllByRole<HTMLInputElement>('radio');
  expect(choices.map((choice) => choice.value)).toEqual([exact.id, skuMatch.id]);
  fireEvent.click(choices[0]!);
  expect(new FormData(choices[0]!.form!).getAll('productId')).toEqual([exact.id]);
});

it('selects the recovered exact product over a matching SKU without submitting an offer', async () => {
  const search = boundQuery(seller, { q: exact.id, limit: '50' });
  prepareSearch([skuMatch]);
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'test-request'));
  const view = render(await sellerPage(search));
  expect(screen.queryByRole('radio')).toBeNull();
  const retry = offerLink('جست‌وجوی دوبارهٔ کالا و خدمت');
  expect(retry).toEqual(search);
  expect(callGatewayWrite).not.toHaveBeenCalled();

  prepareSearch([skuMatch]);
  jest.mocked(callGateway).mockResolvedValueOnce(response(exact));
  view.rerender(await sellerPage(retry));
  expect(screen.getByRole('combobox')).toHaveValue('50');
  const draft = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره پیش‌نویس' });
  expect(draft).toBeDisabled();
  const recovered = screen.getByRole('radio', { name: /PAD-A/ });
  fireEvent.click(recovered);
  expect(recovered).toBeChecked();
  expect(draft).toBeEnabled();
  expect(new FormData(draft.form!).getAll('productId')).toEqual([exact.id]);
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('keeps the SKU choice when the exact ID is missing', async () => {
  prepareSearch([skuMatch]);
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(404, 'test-request'));
  await renderSearch(exact.id);
  expect(callGateway).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('radio')).toHaveAttribute('value', skuMatch.id);
});

it('skips the exact lookup when the ID is already among the choices', async () => {
  prepareSearch([skuMatch, exact]);
  await renderSearch(exact.id);
  expect(callGateway).toHaveBeenCalledTimes(3);
  const choices = screen.getAllByRole<HTMLInputElement>('radio');
  expect(choices.map((choice) => choice.value)).toEqual([skuMatch.id, exact.id]);
});

// Jest's jsdom lacks SubmitEvent.submitter and ignores the second FormData argument.
// Include just the clicked button's actual name/value while React serializes the form.
function withSubmitter<T>(button: HTMLButtonElement, submit: () => T): T {
  if (new FormData(button.form!, button).has(button.name)) return submit();
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = button.name;
  field.value = button.value;
  button.before(field);
  try {
    return submit();
  } finally {
    field.remove();
  }
}

function fillTerms(
  form: HTMLFormElement,
  values: Readonly<Record<string, string>> = {
    unitPriceMinor: price,
    availableQuantity: '۴',
    leadTimeDays: '۲',
  },
): void {
  for (const [name, value] of Object.entries(values)) {
    fireEvent.change(form.querySelector(`input[name="${name}"]`)!, { target: { value } });
  }
}

const parts = Array.from({ length: 26 }, (_, index) => ({
  ...first,
  id: 'PRD_' + (index + 1),
  sku: 'PAD-' + (index + 1),
}));

function chooseLastDraft(): FormData {
  const choices = screen.getAllByRole('radio');
  expect(choices).toHaveLength(26);
  const choice = screen.getByRole('radio', { name: /PAD-26/ });
  expect(choice).toBe(choices[25]);
  fireEvent.click(choice);
  const draft = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره پیش‌نویس' });
  fillTerms(draft.form!);
  expect(draft).toBeEnabled();
  const fields = withSubmitter(draft, () => new FormData(draft.form!, draft));
  expect(fields.getAll('productId')).toEqual(['PRD_26']);
  return fields;
}

it('expands product results independently of offer filters and drafts the 26th part', async () => {
  const filters = { q: 'لنت', status: 'DRAFT', offerQ: 'OIL' };
  prepareSearch(parts.slice(0, 25));
  const view = render(await sellerPage(boundQuery(seller, filters)));
  const limit = screen.getByRole<HTMLSelectElement>('combobox', { name: 'تعداد نتایج' });
  expect(limit).toHaveValue('25');
  expect(Array.from(limit.options, (option) => option.text)).toEqual(['۲۵', '۵۰', '۱۰۰']);
  fireEvent.change(limit, { target: { value: '50' } });
  const params = Object.fromEntries(
    Array.from(new FormData(limit.form!), ([name, value]) => [name, String(value)] as const),
  );
  expect(params).toEqual(boundQuery(seller, { ...filters, limit: '50' }));
  prepareSearch(parts);
  view.rerender(await sellerPage(params));
  expect(screen.getByRole('combobox')).toHaveValue('50');
  const calls = jest.mocked(callGateway).mock.calls;
  expect(calls[0]![0].path).toBe('/v1/offers?status=DRAFT&q=OIL');
  expect(calls[2]![0]).toMatchObject({
    path: '/v1/products?' + new URLSearchParams({ q: filters.q, limit: '50' }),
    credential: { organizationId: seller.organizationId },
  });
  const fields = chooseLastDraft();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  const productId = 'PRD_26';
  jest
    .mocked(callGatewayWrite)
    .mockResolvedValueOnce(response({ ...saved, productId, status: 'DRAFT' }));
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).rejects.toThrow('NEXT_REDIRECT');
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const [write] = jest.mocked(callGatewayWrite).mock.calls[0]!;
  expect(write).toMatchObject({
    method: 'POST',
    path: '/v1/offers',
    credential: { organizationId: seller.organizationId },
    idempotencyKey: fields.get(SUBMISSION_FIELD),
  });
  expect(write.body).toEqual({ ...terms, productId, publish: false });
});

it('clears expanded results on a tenant switch and refuses the previous draft', async () => {
  const params = boundQuery(seller, { q: 'لنت', limit: '100' });
  prepareSearch(parts);
  const view = render(await sellerPage(params));
  expect(screen.getByRole('combobox')).toHaveValue('100');
  const fields = chooseLastDraft();
  const other = {
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  };
  prepareSearch();
  jest.mocked(currentSession).mockResolvedValue(other);
  view.rerender(await sellerPage(params));
  expect(callGateway).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('combobox')).toHaveValue('25');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByDisplayValue('لنت')).toBeNull();
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).resolves.toEqual({ kind: 'STALE' });
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([{ limit: '101' }, { limit: ['50', '100'] }])(
  'does not dispatch an invalid or repeated product limit %#',
  async ({ limit }) => {
    prepareSearch();
    render(await sellerPage(boundQuery(seller, { q: 'لنت', limit })));
    expect(screen.getByText('تعداد نتایج معتبر نیست')).toBeInTheDocument();
    expect(callGateway).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('radio')).toBeNull();
  },
);

async function selectSecondPart(session: WebSession = seller) {
  prepareSearch([first, second]);
  // clearAllMocks resets call counts but leaves queued gateway responses behind.
  jest.mocked(callGatewayWrite).mockReset();
  jest.mocked(currentSession).mockResolvedValue(session);
  const view = await renderSearch('لنت');
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'ثبت و انتشار پیشنهاد' });
  expect(submit).toBeDisabled();
  expect(screen.getByRole('button', { name: 'ذخیره پیش‌نویس' })).toBeDisabled();
  const choice = screen.getByRole('radio', { name: /PAD-B/ });
  fireEvent.click(choice);
  expect(choice).toBeChecked();
  expect(screen.getByRole('radio', { name: /PAD-A/ })).not.toBeChecked();
  const form = submit.closest('form')!;
  fillTerms(form);
  expect(submit).toBeEnabled();
  const fields = withSubmitter(submit, () => new FormData(form, submit));
  expect(fields.getAll('productId')).toEqual([second.id]);
  return { view, fields, form, submit, choice };
}

const reviewLabel = /بررسی ثبت‌نام و صلاحیت‌های تأمین‌کننده/;
const denied = 'این پیشنهاد در دسترس نیست یا اجازهٔ تغییر آن را ندارید.';
function refusal(status: number): GatewayRequestError {
  return new GatewayRequestError(status, 'test-denied', {
    code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND',
    message: 'private refusal detail',
  });
}

const supplier = {
  id: 'SUP_A',
  organizationId: 'ORG_A',
  displayName: 'تأمین‌کنندهٔ نمونه',
  status: 'ACTIVE',
  capabilities: [],
  qualifiedFor: [],
  registeredAt: '2026-10-20T12:00:00.000Z',
};

it.each([
  { status: 403, items: [], destination: '/suppliers', anchor: 'supplier-register' },
  {
    status: 404,
    items: [supplier],
    destination: '/suppliers/SUP_A',
    anchor: 'supplier-qualifications',
  },
])(
  'keeps the denied offer in its tab while opening $anchor without replay',
  async ({ status, items, destination, anchor }) => {
    const { form, choice, submit } = await selectSecondPart();
    fireEvent.change(form.querySelector('input[name="minimumQuantity"]')!, {
      target: { value: '۳' },
    });
    const before = Array.from(new FormData(form).entries());
    const button = items.length
      ? screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره پیش‌نویس' })
      : submit;
    expect(screen.queryByRole('link', { name: reviewLabel })).toBeNull();
    jest.mocked(callGatewayWrite).mockRejectedValueOnce(refusal(status));
    withSubmitter(button, () => fireEvent.click(button));
    const link = await screen.findByRole('link', { name: reviewLabel });
    expect(screen.getByText(denied)).toBeInTheDocument();
    expect(screen.queryByText(/private refusal detail/)).toBeNull();
    expect(screen.getByText(/پیشنهاد خودکار ارسال نمی‌شود/)).toBeInTheDocument();
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const params = offerLink(reviewLabel);
    expect(params).toEqual(boundQuery(seller, { supplierReview: 'own' }));
    expect(callGateway).toHaveBeenCalledTimes(3);
    jest
      .mocked(callGateway)
      .mockResolvedValueOnce(response({ items, hasMore: false, nextCursor: null }));
    await expect(sellerPage(params)).rejects.toMatchObject({
      digest: expect.stringContaining(`;${destination}?ctx=${params.ctx}#${anchor};`),
    });
    expect(jest.mocked(callGateway).mock.calls[3]?.[0]).toMatchObject({
      path: expect.stringMatching(/^\/v1\/suppliers\?limit=\d+&organizationId=ORG_A$/),
      credential: { organizationId: 'ORG_A' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'بازگشت به کالای انتخاب‌شده' }));
    expect(choice).toHaveFocus();
    expect(choice).toBeChecked();
    expect(Array.from(new FormData(form).entries())).toEqual(before);
    expect(submit).toBeEnabled();
    expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  },
);

it('retains the publication choice when a saved draft is refused', async () => {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  render(sellerForm(seller, { ...saved, status: 'DRAFT' }));
  const publish = screen.getByRole('checkbox', { name: /انتشار پیش‌نویس/ });
  fireEvent.click(publish);
  jest.mocked(callGatewayWrite).mockRejectedValueOnce(refusal(403));
  fireEvent.click(screen.getByRole('button', { name: 'ذخیره و انتشار' }));
  await screen.findByRole('link', { name: reviewLabel });
  expect(publish).toBeChecked();
  expect(screen.queryByRole('button', { name: 'بازگشت به کالای انتخاب‌شده' })).toBeNull();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('keeps an unconfirmed 403 on the original retry path', async () => {
  const { submit, choice } = await selectSecondPart();
  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(new GatewayRequestError(403, 'test-unproven'));
  withSubmitter(submit, () => fireEvent.click(submit));
  await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(screen.queryByRole('link', { name: reviewLabel })).toBeNull();
  expect(choice).toBeChecked();
  expect(choice).toBeDisabled();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('does not offer supplier actions to a platform operator even after an offer refusal', async () => {
  const operator = { ...seller, accessToken: actingAccessToken('ORG_A', ['UNION_ADMIN']) };
  const { submit } = await selectSecondPart(operator);
  jest.mocked(callGatewayWrite).mockRejectedValueOnce(refusal(403));
  withSubmitter(submit, () => fireEvent.click(submit));
  await screen.findByText(denied);
  expect(screen.queryByRole('link', { name: reviewLabel })).toBeNull();
  await sellerPage(boundQuery(operator, { supplierReview: 'own' }));
  expect(callGateway).toHaveBeenCalledTimes(3);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('does not treat a CSRF refusal as a supplier problem', async () => {
  const { submit } = await selectSecondPart();
  jest.mocked(currentSession).mockResolvedValue({ ...seller, csrfToken: 'changed' });
  withSubmitter(submit, () => fireEvent.click(submit));
  await screen.findByText('صفحه را تازه کنید و دوباره تلاش کنید.');
  expect(screen.queryByRole('link', { name: reviewLabel })).toBeNull();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('rejects forged review selectors, lost role and a different organization context', async () => {
  prepareSearch();
  const params = boundQuery(seller, { supplierReview: 'own' });
  await sellerPage({ ...params, organizationId: 'ORG_B' });
  await sellerPage({ ...params, supplierReview: ['own', 'own'] });
  jest.mocked(currentSession).mockResolvedValue({
    ...seller,
    accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']),
  });
  await sellerPage(params);
  expect(callGateway).not.toHaveBeenCalled();
  jest.mocked(currentSession).mockResolvedValue({
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  });
  await sellerPage(params);
  expect(callGateway).toHaveBeenCalledTimes(2);
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([
  { items: [{ ...supplier, organizationId: 'ORG_B' }], hasMore: false, nextCursor: null },
  { items: [{ ...supplier, id: 'SUP_A/../SUP_B' }], hasMore: false, nextCursor: null },
  { items: [supplier, { ...supplier, id: 'SUP_B' }], hasMore: false, nextCursor: null },
  { items: [], hasMore: true, nextCursor: 'SUP_B' },
  { items: [], hasMore: false },
])(
  'does not infer a supplier destination from an ambiguous directory response %#',
  async (data) => {
    prepareSearch();
    jest.mocked(currentSession).mockResolvedValue({
      ...seller,
      accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'UNION_ADMIN']),
    });
    jest.mocked(callGateway).mockReset().mockResolvedValueOnce(response(data));
    const params = boundQuery(seller, { supplierReview: 'own' });
    render(await sellerPage(params));
    expect(screen.getByText('بررسی پروندهٔ تأمین‌کننده ممکن نشد')).toBeInTheDocument();
    expect(offerLink('تلاش دوباره')).toEqual(params);
    expect(screen.queryByText(supplier.displayName)).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  },
);

it('keeps a draft private on retry after a lost response and rejects a publication receipt', async () => {
  const { fields, form, choice } = await selectSecondPart();
  const draft = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره پیش‌نویس' });
  expect(form.querySelector('button[type="submit"]')).toBe(draft);
  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'test-lost', 'TRANSPORT'))
    .mockResolvedValueOnce(response(saved));
  await act(async () => {
    withSubmitter(draft, () => fireEvent.click(draft));
  });
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(screen.queryByRole('link', { name: reviewLabel })).toBeNull();
  expect(screen.queryByRole('button', { name: 'ثبت و انتشار پیشنهاد' })).toBeNull();
  expect(choice).toBeDisabled();
  expect(new FormData(form).getAll('publish')).toEqual(['no']);
  await act(async () => {
    fireEvent.click(retry);
  });
  await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(screen.getByText('درخواست ذخیرهٔ پیش‌نویس')).toBeInTheDocument();
  expect(callGatewayWrite).toHaveBeenCalledTimes(2);
  for (const [call] of jest.mocked(callGatewayWrite).mock.calls) {
    expect(call.idempotencyKey).toBe(fields.get('submission'));
    expect(call.body).toEqual({ ...terms, publish: false });
  }
});

it('clears both active and unselected terms when a new organization opens the same products', () => {
  jest.clearAllMocks();
  const products = [first, second];
  const view = render(sellerForm(seller, null, products));
  const form = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره پیش‌نویس' }).form!;
  for (const choice of screen.getAllByRole('radio')) {
    fireEvent.click(choice);
    fillTerms(form);
    fireEvent.change(screen.getByRole('textbox', { name: /حداقل تعداد سفارش/ }), {
      target: { value: '۳' },
    });
  }

  const nextSeller = {
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  };
  view.rerender(sellerForm(nextSeller, null, products));
  const priceInput = screen.getByRole('textbox', { name: /قیمت واحد/ });
  expect(priceInput).toBeDisabled();
  for (const choice of screen.getAllByRole('radio')) {
    fireEvent.click(choice);
    expect(priceInput).toBeEnabled();
    expect(priceInput).toHaveValue('');
    expect(screen.getByRole('textbox', { name: /موجودی اعلام‌شده/ })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: /حداقل تعداد سفارش/ })).toHaveValue('۱');
    expect(screen.getByRole('textbox', { name: /زمان تأمین/ })).toHaveValue('');
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('restores each product’s terms on switching and locks the submitted draft after a mismatched reply', async () => {
  const { fields, form, submit, choice } = await selectSecondPart();
  const other = screen.getByRole('radio', { name: /PAD-A/ });
  const preview = screen.getByRole('status', { name: 'راهنمای تعداد سفارش' });
  const minimum = screen.getByRole('textbox', { name: /حداقل تعداد سفارش/ });
  fireEvent.change(minimum, { target: { value: '۳' } });
  expect(preview).toHaveTextContent('از ۳ تا ۴');
  fireEvent.click(other);
  const empty = new FormData(form);
  expect(empty.getAll('productId')).toEqual([first.id]);
  expect(empty.get('unitPriceMinor')).toBe('');
  expect(empty.get('availableQuantity')).toBe('');
  expect(empty.get('minimumQuantity')).toBe('۱');
  expect(empty.get('leadTimeDays')).toBe('');
  expect(preview).toBeEmptyDOMElement();
  expect(form.checkValidity()).toBe(false);

  const otherTerms = {
    unitPriceMinor: '۱۲۳',
    availableQuantity: '۱۱',
    minimumQuantity: '۵',
    leadTimeDays: '۷',
  };
  fillTerms(form, otherTerms);
  fireEvent.click(choice);
  expect(preview).toHaveTextContent('از ۳ تا ۴');
  fireEvent.click(other);
  const restored = new FormData(form);
  for (const [name, value] of Object.entries(otherTerms)) {
    expect(restored.getAll(name)).toEqual([value]);
  }
  fireEvent.click(choice);
  expect(callGatewayWrite).not.toHaveBeenCalled();
  jest
    .mocked(callGatewayWrite)
    .mockResolvedValue(response({ ...saved, productId: first.id, minimumQuantity: 3 }));
  await act(async () => {
    withSubmitter(submit, () => fireEvent.click(submit));
  });
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(choice).toBeDisabled();
  expect(other).toBeDisabled();
  for (const input of within(form).getAllByRole('textbox')) {
    expect(input).toHaveAttribute('readonly');
  }
  expect(new FormData(form).getAll('productId')).toEqual([second.id]);
  await act(async () => {
    fireEvent.click(retry);
  });
  await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(callGatewayWrite).toHaveBeenCalledTimes(2);
  for (const [call] of jest.mocked(callGatewayWrite).mock.calls) {
    expect(call.idempotencyKey).toBe(fields.get('submission'));
    expect(call.body).toEqual({ ...terms, minimumQuantity: 3, publish: true });
  }
});

async function compareAsBuyer(offer: SellerOffer | null): Promise<ReturnType<typeof render>> {
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce(
      response({ items: offer ? [{ ...offer, supplierQualification: 'QUALIFIED' }] : [] }),
    );
  const offers = await fetchOffers(buyer, second.id);
  expect(callGateway).toHaveBeenLastCalledWith(
    expect.objectContaining({
      path: '/v1/products/PRD_B/offers',
      credential: expect.objectContaining({ organizationId: buyer.organizationId }),
    }),
  );
  return render(
    <OffersScreen
      context={TEST_CONTEXT}
      product={{ kind: 'OK', data: second }}
      productId={second.id}
      offers={offers}
      demoMode="SIMULATED"
    />,
  );
}

it('previews the shortfall and checkout range locally until a revision-checked save', async () => {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  const original = { ...saved, minimumQuantity: 5, availableQuantity: 3 };
  const signed = mintSellerForm(seller, original);
  render(<OfferForm csrfToken={seller.csrfToken} offer={original} {...signed} />);
  const preview = screen.getByRole('status', { name: 'راهنمای تعداد سفارش' });
  const stock = screen.getByRole('textbox', { name: /موجودی اعلام‌شده/ });
  const unitPrice = screen.getByRole('textbox', { name: /قیمت واحد/ });
  expect(preview).toHaveTextContent('۲ عدد کم دارید');
  expect(preview).not.toHaveTextContent('تعداد مجاز');

  fireEvent.change(stock, { target: { value: '۸' } });
  expect(preview).toHaveTextContent('از ۵ تا ۸');
  expect(preview).not.toHaveTextContent('کم دارید');
  expect(screen.getByRole('checkbox', { name: /توقف انتشار/ })).toBeDisabled();
  fireEvent.change(unitPrice, { target: { value: String(MAX_AMOUNT_MINOR / 6n) } });
  expect(preview).toHaveTextContent('از ۵ تا ۶');
  const lastPrice = MAX_AMOUNT_MINOR / 5n;
  fireEvent.change(unitPrice, { target: { value: String(lastPrice) } });
  expect(preview).toHaveTextContent('فقط ۵');
  fireEvent.change(unitPrice, { target: { value: String(lastPrice + 1n) } });
  expect(preview).toHaveTextContent('مبلغ حداقل سفارش از سقف مجاز بیشتر است');
  expect(preview).not.toHaveTextContent('تعداد مجاز');
  fireEvent.change(unitPrice, { target: { value: price } });
  expect(preview).toHaveTextContent('از ۵ تا ۸');
  expect(callGatewayWrite).not.toHaveBeenCalled();
  expect(currentSession).not.toHaveBeenCalled();

  jest.mocked(callGatewayWrite).mockRejectedValueOnce(
    new GatewayRequestError(409, 'test-stale', {
      code: 'CONFLICT',
      message: 'Conflict',
      details: [{ path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message: 'Changed' }],
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'ذخیره تغییرات' }));
  expect(await screen.findByText(/پیشنهاد تغییر کرده/)).toBeInTheDocument();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const [patch] = jest.mocked(callGatewayWrite).mock.calls[0]!;
  expect(patch).toMatchObject({
    method: 'PATCH',
    path: '/v1/offers/OFR_1',
    credential: { organizationId: seller.organizationId },
    idempotencyKey: signed.submissionId,
  });
  expect(patch.body).toStrictEqual({ availableQuantity: 8, expectedRevision: original.revision });
});

it('caps a new offer at checkout limits without changing the draft or publish controls', async () => {
  await selectSecondPart();
  const preview = screen.getByRole('status', { name: 'راهنمای تعداد سفارش' });
  const stock = screen.getByRole('textbox', { name: /موجودی اعلام‌شده/ });
  const unitPrice = screen.getByRole('textbox', { name: /قیمت واحد/ });
  const minimum = screen.getByRole('textbox', { name: /حداقل تعداد سفارش/ });
  fireEvent.change(stock, { target: { value: '١٠٠٠٠٠٠٠' } });
  fireEvent.change(unitPrice, { target: { value: '۰' } });
  expect(preview).toHaveTextContent('قیمت واحد باید بیشتر از صفر باشد');
  fireEvent.change(unitPrice, { target: { value: '1e2' } });
  expect(preview).toBeEmptyDOMElement();
  fireEvent.change(unitPrice, { target: { value: '۱' } });
  expect(preview).toHaveTextContent('از ۱ تا ۱٬۰۰۰٬۰۰۰');
  fireEvent.change(minimum, { target: { value: '۱۰۰۰۰۰۱' } });
  expect(preview).toHaveTextContent('حداقل سفارش از سقف');
  fireEvent.change(minimum, { target: { value: '۵' } });
  fireEvent.change(stock, { target: { value: '۰' } });
  expect(preview).toHaveTextContent('۵ عدد کم دارید');
  expect(screen.getByRole('button', { name: 'ذخیره پیش‌نویس' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'ثبت و انتشار پیشنهاد' })).toBeEnabled();
  fireEvent.change(stock, { target: { value: '۸.۵' } });
  expect(preview).toBeEmptyDOMElement();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('locks the withdrawal choice and terms for a retry after a lost response', async () => {
  jest.mocked(currentSession).mockResolvedValue(seller);
  const signed = mintSellerForm(seller, saved);
  render(<OfferForm csrfToken={seller.csrfToken} offer={saved} {...signed} />);
  const toggle = screen.getByRole('checkbox', { name: /توقف انتشار/ });
  const days = screen.getByRole('textbox', { name: /زمان تأمین/ });
  fireEvent.change(days, { target: { value: '۳' } });
  expect(toggle).toBeDisabled();
  fireEvent.change(days, { target: { value: '2' } });
  fireEvent.click(toggle);
  expect(days).toBeDisabled();
  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'test-lost', 'TRANSPORT'));
  fireEvent.click(screen.getByRole('button', { name: 'توقف انتشار' }));
  const retry = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'تلاش دوباره با همین مقادیر',
  });
  expect(toggle).toBeChecked();
  expect(toggle).toBeDisabled();
  const fields = new FormData(retry.form!);
  expect(fields.get('submission')).toBe(signed.submissionId);
  expect(fields.get('withdraw')).toBe('yes');
  expect(fields.has('leadTimeDays')).toBe(false);
});

async function changeVisibility(from: SellerOffer, to: SellerOffer): Promise<void> {
  const signed = mintSellerForm(seller, from);
  const editor = render(<OfferForm csrfToken={seller.csrfToken} offer={from} {...signed} />);
  const withdrawing = to.status === 'DRAFT';
  const toggle = screen.getByRole('checkbox', {
    name: withdrawing ? /توقف انتشار/ : /انتشار پیش‌نویس/,
  });
  fireEvent.click(toggle);
  const submit = screen.getByRole<HTMLButtonElement>('button', {
    name: withdrawing ? 'توقف انتشار' : 'ذخیره و انتشار',
  });
  const fields = new FormData(submit.form!);
  if (withdrawing) {
    expect(fields.has('unitPriceMinor')).toBe(false);
    expect(screen.getByText(/تا انتشار دوباره/)).toBeInTheDocument();
  }
  jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(to));
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).rejects.toThrow('NEXT_REDIRECT');
  const [patch] = jest.mocked(callGatewayWrite).mock.calls.at(-1)!;
  expect(patch).toMatchObject({
    method: 'PATCH',
    path: '/v1/offers/OFR_1',
    credential: { organizationId: seller.organizationId },
    idempotencyKey: signed.submissionId,
  });
  expect(patch.body).toStrictEqual({ status: to.status, expectedRevision: from.revision });
  editor.unmount();
}

it('keeps unsaved terms in the seller tab when previewing the published offer', async () => {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  jest
    .mocked(callGateway)
    .mockReset()
    .mockResolvedValueOnce(
      response({ items: [saved], products: [{ ...second, status: 'ACTIVE' }], nextCursor: null }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));
  render(await sellerPage(boundQuery(seller)));
  fireEvent.click(screen.getByText('ویرایش پیشنهاد'));
  const days = screen.getByRole('textbox', { name: /زمان تأمین/ });
  fireEvent.change(days, { target: { value: '۳' } });
  const preview = screen.getByRole<HTMLAnchorElement>('link', {
    name: /مقایسهٔ پیشنهادهای منتشرشده/,
  });
  expect(preview.target).toBe('_blank');
  expect(preview.hash).toBe(`#offer-${saved.id}`);
  expect(Object.fromEntries(new URL(preview.href).searchParams)).toEqual(
    boundQuery(seller, { from: 'seller-offers', focus: expect.any(String) }),
  );
  const editor = new FormData(days.closest('form')!);
  for (const field of ['csrf', 'submission', 'baseline']) {
    const value = editor.get(field);
    expect(value).toEqual(expect.any(String));
    expect(decodeURIComponent(preview.href)).not.toContain(String(value));
  }
  fireEvent.click(preview);
  expect(days).toHaveValue('۳');
  expect(screen.getByRole('checkbox', { name: /توقف انتشار/ })).toBeDisabled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('removes a withdrawn offer on buyer refresh, refuses the open checkout and restores unchanged terms', async () => {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  const before = await compareAsBuyer(saved);
  expect(screen.getByText(formatMoney(price))).toBeInTheDocument();
  expect(document.getElementById(`offer-${saved.id}`)).toHaveTextContent(formatMoney(price));
  const checkout = new FormData();
  checkout.set('csrf', buyer.csrfToken);
  checkout.set('submission', mintSubmissionId(buyer));
  checkout.set('offerId', saved.id);
  checkout.set('quantity', '1');
  checkout.set(offerStampField(saved.id), stampOffer(buyer, saved));
  before.unmount();

  const draft: SellerOffer = { ...saved, status: 'DRAFT', revision: '2026-10-20T12:00:00.001Z' };
  await changeVisibility(saved, draft);
  const refreshed = await compareAsBuyer(null);
  expect(screen.getByText('هیچ پیشنهادی منتشر نشده')).toBeInTheDocument();
  expect(screen.queryByText(formatMoney(price))).toBeNull();
  expect(document.getElementById(`offer-${saved.id}`)).toBeNull();
  refreshed.unmount();

  jest.mocked(currentSession).mockResolvedValueOnce(buyer);
  jest.mocked(callGateway).mockResolvedValueOnce(response({ simulated: true }));
  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(
      new GatewayRequestError(404, 'test-gone', { code: 'NOT_FOUND', message: 'Not found' }),
    );
  await expect(submitPlaceOrder({ kind: 'IDLE' }, checkout)).resolves.toMatchObject({
    kind: 'NOT_FOUND',
  });
  expect(callGatewayWrite).toHaveBeenLastCalledWith(
    expect.objectContaining({
      path: '/v1/orders',
      credential: expect.objectContaining({ organizationId: buyer.organizationId }),
      idempotencyKey: checkout.get('submission'),
      body: { lines: [{ offerId: saved.id, offerVersion: saved.version, quantity: 1 }] },
    }),
  );

  const restored = { ...saved, revision: '2026-10-20T12:00:00.002Z' };
  await changeVisibility(draft, restored);
  await compareAsBuyer(restored);
  expect(screen.getByText(formatMoney(price))).toBeInTheDocument();
  expect(screen.getByText('۲ روز')).toBeInTheDocument();
});

const receiptLabel = 'افزودن کالای دریافتی به موجودی';
const prefillLabel = /پر کردن تعداد دریافتی برای حداقل سفارش/;

function renderReceiptForm(offer: SellerOffer): void {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  render(
    <OfferForm csrfToken={seller.csrfToken} offer={offer} {...mintSellerForm(seller, offer)} />,
  );
}

function openReceipt(offer: SellerOffer): HTMLInputElement {
  renderReceiptForm(offer);
  fireEvent.click(screen.getByRole('checkbox', { name: receiptLabel }));
  return screen.getByRole('textbox', { name: /تعداد دریافتی/ });
}

it.each([8, 9])('offers only manual receipts when stock %i meets the minimum of eight', (stock) => {
  renderReceiptForm({ ...saved, availableQuantity: stock, minimumQuantity: 8 });
  expect(screen.queryByRole('button', { name: prefillLabel })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: receiptLabel }));
  expect(screen.getByRole('textbox', { name: /تعداد دریافتی/ })).toHaveValue('');
  expect(screen.queryByRole('button', { name: prefillLabel })).not.toBeInTheDocument();
});

it('preserves manual edits and fills an empty receipt with ungrouped editable digits', () => {
  renderReceiptForm({ ...saved, availableQuantity: 0, minimumQuantity: 1200 });
  const withdraw = screen.getByRole('checkbox', { name: /توقف انتشار/ });
  fireEvent.click(withdraw);
  expect(screen.queryByRole('button', { name: prefillLabel })).not.toBeInTheDocument();
  fireEvent.click(withdraw);
  const stock = screen.getByRole('textbox', { name: /موجودی اعلام‌شده/ });
  fireEvent.change(stock, { target: { value: '۳' } });
  expect(screen.queryByRole('button', { name: prefillLabel })).not.toBeInTheDocument();
  fireEvent.change(stock, { target: { value: '۰' } });
  fireEvent.click(screen.getByRole('checkbox', { name: receiptLabel }));
  const input = screen.getByRole('textbox', { name: /تعداد دریافتی/ });
  fireEvent.click(screen.getByRole('button', { name: prefillLabel }));
  expect(input).toHaveValue('۱۲۰۰');
  fireEvent.change(input, { target: { value: '۹' } });
  expect(screen.queryByRole('button', { name: prefillLabel })).not.toBeInTheDocument();
  expect(screen.getByRole('status', { name: 'راهنمای تعداد سفارش' })).toHaveTextContent(
    'موجودی پس از دریافت ۹ عدد',
  );
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('blocks invalid receipts and sums beyond the declaration limit without falling back to saved stock', () => {
  const input = openReceipt({ ...saved, availableQuantity: 9_999_998 });
  const submit = screen.getByRole('button', { name: 'ذخیره تغییرات' });
  const preview = screen.getByRole('status', { name: 'راهنمای تعداد سفارش' });
  expect(submit).toBeDisabled();
  fireEvent.change(input, { target: { value: '٢' } });
  expect(preview).toHaveTextContent('موجودی پس از دریافت ۱۰٬۰۰۰٬۰۰۰ عدد');
  expect(submit).toBeEnabled();
  for (const value of ['۳', '۰', '-1', '۱.۵', '1e2', '99999999999999999999']) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(preview).toBeEmptyDOMElement();
    expect(submit).toBeDisabled();
    expect(new FormData(input.form!).has('availableQuantity')).toBe(false);
    fireEvent.click(submit);
  }
  fireEvent.click(screen.getByRole('checkbox', { name: receiptLabel }));
  expect(screen.getByRole('textbox', { name: /موجودی اعلام‌شده/ })).toHaveValue('۹۹۹۹۹۹۸');
  expect(currentSession).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('prefills the shortfall for review and refuses a stale stock-only save without retrying', async () => {
  renderReceiptForm({ ...saved, availableQuantity: 3, minimumQuantity: 8 });
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره تغییرات' });
  const key = new FormData(save.form!).get(SUBMISSION_FIELD);
  const prefill = screen.getByRole('button', { name: prefillLabel });
  expect(prefill).toHaveTextContent('۵ عدد');
  fireEvent.click(prefill);
  const input = screen.getByRole('textbox', { name: /تعداد دریافتی/ });
  expect(input).toHaveFocus();
  expect(input).toHaveValue('۵');
  expect(screen.getByRole('checkbox', { name: receiptLabel })).toBeChecked();
  expect(screen.getByRole('textbox', { name: /قیمت واحد/ })).toHaveValue('۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
  expect(screen.getByRole('status', { name: 'راهنمای تعداد سفارش' })).toHaveTextContent(
    'موجودی پس از دریافت ۸ عدد',
  );
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
  expect(currentSession).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  jest.mocked(callGatewayWrite).mockRejectedValueOnce(
    new GatewayRequestError(409, 'test-stale', {
      code: 'CONFLICT',
      message: 'Conflict',
      details: [{ path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message: 'Changed' }],
    }),
  );
  fireEvent.click(save);
  expect(await screen.findByText(/پیشنهاد تغییر کرده/)).toBeInTheDocument();
  expect(save).toBeDisabled();
  expect(input).toHaveAttribute('readonly');
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const [patch] = jest.mocked(callGatewayWrite).mock.calls[0]!;
  expect(patch).toMatchObject({
    method: 'PATCH',
    path: '/v1/offers/OFR_1',
    credential: { organizationId: seller.organizationId },
    idempotencyKey: key,
  });
  expect(patch.body).toStrictEqual({
    availableQuantity: 8,
    expectedRevision: saved.revision,
  });
});

it('retries an uncertain receipt with the same absolute stock, revision and key', async () => {
  const input = openReceipt({ ...saved, availableQuantity: 2, minimumQuantity: 5 });
  fireEvent.change(input, { target: { value: '۳' } });
  const key = new FormData(input.form!).get(SUBMISSION_FIELD);
  const lost = new GatewayOutcomeUnknownError(503, 'test-lost', 'TRANSPORT');
  jest.mocked(callGatewayWrite).mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
  fireEvent.click(screen.getByRole('button', { name: 'ذخیره تغییرات' }));
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(input).toHaveAttribute('readonly');
  expect(screen.getByRole('checkbox', { name: receiptLabel })).toBeDisabled();
  fireEvent.click(retry);
  await screen.findByRole('button', { name: 'تلاش دوباره با همین مقادیر' });
  expect(callGatewayWrite).toHaveBeenCalledTimes(2);
  for (const [patch] of jest.mocked(callGatewayWrite).mock.calls) {
    expect(patch.idempotencyKey).toBe(key);
    expect(patch.body).toStrictEqual({ availableQuantity: 5, expectedRevision: saved.revision });
  }
});

async function confirmedFilters(
  fields: FormData,
  expected: Record<string, string>,
): Promise<Record<string, string>> {
  const redirect = await submitSellerOffer({ kind: 'IDLE' }, fields).catch(
    (error: Error & { digest: string }) => {
      expect(error.message).toBe('NEXT_REDIRECT');
      return error.digest.split(';')[2];
    },
  );
  if (typeof redirect !== 'string') throw new Error('Missing redirect');
  const url = new URL(redirect, 'http://portal.test');
  expect(url.origin + url.pathname).toBe('http://portal.test/marketplace/offers');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual({
    ...boundQuery(seller, expected),
    saved: expect.any(String),
    [FLASH_PARAM]: expect.any(String),
  });
  return params;
}

const draftSearch = 'لنت &ctx=ORG_B';

async function openDraft(filters: Record<string, string>): Promise<FormData> {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  jest.mocked(callGatewayWrite).mockReset();
  jest
    .mocked(callGateway)
    .mockReset()
    .mockResolvedValueOnce(response({ items: [{ ...saved, status: 'DRAFT' }], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const view = render(await sellerPage(boundQuery(seller, { ...filters, cursor: 'OFR_2' })));
  fireEvent.click(screen.getByText('ویرایش پیشنهاد'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'انتشار پیش‌نویس برای خریداران' }));
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره و انتشار' });
  const fields = new FormData(button.form!);
  view.unmount();
  return fields;
}

const savedLinkLabel = 'مشاهدهٔ پیشنهاد ذخیره‌شده';

it('reopens only the published draft and returns to the original filters without replaying the write', async () => {
  const filters = { status: 'DRAFT', offerQ: draftSearch, productId: saved.productId };
  const fields = await openDraft(filters);
  const published = { ...saved, revision: '2026-10-20T12:00:00.001Z' };
  jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(published));
  const params = await confirmedFilters(fields, filters);
  const reads = jest
    .mocked(callGateway)
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const view = render(await sellerPage(params));
  const focus = offerLink(savedLinkLabel);
  expect(focus).toEqual(boundQuery(seller, { focus: params.saved }));
  const payload = JSON.parse(Buffer.from(focus.focus!.split('.')[0]!, 'base64url').toString());
  expect(payload).toEqual({
    offerId: saved.id,
    productId: saved.productId,
    filters,
    exp: expect.any(Number),
  });

  const sibling = { ...published, id: 'OFR_3' };
  reads
    .mockResolvedValueOnce(response({ items: [sibling], nextCursor: sibling.id }))
    .mockResolvedValueOnce(
      response({ items: [{ ...sibling, id: 'OFR_2' }, published], nextCursor: null }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(await sellerPage({ ...focus, status: 'SUSPENDED', offerQ: sibling.id }));
  expect(reads.mock.calls[4]![0]).toMatchObject({
    path: '/v1/offers?q=OFR_1&productId=PRD_B',
    credential: { organizationId: seller.organizationId },
  });
  expect(reads.mock.calls[5]![0].path).toBe('/v1/offers?q=OFR_1&productId=PRD_B&cursor=OFR_3');
  expect(screen.getByText(saved.id)).toBeInTheDocument();
  expect(screen.getAllByText('ویرایش پیشنهاد')).toHaveLength(1);
  expect(screen.queryByText(/OFR_[23]/)).not.toBeInTheDocument();
  expect(screen.queryByText('درخواست شما ثبت شد')).not.toBeInTheDocument();
  const back = offerLink('بازگشت به فهرست پیشنهادها');
  expect(back).toEqual(boundQuery(seller, filters));
  reads
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(await sellerPage(back));
  expect(reads.mock.calls[7]![0].path).toBe(
    '/v1/offers?' +
      new URLSearchParams({
        status: filters.status,
        q: filters.offerQ,
        productId: filters.productId,
      }),
  );
  expect(screen.queryByRole('link', { name: savedLinkLabel })).not.toBeInTheDocument();

  const other = {
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  };
  jest.mocked(currentSession).mockResolvedValue(other);
  reads
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(await sellerPage(focus));
  expect(reads.mock.calls[9]![0]).toMatchObject({
    path: '/v1/offers',
    credential: { organizationId: other.organizationId },
  });
  expect(screen.queryByText(saved.id)).not.toBeInTheDocument();
  view.rerender(await sellerPage(boundQuery(other, focus)));
  expect(reads).toHaveBeenCalledTimes(11);
  expect(screen.queryByText('ویرایش پیشنهاد')).not.toBeInTheDocument();
  expect(screen.queryByText(formatMoney(price))).not.toBeInTheDocument();
  expect(screen.queryByText('بازگشت به فهرست پیشنهادها')).not.toBeInTheDocument();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

const continueLabel = 'ادامهٔ جست‌وجوی پیشنهاد ذخیره‌شده';

async function openContinuation(): Promise<{
  view: ReturnType<typeof render>;
  next: Record<string, string>;
  published: SellerOffer;
}> {
  const filters = { status: 'DRAFT', offerQ: draftSearch, productId: saved.productId };
  const fields = await openDraft(filters);
  const published = { ...saved, revision: '2026-10-20T12:00:00.001Z' };
  jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(published));
  const { saved: focus } = await confirmedFilters(fields, filters);
  const reads = jest.mocked(callGateway).mockClear();
  for (const id of ['OFR_5', 'OFR_4', 'OFR_3']) {
    reads.mockResolvedValueOnce(response({ items: [{ ...published, id }], nextCursor: id }));
  }
  const view = render(await sellerPage(boundQuery(seller, { focus })));
  const path = '/v1/offers?q=OFR_1&productId=PRD_B';
  expect(reads.mock.calls.map(([request]) => request.path)).toEqual([
    path,
    path + '&cursor=OFR_5',
    path + '&cursor=OFR_4',
  ]);
  expect(screen.queryByText('نمایش پیشنهاد ذخیره‌شده ممکن نشد')).not.toBeInTheDocument();
  expect(screen.queryByText(/OFR_|ویرایش پیشنهاد|درخواست شما ثبت شد/)).not.toBeInTheDocument();
  expect(screen.queryByText(formatMoney(price))).not.toBeInTheDocument();
  expect(offerLink('بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(seller, filters));
  const next = offerLink(continueLabel, '/marketplace/offers/continue');
  expect(next).toEqual(boundQuery(seller, { focus, resume: expect.any(String) }));
  expect(JSON.parse(Buffer.from(next.resume!.split('.')[0]!, 'base64url').toString())).toEqual({
    offerId: published.id,
    productId: published.productId,
    cursor: 'OFR_3',
    exp: expect.any(Number),
  });
  return { view, next, published };
}

it('resumes on page four and shows only the exact publication without republishing', async () => {
  const { view, next, published } = await openContinuation();
  const reads = jest
    .mocked(callGateway)
    .mockResolvedValueOnce(
      response({
        items: [{ ...published, id: 'OFR_2' }, published],
        nextCursor: published.id,
      }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));
  view.rerender(
    await sellerPage(
      {
        ...next,
        cursor: 'OFR_9',
        offerQ: 'OFR_2',
        productId: first.id,
        status: 'DRAFT',
      },
      ContinueOfferPage,
    ),
  );
  expect(reads.mock.calls[3]![0]).toMatchObject({
    path: '/v1/offers?q=OFR_1&productId=PRD_B&cursor=OFR_3',
    credential: { organizationId: seller.organizationId },
  });
  expect(reads).toHaveBeenCalledTimes(5);
  expect(screen.getByText(saved.id)).toBeInTheDocument();
  expect(screen.getAllByText('ویرایش پیشنهاد')).toHaveLength(1);
  expect(screen.queryByText(/OFR_2|درخواست شما ثبت شد/)).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: continueLabel })).not.toBeInTheDocument();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('ends the resumed search only after exhausting the remaining results', async () => {
  const { view, next } = await openContinuation();
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce(response({ items: [{ ...saved, id: 'OFR_2' }], nextCursor: null }));
  view.rerender(await sellerPage(next, ContinueOfferPage));
  expect(screen.getByText('این پیشنهاد در نتایج فعلی پیدا نشد.')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: continueLabel })).not.toBeInTheDocument();
  expect(screen.queryByText(/OFR_|ویرایش پیشنهاد/)).not.toBeInTheDocument();
  expect(callGateway).toHaveBeenCalledTimes(4);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('offers a read-only restart when the resumed anchor is stale', async () => {
  const { view, next } = await openContinuation();
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(400, 'test-stale'));
  view.rerender(await sellerPage(next, ContinueOfferPage));
  expect(offerLink('جست‌وجو از ابتدا')).toEqual(boundQuery(seller, { focus: next.focus }));
  expect(screen.queryByRole('link', { name: continueLabel })).not.toBeInTheDocument();
  expect(callGateway).toHaveBeenCalledTimes(4);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('rejects altered, ambiguous or transplanted continuations before reading', async () => {
  const { view, next } = await openContinuation();
  const target = { offerId: saved.id, productId: saved.productId, filters: {} };
  for (const params of [
    { resume: next.resume },
    { ...next, resume: next.resume + 'x' },
    { ...next, resume: [next.resume!, next.resume!] },
    { ...next, resume: next.focus },
    { ...next, focus: signPayload(seller, 'seller-offer-link', target, -1) },
    ...[{ offerId: 'OFR_9' }, { productId: first.id }].map((change) => ({
      ...next,
      focus: signPayload(seller, 'seller-offer-link', { ...target, ...change }, 60),
    })),
  ]) {
    view.rerender(await sellerPage(boundQuery(seller, params), ContinueOfferPage));
    expect(screen.queryByText('بازگشت به فهرست پیشنهادها')).not.toBeInTheDocument();
  }
  expect(callGateway).toHaveBeenCalledTimes(3);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('rejects a previous organization’s continuation even beside a valid new focus', async () => {
  const { view, next } = await openContinuation();
  const other = {
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  };
  jest.mocked(currentSession).mockResolvedValue(other);
  const focus = signPayload(
    other,
    'seller-offer-link',
    {
      offerId: saved.id,
      productId: saved.productId,
      filters: {},
    },
    60,
  );
  view.rerender(await sellerPage(boundQuery(other, { ...next, focus }), ContinueOfferPage));
  expect(screen.queryByText(/OFR_|ویرایش پیشنهاد/)).not.toBeInTheDocument();
  expect(screen.queryByText(formatMoney(price))).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: continueLabel })).not.toBeInTheDocument();
  expect(callGateway).toHaveBeenCalledTimes(3);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('rejects altered links and never substitutes another offer or accepts a mixed tenant page', async () => {
  const filters = { status: 'DRAFT' };
  const fields = await openDraft(filters);
  jest
    .mocked(callGatewayWrite)
    .mockResolvedValueOnce(response({ ...saved, revision: '2026-10-20T12:00:00.001Z' }));
  const { saved: token } = await confirmedFilters(fields, filters);
  const view = render(await sellerPage(boundQuery(seller, { focus: token + 'x' })));
  expect(callGateway).toHaveBeenCalledTimes(2);
  const focus = boundQuery(seller, { focus: token });
  const sibling = { ...saved, id: 'OFR_2' };
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce(response({ items: [sibling], nextCursor: null }))
    .mockResolvedValueOnce(
      response({
        items: [saved, { ...sibling, supplierOrganizationId: 'ORG_B' }],
        nextCursor: null,
      }),
    );
  view.rerender(await sellerPage(focus));
  expect(screen.getByText('نمایش پیشنهاد ذخیره‌شده ممکن نشد')).toBeInTheDocument();
  expect(screen.queryByText(sibling.id)).not.toBeInTheDocument();
  view.rerender(await sellerPage(focus));
  expect(screen.getByText('دریافت پیشنهاد ممکن نشد')).toBeInTheDocument();
  expect(screen.queryByText(/OFR_/)).not.toBeInTheDocument();
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it.each([
  { status: 'DRAFT', offerQ: draftSearch },
  { status: 'DRAFT', offerQ: '' },
  { status: '', offerQ: draftSearch },
])(
  'refreshes the first matching page after publishing with $status / $offerQ',
  async ({ status, offerQ }) => {
    const filters: Record<string, string> = status ? { status } : {};
    const fields = await openDraft({ ...filters, offerQ: `  ${offerQ}  ` });
    const published = { ...saved, revision: '2026-10-20T12:00:00.001Z' };
    jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(published));
    const params = await confirmedFilters(fields, { ...filters, ...(offerQ && { offerQ }) });
    expect(callGatewayWrite).toHaveBeenCalledTimes(1);
    expect(jest.mocked(callGatewayWrite).mock.calls[0]![0].body).toStrictEqual({
      status: 'PUBLISHED',
      expectedRevision: saved.revision,
    });
    const reads = jest
      .mocked(callGateway)
      .mockResolvedValueOnce(response({ items: status ? [] : [published], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const view = render(await sellerPage(params));
    const query = new URLSearchParams({ ...filters, ...(offerQ && { q: offerQ }) });
    expect(reads.mock.calls[2]![0].path).toBe('/v1/offers?' + query);
    expect(screen.getByText('درخواست شما ثبت شد')).toBeInTheDocument();
    if (status) {
      expect(screen.queryByText(saved.id)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'پیش‌نویس' })).toHaveAttribute(
        'aria-current',
        'page',
      );
    } else {
      expect(screen.getByText(saved.id)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: savedLinkLabel })).not.toBeInTheDocument();
    }
    view.unmount();

    const other = {
      ...seller,
      organizationId: 'ORG_B',
      accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
    };
    prepareSearch();
    jest.mocked(currentSession).mockResolvedValue(other);
    render(await sellerPage(params));
    expect(reads.mock.calls[0]![0]).toMatchObject({
      path: '/v1/offers',
      credential: { organizationId: other.organizationId },
    });
    expect(screen.queryByText('درخواست شما ثبت شد')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(draftSearch)).not.toBeInTheDocument();
  },
);

it('rejects forged return fields, altered signed search and another tenant before writing', async () => {
  const fields = await openDraft({ status: 'DRAFT', offerQ: draftSearch });
  for (const field of ['status', 'offerQ', 'cursor', 'ctx', 'returnTo']) {
    fields.set(field, '//other.test');
    await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).resolves.toEqual({ kind: 'INVALID' });
    fields.delete(field);
  }
  const stamp = String(fields.get(BASELINE_FIELD));
  const [body, signature] = stamp.split('.');
  const original = Buffer.from(body!, 'base64url').toString();
  expect(original).toContain(draftSearch);
  const changed = Buffer.from(original.replace(draftSearch, 'other')).toString('base64url');
  fields.set(BASELINE_FIELD, changed + '.' + signature);
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).resolves.toEqual({ kind: 'STALE' });
  fields.set(BASELINE_FIELD, stamp);
  jest.mocked(currentSession).mockResolvedValue({
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  });
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).resolves.toEqual({ kind: 'STALE' });
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([0, 2])(
  'keeps stock %i visible until explicit save and reopens the filtered list without a stale cursor',
  async (initial) => {
    jest.clearAllMocks();
    jest.mocked(currentSession).mockResolvedValue(seller);
    const target = initial + 3;
    const original = { ...saved, availableQuantity: initial, minimumQuantity: target };
    const query = { status: 'LOW_STOCK', offerQ: second.sku, productId: second.id };
    const reads = jest
      .mocked(callGateway)
      .mockReset()
      .mockResolvedValueOnce(response({ items: [original], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const page = await SellerOffersPage({
      searchParams: Promise.resolve(boundQuery(seller, { ...query, cursor: 'OFR_2' })),
    });
    expect(reads.mock.calls[0]?.[0].path).toBe(
      '/v1/offers?status=LOW_STOCK&q=PAD-B&productId=PRD_B&cursor=OFR_2',
    );
    const view = render(<>{(page.props as { children: ReactNode }).children}</>);
    fireEvent.click(screen.getByText('ویرایش پیشنهاد'));
    const stock = screen.getByRole<HTMLInputElement>('textbox', { name: /موجودی اعلام‌شده/ });
    if (initial === 0) {
      expect(stock).toHaveValue('۰');
      fireEvent.change(stock, { target: { value: '۳' } });
      expect(screen.getByRole('checkbox', { name: receiptLabel })).toBeDisabled();
    } else {
      expect(stock).toHaveValue('۲');
      const preview = screen.getByRole('status', { name: 'راهنمای تعداد سفارش' });
      expect(preview).toHaveTextContent('۳ عدد کم دارید');
      fireEvent.click(screen.getByRole('checkbox', { name: receiptLabel }));
      const input = screen.getByRole('textbox', { name: /تعداد دریافتی/ });
      fireEvent.change(input, { target: { value: '۱' } });
      expect(preview).toHaveTextContent('۲ عدد کم دارید');
      fireEvent.change(input, { target: { value: '۳' } });
      expect(preview).toHaveTextContent('موجودی پس از دریافت ۵ عدد');
      expect(preview).toHaveTextContent('فقط ۵ عدد');
      expect(preview).not.toHaveTextContent('کم دارید');
      expect(screen.getByRole('checkbox', { name: /توقف انتشار/ })).toBeDisabled();
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    }
    expect(screen.getByText(original.id)).toBeInTheDocument();
    expect(callGatewayWrite).not.toHaveBeenCalled();

    const form = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیره تغییرات' }).form!;
    const submit = jest.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submit, { once: true });
    fireEvent.click(screen.getByRole('button', { name: 'ذخیره تغییرات' }));
    expect(submit).toHaveBeenCalledTimes(1);
    const fields = new FormData(form);
    jest.mocked(callGatewayWrite).mockResolvedValueOnce(
      response({
        ...original,
        availableQuantity: target,
        revision: '2026-10-20T12:00:00.001Z',
      }),
    );
    const params = await confirmedFilters(fields, query);
    expect(callGatewayWrite).toHaveBeenCalledTimes(1);
    const [patch] = jest.mocked(callGatewayWrite).mock.calls[0]!;
    expect(patch).toMatchObject({
      method: 'PATCH',
      path: '/v1/offers/OFR_1',
      credential: { organizationId: seller.organizationId },
      idempotencyKey: fields.get(SUBMISSION_FIELD),
    });
    expect(patch.body).toStrictEqual({
      availableQuantity: target,
      expectedRevision: original.revision,
    });
    view.unmount();
    reads
      .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const refreshed = await SellerOffersPage({ searchParams: Promise.resolve(params) });
    render(<>{(refreshed.props as { children: ReactNode }).children}</>);
    expect(reads.mock.calls[2]?.[0].path).toBe(
      '/v1/offers?status=LOW_STOCK&q=PAD-B&productId=PRD_B',
    );
    expect(screen.getByText('درخواست شما ثبت شد')).toBeInTheDocument();
    expect(screen.getByText('پیشنهادی با این عبارت پیدا نشد')).toBeInTheDocument();
    expect(screen.queryByText(original.id)).not.toBeInTheDocument();
  },
);

it('shortens delivery from seven days to two on the next buyer comparison', async () => {
  jest.clearAllMocks();
  jest.mocked(currentSession).mockResolvedValue(seller);
  const original = { ...saved, leadTimeDays: 7, version: 4 };
  const before = await compareAsBuyer(original);
  expect(screen.getByText('۷ روز')).toBeInTheDocument();
  before.unmount();

  const signed = mintSellerForm(seller, original);
  const editor = render(<OfferForm csrfToken={seller.csrfToken} offer={original} {...signed} />);
  const days = screen.getByRole<HTMLInputElement>('textbox', { name: /زمان تأمین/ });
  expect(days).toHaveValue('۷');
  fireEvent.change(days, { target: { value: '۲' } });
  const fields = new FormData(days.form!);
  const updated = {
    ...original,
    leadTimeDays: 2,
    version: 5,
    revision: '2026-10-20T12:00:00.001Z',
  };
  jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(updated));
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).rejects.toThrow('NEXT_REDIRECT');
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  const [patch] = jest.mocked(callGatewayWrite).mock.calls[0]!;
  expect(patch).toMatchObject({
    method: 'PATCH',
    path: '/v1/offers/OFR_1',
    credential: { organizationId: seller.organizationId },
    idempotencyKey: signed.submissionId,
  });
  expect(patch.body).toStrictEqual({
    leadTimeDays: 2,
    expectedVersion: original.version,
    expectedRevision: original.revision,
  });
  editor.unmount();

  await compareAsBuyer(updated);
  expect(callGateway).toHaveBeenCalledTimes(2);
  expect(screen.getByText('۲ روز')).toBeInTheDocument();
  expect(screen.queryByText('۷ روز')).not.toBeInTheDocument();
  expect(screen.getByText(formatMoney(price))).toBeInTheDocument();
});

it('publishes the selected second part, shows its exact price to the buyer and refuses another seller’s edit', async () => {
  const { view, fields } = await selectSecondPart();
  jest.mocked(callGatewayWrite).mockResolvedValueOnce(response(saved));
  await expect(submitSellerOffer({ kind: 'IDLE' }, fields)).rejects.toThrow('NEXT_REDIRECT');
  expect(callGatewayWrite).toHaveBeenCalledWith(
    expect.objectContaining({
      path: '/v1/offers',
      method: 'POST',
      idempotencyKey: fields.get('submission'),
      body: { ...terms, publish: true },
    }),
  );
  view.unmount();

  await compareAsBuyer(saved);
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(second.name);
  expect(screen.getByText(formatMoney(price))).toBeInTheDocument();

  const other = {
    ...seller,
    organizationId: 'ORG_B',
    accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
  };
  expect(() => mintSellerForm(other, saved)).toThrow('Invalid seller scope');
  const edit = mintSellerForm(seller, saved);
  const forged = new FormData();
  forged.set('csrf', other.csrfToken);
  forged.set('submission', edit.submissionId);
  forged.set('baseline', edit.stamp);
  forged.set('unitPriceMinor', price);
  forged.set('availableQuantity', '4');
  forged.set('leadTimeDays', '۷');
  jest.mocked(currentSession).mockResolvedValue(other);
  await expect(submitSellerOffer({ kind: 'IDLE' }, forged)).resolves.toEqual({ kind: 'STALE' });
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});
