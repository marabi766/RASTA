import { Component, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { refuseBeforeBody } from '@/server/request-gate';
import { drawnOffer, stampOffer } from '@/server/offer-stamp';
import { mintSubmissionId } from '@/server/submission';
import { TEST_CONTEXT } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import { sealSession, type WebSession } from '@/server/session';
import type { Offer } from '@/server/marketplace';

import { formatMoney } from '@/lib/format';
import {
  markAccountOpen,
  purgeAllUnresolvedOrders,
  purgeForeignUnresolvedOrders,
} from '@/lib/unresolved-order';

import { PlaceOrderForm, type PlaceOrderFormProps } from './PlaceOrderForm';
import type { PlaceOrderFormState } from './place-order-form-state';
import { OTHER_PERSON as OTHER_PERSON_TAG, bindingOf, keyFor } from '@/test/unresolved-binding';
import { QUARANTINE_TITLE } from '@/app/UnresolvedQuarantine';
import { OFFER_CHANGED_MESSAGE } from '@/lib/place-order-fields';

/**
 * What survives a reload, the sort form's GET navigation, a call the gate
 * refuses and a re-login — with the real `useActionState`, the real storage
 * module and, for the expired session, the real request gate in front of the
 * action. Only the action's own body is scripted: it is the one thing a
 * component test cannot run.
 */

const submit = jest.fn<Promise<PlaceOrderFormState>, [PlaceOrderFormState, FormData]>();
/** `GET /auth/session`, which the form asks only after a send whose call itself failed. */
const sessionProbe = jest.fn<Promise<{ status: number }>, [string]>();
jest.mock('./place-order-actions', () => ({
  submitPlaceOrder: (previous: PlaceOrderFormState, form: FormData) => submit(previous, form),
}));

// A plain anchor: `next/link`'s viewport prefetch updates state outside `act`, which is noise here.
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const SECRET = 'a-session-secret-that-is-long-enough-to-be-one';
const SESSION_MAX_AGE = 3600;

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: SECRET,
  WEB_SESSION_MAX_AGE_SECONDS: String(SESSION_MAX_AGE),
});

const SESSION: WebSession = {
  subject: 'user-1',
  username: 'buyer',
  organizationId: 'ORG-DEH-0001',
  accessToken: 'access-token-value-AAA',
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value-BBB',
  csrfToken: 'csrf-token-value-CCC',
  issuedAt: Math.floor(Date.now() / 1000),
};

const OFFER: Offer = {
  id: 'OFR_1',
  productId: 'PRD_1',
  supplierOrganizationId: 'ORG-DEH-0002',
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 2,
  version: 1,
  supplierQualification: 'UNAVAILABLE',
};

const KEY = 'sub_KEYKEYKEYKEYKEYKEYKEYKEYKEYKEYKEYKEYKEYKE';
const PAGE_KEY = 'sub_PAGEPAGEPAGEPAGEPAGEPAGEPAGEPAGEPAGEPAGEPA';

const LOGIN_1 = bindingOf('owner-1', 'login-1');
const LOGIN_2 = bindingOf('owner-1', 'login-2');
const OTHER_PERSON = bindingOf('owner-2', 'login-9', OTHER_PERSON_TAG);
/** Where the page's own entry for PRD_1 is kept: this person, this organization. */
const STORAGE_KEY = keyFor('rasta.unresolved-order.', LOGIN_1, 'PRD_1'); // gitleaks:allow

function pageProps(overrides: Partial<PlaceOrderFormProps> = {}): PlaceOrderFormProps {
  return {
    offers: [OFFER],
    offerStamps: { [OFFER.id]: `stamp-${OFFER.id}` },
    csrfToken: SESSION.csrfToken,
    // A page load mints a new id every time: this is the id a reload would send.
    submissionId: PAGE_KEY,
    context: TEST_CONTEXT,
    newOrderHref: '/marketplace/PRD_1',
    productId: 'PRD_1',
    binding: LOGIN_1,
    sessionMaxAgeSeconds: SESSION_MAX_AGE,
    ...overrides,
  };
}

/** A page load: the form mounts, then looks in storage. */
function loadPage(overrides: Partial<PlaceOrderFormProps> = {}) {
  return render(<PlaceOrderForm {...pageProps(overrides)} />);
}

function fillAndSend(container: HTMLElement) {
  fireEvent.change(container.querySelector('select[name="offerId"]') as HTMLSelectElement, {
    target: { value: 'OFR_1' },
  });
  fireEvent.change(container.querySelector('[name="quantity"]') as HTMLInputElement, {
    target: { value: '3' },
  });
  return act(async () => {
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
  });
}

function retry(container: HTMLElement) {
  return act(async () => {
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
  });
}

const UNCONFIRMED: PlaceOrderFormState = {
  kind: 'UNCONFIRMED',
  correlationId: 'COR_ORIGINAL',
  submissionId: KEY,
  values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
};

function stored(): Record<string, unknown> | null {
  const raw = window.sessionStorage.getItem(STORAGE_KEY);
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

function plant(overrides: Record<string, unknown> = {}, binding = LOGIN_1) {
  window.sessionStorage.setItem(
    keyFor('rasta.unresolved-order.', binding, 'PRD_1'),
    JSON.stringify({
      v: 2,
      submissionId: KEY,
      values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
      correlationId: 'COR_ORIGINAL',
      savedAt: Date.now(),
      owner: binding.owner,
      session: binding.session,
      ...overrides,
    }),
  );
}

/** What Next's client throws when the portal's gate answers an action POST with JSON. */
const UNEXPECTED_RESPONSE = 'An unexpected response was received from the server.';

/**
 * The action POST as the real gate sees it: `Next-Action` header, a session
 * cookie, and nothing else of the portal in front of the action.
 */
function postThroughGate(cookie: string | undefined): void {
  const headers: Record<string, string> = { 'next-action': 'abc', 'content-length': '300' };
  const refusal = refuseBeforeBody({
    method: 'POST',
    pathname: '/marketplace/PRD_1',
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    sessionCookie: cookie,
    maxBytesRaw: undefined,
    sessionConfig: () => ({ secret: SECRET, maxAgeSeconds: SESSION_MAX_AGE }),
  });
  if (refusal) throw new Error(UNEXPECTED_RESPONSE);
}

class Catch extends Component<{ children: ReactNode; onError: (error: unknown) => void }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

beforeEach(() => {
  submit.mockReset();
  sessionProbe.mockReset();
  sessionProbe.mockResolvedValue({ status: 204 });
  global.fetch = ((url: string) => sessionProbe(url)) as unknown as typeof fetch;
  window.sessionStorage.clear();
  markAccountOpen();
});

it('keeps both missing offers disabled until a fresh page reads the offers', async () => {
  const second = { ...OFFER, id: 'OFR_2' };
  const props = {
    offers: [OFFER, second],
    offerStamps: { OFR_1: 'stamp-OFR_1', OFR_2: 'stamp-OFR_2' },
  };
  const { container, unmount } = loadPage(props);
  // The actual action returns the same submission id after each 404.
  for (const offerId of [OFFER.id, second.id]) {
    submit.mockResolvedValueOnce({
      kind: 'NOT_FOUND',
      submissionId: PAGE_KEY,
      values: { offerId, quantity: '3', offerStamp: `stamp-${offerId}` },
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: offerId } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '۳' } });
    const button = screen.getByRole('button', { name: 'ثبت سفارش' });
    expect(button).toBeEnabled();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(stored()).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue(offerId);
    expect(screen.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
  }
  expect(submit).toHaveBeenCalledTimes(2);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: OFFER.id } });
  expect(screen.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
  expect(screen.queryByText(/جمع برآوردی:/)).toBeNull();
  expect(container.querySelectorAll('option[value]:not([value=""]):disabled')).toHaveLength(2);
  unmount();
  loadPage(props);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: OFFER.id } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '3' } });
  expect(screen.getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
});

it('does not send an offer different from the one in the estimate', async () => {
  const { container } = loadPage({
    offers: [OFFER, { ...OFFER, id: 'OFR_2', unitPriceMinor: '500000' }],
    offerStamps: { OFR_1: 'stamp-OFR_1', OFR_2: 'stamp-OFR_2' },
  });
  const select = screen.getByRole<HTMLSelectElement>('combobox');
  fireEvent.change(select, { target: { value: OFFER.id } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '۳' } });
  expect(screen.getByRole('button')).toBeEnabled();
  // A browser-restored value without a change event leaves the summary stale.
  select.value = 'OFR_2';
  submit.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'COR_1' });
  await retry(container);
  expect(submit).not.toHaveBeenCalled();
  expect(stored()).toBeNull();
});

it.each([
  ['a stock refusal', 'سفارش با شرایط کنونی این پیشنهاد جور نیست'],
  ['a version conflict without field details', OFFER_CHANGED_MESSAGE],
])('requires a new read after %s instead of resending the stale estimate', async (_, message) => {
  submit.mockResolvedValueOnce({
    kind: 'INVALID',
    submissionId: PAGE_KEY,
    values: UNCONFIRMED.values,
    fieldErrors: {},
    message,
  });
  const { container } = loadPage();
  await fillAndSend(container);
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.queryByText(/جمع برآوردی:/)).toBeNull();
  expect(screen.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
  expect(screen.getByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toHaveAttribute(
    'href',
    '/marketplace/PRD_1',
  );
  await retry(container);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(stored()).toBeNull();
});

it('blocks even a form submit below the minimum, then sends the Persian minimum once', async () => {
  const { container } = loadPage({ offers: [{ ...OFFER, minimumQuantity: 10 }] });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: OFFER.id } });
  const quantity = screen.getByRole('textbox');
  const button = screen.getByRole('button', { name: 'ثبت سفارش' });
  fireEvent.change(quantity, { target: { value: '1' } });
  expect(button).toBeDisabled();
  // Exercise the form's submit guard independently of the disabled button.
  await retry(container);
  expect(submit).not.toHaveBeenCalled();
  expect(stored()).toBeNull();

  fireEvent.change(quantity, { target: { value: '۱۰' } });
  expect(button).toBeEnabled();
  expect(container).toHaveTextContent(`جمع برآوردی: ${formatMoney('3000000')}`);
  submit.mockRejectedValueOnce(new Error('lost response'));
  await act(async () => {
    fireEvent.click(button);
  });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(stored()).toMatchObject({
    submissionId: PAGE_KEY,
    values: { ...UNCONFIRMED.values, quantity: '10' },
  });
});

it.each([
  { change: 'price', patch: { unitPriceMinor: '500000' }, total: '1500000', days: '۵' },
  { change: 'delivery', patch: { leadTimeDays: 60 }, total: '900000', days: '۶۰' },
])(
  'discards a stale stamp and requires a new choice after a $change change',
  async ({ patch, total, days }) => {
    submit.mockResolvedValueOnce({
      kind: 'OFFER_CHANGED',
      correlationId: 'COR_STALE',
      reviewQuantity: '3',
    });
    const { container, unmount } = loadPage();
    await fillAndSend(container);
    expect(container).toHaveTextContent(OFFER_CHANGED_MESSAGE);
    expect(container).toHaveTextContent('قیمت یا زمان تحویل این پیشنهاد تغییر کرده است');
    expect(container).toHaveTextContent('COR_STALE');
    expect(container.querySelector('form')).toBeNull();
    const refresh = screen.getByRole<HTMLAnchorElement>('link', { name: 'دیدن دوبارهٔ پیشنهادها' });
    expect(refresh).toHaveAttribute('href', `/marketplace/PRD_1?quantity=3&ctx=${TEST_CONTEXT}`);
    expect(refresh).toHaveAttribute('referrerpolicy', 'no-referrer');
    const quantity = new URL(refresh.href).searchParams.get('quantity');
    expect(stored()).toBeNull();
    unmount();

    const refreshed = loadPage({
      initialQuantity: quantity ?? '',
      submissionId: KEY,
      offers: [{ ...OFFER, version: 2, ...patch }],
      offerStamps: { [OFFER.id]: 'stamp-new' },
    });
    const button = screen.getByRole('button', { name: 'ثبت سفارش' });
    expect(screen.getByRole('textbox')).toHaveValue('3');
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(button).toBeDisabled();
    expect(submit).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: OFFER.id } });
    expect(refreshed.container).toHaveTextContent(`زمان تحویل: ${days} روز`);
    expect(refreshed.container).toHaveTextContent(`جمع برآوردی: ${formatMoney(total)}`);
    expect(button).toBeEnabled();
    submit.mockRejectedValueOnce(new Error('lost response'));
    await act(async () => {
      fireEvent.click(button);
    });
    expect(submit).toHaveBeenCalledTimes(2);
    const sent = submit.mock.calls[1]![1];
    expect(sent.get('submission')).toBe(KEY);
    expect(sent.get('quantity')).toBe('3');
    expect(sent.get('offerStamp:OFR_1')).toBe('stamp-new');
  },
);

it('withholds the repricing link without an organization context', async () => {
  submit.mockResolvedValueOnce({
    kind: 'OFFER_CHANGED',
    correlationId: 'COR_STALE',
    reviewQuantity: '3',
  });
  const { container } = loadPage({ context: undefined });
  await fillAndSend(container);
  expect(container).toHaveTextContent(OFFER_CHANGED_MESSAGE);
  expect(screen.queryByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toBeNull();
  expect(container.querySelector('form')).toBeNull();
  expect(stored()).toBeNull();
});

describe('the record is a precondition of sending, and logout is final (r6)', () => {
  it('storage that refuses the PENDING entry: the action is never called, a fixed text is shown', async () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      const { container } = loadPage();
      await fillAndSend(container);

      expect(submit).not.toHaveBeenCalled();
      expect(screen.getByText(/سفارش ارسال نشد/)).toBeInTheDocument();
      expect(screen.getByText(/مرورگر دیگری/)).toBeInTheDocument();
    } finally {
      setItem.mockRestore();
    }
  });

  it('unavailable storage (the property itself throws): the action is never called', async () => {
    const getter = jest.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    try {
      const { container } = loadPage();
      await fillAndSend(container);

      expect(submit).not.toHaveBeenCalled();
      expect(screen.getByText(/سفارش ارسال نشد/)).toBeInTheDocument();
    } finally {
      getter.mockRestore();
    }
  });

  it('pending send → logout purge → UNCONFIRMED arrives: nothing is stored', async () => {
    let answer!: (state: PlaceOrderFormState) => void;
    submit.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container } = loadPage();
    await fillAndSend(container);
    expect(stored()).toMatchObject({ pending: true });

    purgeAllUnresolvedOrders();
    expect(stored()).toBeNull();

    await act(async () => answer(UNCONFIRMED));

    // Nothing of the order is stored again; only the content-free marker of its unknown outcome stays.
    expect(stored()).toBeNull();
    expect(Object.keys(window.sessionStorage)).toEqual([
      expect.stringMatching(/^rasta\.unresolved-order\.!q\./),
    ]);
  });
});

describe('an unresolved order survives a navigation (F1)', () => {
  it('is remembered the moment the first send comes back unconfirmed, with no token or session value', async () => {
    submit.mockResolvedValueOnce(UNCONFIRMED);
    // The action answers for the submission it was sent (`place-order-actions.ts`).
    const { container } = loadPage({ submissionId: KEY });
    await fillAndSend(container);

    expect(screen.getByText(/ممکن است سفارش ثبت شده باشد/)).toBeInTheDocument();
    expect(stored()).toMatchObject({
      submissionId: KEY,
      values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
      correlationId: 'COR_ORIGINAL',
    });
    const raw = window.sessionStorage.getItem(STORAGE_KEY) ?? '';
    for (const secret of [
      SESSION.accessToken,
      SESSION.refreshToken,
      SESSION.csrfToken,
      SESSION.subject,
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('a reload shows the uncertainty view again, with the original key — not the new page’s', async () => {
    submit.mockResolvedValueOnce(UNCONFIRMED);
    const first = loadPage({ submissionId: KEY });
    await fillAndSend(first.container);
    first.unmount();

    const reloaded = loadPage();
    await waitFor(() =>
      expect(screen.getByText(/ممکن است سفارش ثبت شده باشد/)).toBeInTheDocument(),
    );
    expect(reloaded.container.querySelector('[name="submission"]')).toHaveValue(KEY);
    expect(reloaded.container.querySelector('[name="offerId"]')).toHaveValue('OFR_1');
    expect(reloaded.container.querySelector('[name="quantity"]')).toHaveValue('3');
    expect(screen.getByText(/COR_ORIGINAL/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
  });

  it('the sort form’s navigation is a reload too: another page id, the same remembered key', async () => {
    plant();
    const { container } = loadPage({
      submissionId: 'sub_SORTSORTSORTSORTSORTSORTSORTSORTSORTSORT00',
    });
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
    expect(container.querySelector('[name="submission"]')).not.toHaveValue(PAGE_KEY);
  });

  it('resends the original signed stamp and submission after a full remount and reprice', async () => {
    const buyer = { ...SESSION, accessToken: actingAccessToken('ORG-DEH-0001') };
    const submissionId = mintSubmissionId(buyer);
    const stamp = stampOffer(buyer, OFFER);
    submit.mockRejectedValueOnce(new Error('lost response'));
    const first = loadPage({ submissionId, offerStamps: { [OFFER.id]: stamp } });
    await fillAndSend(first.container);
    first.unmount();

    const updated = { ...OFFER, version: 2, unitPriceMinor: '500000' };
    const second = loadPage({
      submissionId: mintSubmissionId(buyer),
      offers: [updated],
      offerStamps: { [OFFER.id]: stampOffer(buyer, updated) },
    });
    expect(screen.queryByRole('combobox')).toBeNull();
    submit.mockRejectedValueOnce(new Error('retry response lost'));
    await retry(second.container);
    expect(submit).toHaveBeenCalledTimes(2);
    const form = submit.mock.calls[1]![1];
    expect(form.get('submission')).toBe(submissionId);
    expect(form.get('quantity')).toBe('3');
    const restored = form.get('offerStamp:OFR_1');
    expect(restored).toBe(stamp);
    expect(drawnOffer(buyer, restored, OFFER.id)?.version).toBe(OFFER.version);
  });

  it('a refresh after a lost response restores the first key and stamp despite a reprice', async () => {
    submit.mockRejectedValueOnce(new Error('lost response'));
    const first = render(<PlaceOrderForm {...pageProps()} />);
    await fillAndSend(first.container);
    first.rerender(
      <PlaceOrderForm
        {...pageProps({
          submissionId: KEY,
          offers: [{ ...OFFER, version: 2, unitPriceMinor: '500000' }],
          offerStamps: { [OFFER.id]: 'stamp-new' },
        })}
      />,
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText(/ممکن است سفارش ثبت شده باشد/)).toBeInTheDocument();
    submit.mockResolvedValueOnce({ ...UNCONFIRMED, submissionId: PAGE_KEY, retryRefused: true });
    await retry(first.container);
    expect(screen.queryByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toBeNull();
    expect(submit).toHaveBeenCalledTimes(2);
    const form = submit.mock.calls[1]![1];
    expect(form.get('submission')).toBe(PAGE_KEY);
    expect(form.get('offerId')).toBe(OFFER.id);
    expect(form.get('quantity')).toBe('3');
    expect(form.get('offerStamp:OFR_1')).toBe('stamp-OFR_1');
    expect(stored()).toMatchObject({ submissionId: PAGE_KEY, values: UNCONFIRMED.values });
  });

  it('cannot start a second order while a retry is in flight', async () => {
    plant();
    let answer!: (state: PlaceOrderFormState) => void;
    submit.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container } = loadPage();
    await retry(container);
    expect(screen.queryByRole('link', { name: 'شروع سفارش تازه' })).toBeNull();
    expect(screen.getByRole('button')).toBeDisabled();
    await act(async () => answer({ ...UNCONFIRMED, retryRefused: true }));
    expect(screen.getByRole('link', { name: 'شروع سفارش تازه' })).toBeInTheDocument();
    expect(stored()).toMatchObject({ submissionId: KEY });
  });

  it('removes a legacy stamp but keeps the unresolved order and attempt across reloads', () => {
    const savedAt = Date.now();
    const attempt = 'a'.repeat(32);
    plant({
      v: 1,
      savedAt,
      attempt,
      values: { ...UNCONFIRMED.values, offerStamp: 'legacy-stamp' },
    });
    const first = loadPage();
    expect(screen.getByText(/اطلاعات پیشنهاد اولیه/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(stored()).toMatchObject({
      submissionId: KEY,
      savedAt,
      attempt,
      correlationId: 'COR_ORIGINAL',
      values: { ...UNCONFIRMED.values, offerStamp: '' },
    });
    first.unmount();
    loadPage();
    expect(screen.getByText(/COR_ORIGINAL/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps an unanswered legacy send visible if storage refuses the cleanup', () => {
    plant({ v: 1, pending: true, correlationId: null });
    const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      loadPage();
      expect(write).toHaveBeenCalled();
      expect(screen.getByText(/اطلاعات پیشنهاد اولیه/)).toBeInTheDocument();
      expect(screen.queryByRole('button')).toBeNull();
      expect(stored()).toMatchObject({ submissionId: KEY, pending: true });
    } finally {
      write.mockRestore();
    }
  });

  it('does not substitute a fresh stamp for a legacy request without one', () => {
    plant({ values: { offerId: 'OFR_1', quantity: '3' } });
    loadPage();
    expect(screen.getByText(/ممکن است سفارش ثبت شده باشد/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(stored()).toMatchObject({ submissionId: KEY });
  });

  it('a retry sends the remembered key and values', async () => {
    plant();
    submit.mockResolvedValueOnce({ ...UNCONFIRMED, retryUnknown: true });
    const { container } = loadPage();
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
    await retry(container);

    const [previous, form] = submit.mock.calls[0] as [PlaceOrderFormState, FormData];
    expect(previous).toMatchObject({ kind: 'UNCONFIRMED', submissionId: KEY });
    expect(form.get('submission')).toBe(KEY);
    expect(form.get('offerId')).toBe('OFR_1');
    expect(form.get('quantity')).toBe('3');
  });

  it('«start a new order» forgets it, and the next page is a blank form', async () => {
    plant();
    const { container, unmount } = loadPage();
    const link = await screen.findByRole('link', { name: 'شروع سفارش تازه' });
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);

    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    unmount();

    const next = loadPage();
    expect(next.container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(screen.queryByText(/ممکن است سفارش ثبت شده باشد/)).toBeNull();
    expect(container).toBeDefined();
  });

  it('a successful retry (the action redirects) forgets it', async () => {
    plant();
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;push;/orders/ORD_1?placed=1;307;',
    });
    submit.mockRejectedValueOnce(redirect);
    const caught = jest.fn();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { container } = render(
        <Catch onError={caught}>
          <PlaceOrderForm {...pageProps()} />
        </Catch>,
      );
      await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
      await retry(container);
    } finally {
      spy.mockRestore();
    }

    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    // Rethrown untouched, so the router can follow it.
    expect(caught).toHaveBeenCalledWith(redirect);
  });

  it('keeps it after a refused retry: a refusal proves nothing about the first request', async () => {
    plant();
    submit.mockResolvedValueOnce({ ...UNCONFIRMED, retryRefused: true });
    const { container } = loadPage();
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
    await retry(container);

    expect(screen.getByText(/ارسال دوباره رد شد/)).toBeInTheDocument();
    expect(stored()).toMatchObject({ submissionId: KEY, correlationId: 'COR_ORIGINAL' });
  });

  it('keeps the unresolved warning without an unbound shortcut when the page tag is absent', async () => {
    plant();
    loadPage({ context: undefined });
    expect(await screen.findByText(/ممکن است سفارش ثبت شده باشد/)).toBeVisible();
    expect(screen.queryByRole('link', { name: /فهرست سفارش/ })).toBeNull();
    expect(stored()).toMatchObject({ submissionId: KEY });
    expect(submit).not.toHaveBeenCalled();
  });

  it('after a re-login the stored id is shown but cannot be sent, and the orders list comes first', async () => {
    plant({}, LOGIN_1);
    const { container } = loadPage({ binding: LOGIN_2 });

    await waitFor(() =>
      expect(screen.getByText(/در نشست پیشین فرستاده شده بود/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/COR_ORIGINAL/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /فهرست سفارش/ })).toHaveAttribute(
      'href',
      `/orders?role=BUYER&ctx=${TEST_CONTEXT}`,
    );
    expect(screen.queryByRole('button')).toBeNull();
    // Still remembered: only «start a new order» or a successful order clears it.
    expect(stored()).not.toBeNull();
    expect(container.querySelector('[name="submission"]')).toHaveValue(KEY);
    expect(submit).not.toHaveBeenCalled();
  });

  it('another person’s entry is not shown — this person is warned instead — and the account boundary reduces it to a content-free marker', async () => {
    plant({}, OTHER_PERSON);
    const theirs = keyFor('rasta.unresolved-order.', OTHER_PERSON, 'PRD_1');
    const { container } = loadPage();

    // The device quarantine (PR 405 review 2, F1): no fresh order over an unknown outcome.
    await waitFor(() => expect(screen.queryByText(QUARANTINE_TITLE)).not.toBeNull());
    expect(container.querySelector('[name="submission"]')).toBeNull();
    expect(screen.queryByText(/ممکن است سفارش ثبت شده باشد/)).toBeNull();
    // `AccountBoundary` on this person's first page.
    purgeForeignUnresolvedOrders({ person: LOGIN_1.person, legacy: [] });
    expect(window.sessionStorage.getItem(theirs)).toBeNull();
    expect(Object.keys(window.sessionStorage)).toEqual([
      expect.stringMatching(/^rasta\.unresolved-order\.!q\./),
    ]);
  });

  it('an entry older than the session lifetime is reduced to a marker that holds, never removed outright', async () => {
    plant({ savedAt: Date.now() - (SESSION_MAX_AGE + 5) * 1000 });
    loadPage();

    await waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull());
    expect(Object.keys(window.sessionStorage)).toEqual([
      expect.stringMatching(/^rasta\.unresolved-order\.!q\./),
    ]);
  });

  it.each([
    ['not JSON', 'not json'],
    ['the wrong shape', JSON.stringify({ v: 1, submissionId: 'x' })],
    ['a submission id that is not one', JSON.stringify({ v: 1, submissionId: '<img src=x>' })],
  ])('an entry that is %s is never shown, kept as it is, and holds', async (_name, raw) => {
    window.sessionStorage.setItem(STORAGE_KEY, raw);
    const { container } = loadPage();
    await waitFor(() => expect(screen.queryByText(QUARANTINE_TITLE)).not.toBeNull());
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(raw);
    expect(container.innerHTML).not.toContain('<img src=x>');
  });

  it('is kept per product', async () => {
    plant();
    const { container } = loadPage({ productId: 'PRD_2' });
    await Promise.resolve();
    expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(stored()).not.toBeNull();
  });

  describe('when storage is unavailable', () => {
    afterEach(() => jest.restoreAllMocks());

    it('does not place an order it cannot remember (r6), and the page still loads', async () => {
      jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError');
      });
      jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
        throw new Error('SecurityError');
      });
      submit.mockResolvedValueOnce(UNCONFIRMED);

      const { container } = loadPage();
      expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
      await fillAndSend(container);

      expect(submit).not.toHaveBeenCalled();
      expect(screen.getByText(/سفارش ارسال نشد/)).toBeInTheDocument();
    });

    it('works when there is no sessionStorage at all', async () => {
      const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get: () => {
          throw new Error('SecurityError');
        },
      });
      try {
        const { container } = loadPage();
        expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
      } finally {
        if (original) Object.defineProperty(window, 'sessionStorage', original);
      }
    });
  });
});

describe('a session that ended behind an unresolved order (F2)', () => {
  const EXPIRED = sealSession({ ...SESSION, issuedAt: 1_000 }, SECRET);

  // The portal's own answer behind the same cookie: the session has ended.
  beforeEach(() => sessionProbe.mockResolvedValue({ status: 401 }));

  it('the real gate refuses the action POST, and the uncertainty view stays with its original data', async () => {
    plant();
    // The real gate in front of the action: an expired cookie never reaches it.
    submit.mockImplementation(async () => {
      postThroughGate(EXPIRED);
      throw new Error('the action must not run behind a refused gate');
    });
    const { container } = loadPage();
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));

    await retry(container);

    expect(submit).toHaveBeenCalledTimes(1);
    expect(sessionProbe).toHaveBeenCalledWith('/auth/session');
    expect(screen.getByText(/نشست شما پایان یافته است. دوباره وارد شوید/)).toBeInTheDocument();
    expect(screen.getByText(/فهرست سفارش‌ها را\s*ببینید/)).toBeInTheDocument();
    expect(screen.getByText(/COR_ORIGINAL/)).toBeInTheDocument();
    expect(screen.getAllByText(/ممکن است سفارش ثبت شده باشد/).length).toBeGreaterThan(0);
    // Nothing to re-send with, until the person signs in again.
    expect(screen.queryByRole('button')).toBeNull();
    expect(stored()).toMatchObject({ submissionId: KEY });
  });

  it('the same refusal happens for a missing cookie', async () => {
    plant();
    submit.mockImplementation(async () => {
      postThroughGate(undefined);
      throw new Error('the action must not run behind a refused gate');
    });
    const { container } = loadPage();
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
    await retry(container);
    expect(screen.getByText(/نشست شما پایان یافته است/)).toBeInTheDocument();
  });

  it('survives the re-login: the new login sees the order, and cannot re-send the old key', async () => {
    plant();
    submit.mockImplementation(async () => {
      postThroughGate(EXPIRED);
      throw new Error('unreachable');
    });
    const first = loadPage();
    await waitFor(() =>
      expect(first.container.querySelector('[name="submission"]')).toHaveValue(KEY),
    );
    await retry(first.container);
    first.unmount();

    // Signed in again: a new page, a new login's tags.
    submit.mockReset();
    const second = loadPage({ binding: LOGIN_2 });
    await waitFor(() =>
      expect(screen.getByText(/در نشست پیشین فرستاده شده بود/)).toBeInTheDocument(),
    );
    expect(second.container.querySelector('[name="submission"]')).toHaveValue(KEY);
    expect(screen.queryByRole('button')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('a first send the gate refuses is uncertain too: nothing says the order did not commit', async () => {
    submit.mockImplementation(async () => {
      postThroughGate(EXPIRED);
      throw new Error('unreachable');
    });
    const { container } = loadPage();
    await fillAndSend(container);

    expect(screen.getAllByText(/ممکن است سفارش ثبت شده باشد/).length).toBeGreaterThan(0);
    // `/auth/session` says 401 behind the same cookie: ended, and said so.
    expect(screen.getByText(/نشست شما پایان یافته است/)).toBeInTheDocument();
    expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(stored()).toMatchObject({ submissionId: PAGE_KEY });
  });
});

/**
 * A call that itself fails says nothing about the session: only `/auth/session`
 * answering 401 does. Anything else — its 503 for a refresh unavailable for now,
 * a 204, no answer — leaves the order unknown with its retry, which sends the
 * same key and the same body (the dispute form's rule, PR 319 review 1,
 * finding 4 and review 2, finding 3).
 */
describe('a send whose call fails while the session has not been said to end', () => {
  const LOST = () => Promise.reject(new Error(UNEXPECTED_RESPONSE));

  it.each([
    ['/auth/session answers 503 (refresh unavailable)', () => Promise.resolve({ status: 503 })],
    ['/auth/session answers 204', () => Promise.resolve({ status: 204 })],
    ['/auth/session gets no answer', () => Promise.reject(new TypeError('network'))],
  ])(
    'a retry: %s → unknown, the retry stays and resends the same request',
    async (_name, probe) => {
      plant();
      submit.mockImplementationOnce(LOST);
      sessionProbe.mockImplementationOnce(probe);
      const { container } = loadPage();
      await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));

      await retry(container);

      expect(sessionProbe).toHaveBeenCalledWith('/auth/session');
      expect(screen.getByText(/ارسال دوباره نیز نتیجهٔ روشنی نداشت/)).toBeInTheDocument();
      expect(screen.queryByText(/نشست شما پایان یافته است/)).toBeNull();
      expect(screen.getByText(/COR_ORIGINAL/)).toBeInTheDocument();
      expect(stored()).toMatchObject({ submissionId: KEY });

      // The retry is kept, and it is the same request: same key, same body.
      submit.mockImplementationOnce(LOST);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' }));
      });
      expect(submit).toHaveBeenCalledTimes(2);
      const resent = submit.mock.calls[1]![1];
      expect(resent.get('submission')).toBe(KEY);
      expect(resent.get('offerId')).toBe('OFR_1');
      expect(resent.get('quantity')).toBe('3');
    },
  );

  it('a first send while /auth/session answers 503: unconfirmed with its retry, not ended', async () => {
    submit.mockImplementationOnce(LOST);
    sessionProbe.mockResolvedValueOnce({ status: 503 });
    const { container } = loadPage();
    await fillAndSend(container);

    expect(screen.getAllByText(/ممکن است سفارش ثبت شده باشد/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/نشست شما پایان یافته است/)).toBeNull();
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeInTheDocument();
    expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(stored()).toMatchObject({ submissionId: PAGE_KEY });
  });

  it('a first send while /auth/session answers 401: unconfirmed, the session ended, no retry', async () => {
    submit.mockImplementationOnce(LOST);
    sessionProbe.mockResolvedValueOnce({ status: 401 });
    const { container } = loadPage();
    await fillAndSend(container);

    expect(screen.getAllByText(/ممکن است سفارش ثبت شده باشد/).length).toBeGreaterThan(0);
    expect(screen.getByText(/نشست شما پایان یافته است/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(stored()).toMatchObject({ submissionId: PAGE_KEY });
  });
});

describe('an order is remembered before it is sent (F1)', () => {
  it('is in storage while the first send is still in flight, PENDING and without a correlation id', async () => {
    let answer: (state: PlaceOrderFormState) => void = () => undefined;
    submit.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container } = loadPage();
    await fillAndSend(container);

    expect(stored()).toMatchObject({
      submissionId: PAGE_KEY,
      values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
      correlationId: null,
      pending: true,
    });
    await act(async () => answer({ kind: 'FORBIDDEN', correlationId: 'COR_F' }));
  });

  it('a reload while the first send is in flight restores the uncertainty view with the same key', async () => {
    let answer: (state: PlaceOrderFormState) => void = () => undefined;
    submit.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = loadPage();
    await fillAndSend(first.container);
    first.unmount();

    // The reload: a new page id, the old send's outcome unknown.
    const reloaded = loadPage({ submissionId: 'sub_RELOADRELOADRELOADRELOADRELOADRELOADRELO' });
    await waitFor(() =>
      expect(screen.getByText(/ممکن است سفارش ثبت شده باشد/)).toBeInTheDocument(),
    );
    expect(reloaded.container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(reloaded.container.querySelector('[name="offerId"]')).toHaveValue('OFR_1');
    expect(reloaded.container.querySelector('[name="quantity"]')).toHaveValue('3');
    expect(screen.queryByText(/کد پیگیری/)).toBeNull();
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
    // The abandoned send finally ends (its page is gone); a transition left open would block later actions.
    await act(async () => answer({ kind: 'FORBIDDEN', correlationId: 'COR_F' }));
  });

  it('a transport rejection of the first send is the uncertainty view with the same key, kept in storage', async () => {
    submit.mockRejectedValueOnce(new Error('network down'));
    const { container } = loadPage();
    await fillAndSend(container);

    expect(screen.getAllByText(/ممکن است سفارش ثبت شده باشد/).length).toBeGreaterThan(0);
    expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(stored()).toMatchObject({ submissionId: PAGE_KEY, pending: true });

    // And the retry is the same key.
    submit.mockResolvedValueOnce({ ...UNCONFIRMED, submissionId: PAGE_KEY, retryUnknown: true });
    await retry(container);
    const [, form] = submit.mock.calls[1] as [PlaceOrderFormState, FormData];
    expect(form.get('submission')).toBe(PAGE_KEY);
    expect(form.get('quantity')).toBe('3');
  });

  it('the answer to the first send adds the correlation id and drops the PENDING marker', async () => {
    submit.mockResolvedValueOnce({ ...UNCONFIRMED, submissionId: PAGE_KEY });
    const { container } = loadPage();
    await fillAndSend(container);

    expect(stored()).toMatchObject({ submissionId: PAGE_KEY, correlationId: 'COR_ORIGINAL' });
    expect(stored()).not.toHaveProperty('pending');
  });

  it.each([
    ['a refusal of the form', { kind: 'FORBIDDEN', correlationId: 'COR_F' } as const],
    ['no session', { kind: 'REFUSED', reason: 'NO_SESSION' } as const],
  ])('%s settles it: nothing stays in storage', async (_name, answer) => {
    submit.mockResolvedValueOnce(answer);
    const { container } = loadPage();
    await fillAndSend(container);
    expect(stored()).toBeNull();
  });

  it('a successful first send (the action redirects) leaves nothing', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;push;/orders/ORD_1?placed=1;307;',
    });
    submit.mockRejectedValueOnce(redirect);
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { container } = render(
        <Catch onError={() => undefined}>
          <PlaceOrderForm {...pageProps()} />
        </Catch>,
      );
      await fillAndSend(container);
    } finally {
      spy.mockRestore();
    }
    expect(stored()).toBeNull();
  });

  it('a form the action would refuse before sending anything is not remembered', async () => {
    submit.mockResolvedValueOnce({
      kind: 'INVALID',
      submissionId: PAGE_KEY,
      values: { offerId: 'OFR_1', quantity: 'abc', offerStamp: 'stamp-OFR_1' },
      fieldErrors: { quantity: 'x' },
      message: null,
    });
    const { container } = loadPage();
    fireEvent.change(container.querySelector('[name="quantity"]') as HTMLInputElement, {
      target: { value: 'abc' },
    });
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    expect(stored()).toBeNull();
  });
});

describe('what is remembered is what was sent (F2)', () => {
  it('a quantity typed with leading zeros is remembered as the count, and survives a reload', async () => {
    submit.mockRejectedValueOnce(new Error('network down'));
    const first = loadPage();
    fireEvent.change(first.container.querySelector('select[name="offerId"]') as HTMLSelectElement, {
      target: { value: 'OFR_1' },
    });
    fireEvent.change(first.container.querySelector('[name="quantity"]') as HTMLInputElement, {
      target: { value: '00000000000000003' },
    });
    await act(async () => {
      fireEvent.submit(first.container.querySelector('form') as HTMLFormElement);
    });

    expect(stored()).toMatchObject({
      values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
    });
    first.unmount();

    const reloaded = loadPage();
    await waitFor(() =>
      expect(reloaded.container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY),
    );
    expect(reloaded.container.querySelector('[name="quantity"]')).toHaveValue('3');
    expect(stored()).not.toBeNull();
  });

  it('Persian digits are remembered as Latin ones', async () => {
    submit.mockRejectedValueOnce(new Error('network down'));
    const { container } = loadPage();
    fireEvent.change(container.querySelector('select[name="offerId"]') as HTMLSelectElement, {
      target: { value: 'OFR_1' },
    });
    fireEvent.change(container.querySelector('[name="quantity"]') as HTMLInputElement, {
      target: { value: '۰۰۳' },
    });
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    expect(stored()).toMatchObject({ values: { quantity: '3' } });
  });

  it('an entry an earlier build wrote with the text as typed is restored as the count, not deleted', async () => {
    plant({
      values: { offerId: 'OFR_1', quantity: '00000000000000003', offerStamp: 'stamp-OFR_1' },
    });
    const { container } = loadPage();
    await waitFor(() => expect(container.querySelector('[name="submission"]')).toHaveValue(KEY));
    expect(container.querySelector('[name="quantity"]')).toHaveValue('3');
    expect(stored()).not.toBeNull();
  });

  it('a quantity the action could never have accepted is never restored — kept as it is, and holds', async () => {
    plant({ values: { offerId: 'OFR_1', quantity: '0', offerStamp: 'stamp-OFR_1' } });
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    loadPage();
    await waitFor(() => expect(screen.queryByText(QUARANTINE_TITLE)).not.toBeNull());
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(raw);
  });
});

describe('an organization switch while an answer is out (task 100)', () => {
  const IN_A = bindingOf('owner-A', 'login-A');
  const IN_B = bindingOf('owner-B', 'login-B');
  const PREFIX = 'rasta.unresolved-order.';
  /** A route as every page draws it: its tree keyed to the organization (`actingScope`). */
  const route = (binding: typeof IN_A, organization: string, submissionId: string) => (
    <div key={`organization:${organization}`}>
      <PlaceOrderForm {...pageProps({ binding, submissionId })} />
    </div>
  );

  it('A’s late answer is kept as A’s, and never drawn on — or stored for — the page now drawn for B', async () => {
    let answer: (state: PlaceOrderFormState) => void = () => undefined;
    submit.mockImplementation(
      () =>
        new Promise<PlaceOrderFormState>((resolve) => {
          answer = resolve;
        }),
    );
    const { container, rerender } = render(route(IN_A, 'A', KEY));
    await fillAndSend(container);
    expect(window.sessionStorage.getItem(keyFor(PREFIX, IN_A, 'PRD_1'))).not.toBeNull();

    // A refresh re-rendered the route for B while A's send was still out.
    rerender(route(IN_B, 'B', PAGE_KEY));
    await act(async () => {
      answer(UNCONFIRMED);
    });

    expect(screen.queryByText(/ممکن است سفارش ثبت شده باشد/)).toBeNull();
    expect(container.querySelector('[name="submission"]')).toHaveValue(PAGE_KEY);
    expect(window.sessionStorage.getItem(keyFor(PREFIX, IN_B, 'PRD_1'))).toBeNull();
    // A's own, still in doubt, kept for A to reconcile.
    expect(
      JSON.parse(window.sessionStorage.getItem(keyFor(PREFIX, IN_A, 'PRD_1')) ?? 'null'),
    ).toMatchObject({ submissionId: KEY, correlationId: 'COR_ORIGINAL', owner: 'owner-A' });
  });
});
