import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { fireEvent, render, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { formatMoney } from '@/lib/format';
import type { Offer } from '@/server/marketplace';
import { TEST_CONTEXT } from '@/test/page-context';

import { PlaceOrderForm } from './PlaceOrderForm';
import type { PlaceOrderFormState } from './place-order-form-state';
import { bindingOf } from '@/test/unresolved-binding';

/**
 * `PlaceOrderForm`, in every state its own action can put it in. Same technique
 * as `top-up-form.spec.tsx`: `useActionState` is stubbed so a state can be
 * rendered directly without a server action running.
 */

let currentState: PlaceOrderFormState = { kind: 'IDLE' };
let pending = false;

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useActionState: () => [currentState, '/marketplace/PRD_1#action', pending] as const,
  };
});

const CSRF = 'csrf-token-for-this-session';
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';
const BUYER_ORDERS = `/orders?role=BUYER&ctx=${TEST_CONTEXT}`;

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

afterEach(() => {
  currentState = { kind: 'IDLE' };
  pending = false;
});

function renderForm(
  state: PlaceOrderFormState = { kind: 'IDLE' },
  isPending = false,
  firstOffer: Offer = OFFER,
  supplierName = 'فروشنده یک',
) {
  currentState = state;
  pending = isPending;
  return render(
    <PlaceOrderForm
      offers={[
        firstOffer,
        {
          ...OFFER,
          id: 'OFR_2',
          supplierOrganizationId: 'ORG-DEH-0003',
          unitPriceMinor: '9007199254740993',
        },
      ]}
      product={{ name: 'فیلتر', sku: 'SKU-1', unit: 'عدد' }}
      supplierNames={{ 'ORG-DEH-0002': supplierName, 'ORG-DEH-0003': 'فروشنده دو' }}
      offerStamps={Object.fromEntries(
        [OFFER, { ...OFFER, id: 'OFR_2', supplierOrganizationId: 'ORG-DEH-0003' }].map((o) => [
          o.id,
          `stamp-${o.id}`,
        ]),
      )}
      csrfToken={CSRF}
      submissionId={SUBMISSION}
      context={TEST_CONTEXT}
      newOrderHref="/marketplace/PRD_1"
      productId="PRD_1"
      binding={bindingOf('owner-tag', 'session-tag')}
      sessionMaxAgeSeconds={3600}
    />,
  );
}

describe('PlaceOrderForm', () => {
  it('updates the exact estimate and seller when the offer or quantity changes', () => {
    const { getByRole, container } = renderForm();
    const summary = within(getByRole('region', { name: 'خلاصهٔ سفارش' }));
    const select = getByRole('combobox');
    const quantity = getByRole('textbox');
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    fireEvent.change(select, { target: { value: 'OFR_1' } });
    fireEvent.change(quantity, { target: { value: '۳' } });
    expect(summary.getByText(/فروشنده یک/)).toBeInTheDocument();
    expect(summary.getByText('SKU-1', { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
    expect(getByRole('region')).toHaveTextContent(/فیلتر.*SKU-1.*عدد/);
    expect(summary.getByText(`جمع برآوردی: ${formatMoney('900000')}`)).toBeInTheDocument();
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
    fireEvent.change(select, { target: { value: 'OFR_2' } });
    expect(summary.getByText(/فروشنده دو/)).toBeInTheDocument();
    expect(
      summary.getByText(`جمع برآوردی: ${formatMoney('27021597764222979')}`),
    ).toBeInTheDocument();
    expect(container.querySelector('[name*="price" i]')).toBeNull();
  });

  it('starts native keyboard choices with the shown supplier and isolates mixed-script labels', () => {
    const { getByRole } = renderForm(undefined, false, OFFER, 'قطعات \u202eAB-12');
    const option = getByRole('option', { name: /^قطعات AB-12 .*ORG-DEH-0002/ });
    expect(option).toHaveValue(OFFER.id);
    fireEvent.change(getByRole('combobox'), { target: { value: OFFER.id } });
    const summary = within(getByRole('region', { name: 'خلاصهٔ سفارش' }));
    for (const label of ['قطعات AB-12', 'ORG-DEH-0002', 'فیلتر', 'عدد']) {
      expect(summary.getByText(label, { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
    }
  });

  it('describes the order cap even when reported stock is higher and accepts corrected digits', () => {
    const { getByRole } = renderForm(undefined, false, { ...OFFER, availableQuantity: 2_000_000 });
    fireEvent.change(getByRole('combobox'), { target: { value: OFFER.id } });
    const quantity = getByRole('textbox');
    fireEvent.change(quantity, { target: { value: '۱۰۰۰۰۰۱' } });
    expect(quantity).toHaveAttribute('aria-invalid', 'true');
    expect(quantity).toHaveAccessibleDescription(/۲ تا ۱۰۰۰۰۰۰/);
    expect(getByRole('button')).toBeDisabled();
    fireEvent.change(quantity, { target: { value: '٠٠٣' } });
    expect(quantity).not.toHaveAttribute('aria-invalid');
    expect(getByRole('button')).toBeEnabled();
    expect(getByRole('region')).toHaveTextContent('تعداد: ۳ عدد');
  });

  it.each(['0', '1', '16', '1.5', '1000001', ''])(
    'does not estimate or enable an invalid quantity %s',
    (quantity) => {
      const { getByRole, queryByText } = renderForm();
      fireEvent.change(getByRole('combobox'), { target: { value: 'OFR_1' } });
      fireEvent.change(getByRole('textbox'), { target: { value: quantity } });
      expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
      expect(queryByText(/جمع برآوردی:/)).toBeNull();
    },
  );

  it.each([
    ['0', /مبلغ سفارش باید بیشتر از صفر باشد/],
    [String(MAX_AMOUNT_MINOR / 2n + 1n), /مبلغ حداقل سفارش از سقف مجاز بیشتر است/],
  ] as const)('blocks an unrecordable total at unit price %s', (unitPriceMinor, reason) => {
    const { getByRole, getByText, queryByText } = renderForm({ kind: 'IDLE' }, false, {
      ...OFFER,
      unitPriceMinor,
    });
    fireEvent.change(getByRole('combobox'), { target: { value: OFFER.id } });
    fireEvent.change(getByRole('textbox'), { target: { value: '۲' } });
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    expect(queryByText(/جمع برآوردی:/)).toBeNull();
    expect(getByText(reason)).toBeInTheDocument();
  });

  it('disables only the supplier whose minimum exceeds the amount limit', () => {
    const { getAllByRole } = renderForm(undefined, false, {
      ...OFFER,
      unitPriceMinor: '5000000000000000000',
    });
    const [, unavailable, other] = getAllByRole('option');
    expect(unavailable).toBeDisabled();
    expect(unavailable).toHaveTextContent('مبلغ حداقل سفارش از سقف مجاز بیشتر است');
    expect(other).toBeEnabled();
  });

  it('accepts the exact maximum after reducing an overflowing quantity', () => {
    const { getByRole, getByText } = renderForm({ kind: 'IDLE' }, false, {
      ...OFFER,
      unitPriceMinor: String(MAX_AMOUNT_MINOR / 7n),
    });
    fireEvent.change(getByRole('combobox'), { target: { value: OFFER.id } });
    expect(getByText('عدد صحیح از ۲ تا ۷ وارد کنید.')).toBeInTheDocument();
    fireEvent.change(getByRole('textbox'), { target: { value: '8' } });
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    fireEvent.change(getByRole('textbox'), { target: { value: '7' } });
    expect(getByText(`جمع برآوردی: ${formatMoney(MAX_AMOUNT_MINOR)}`)).toBeInTheDocument();
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
  });

  it('withholds the estimate when the offer price is invalid', () => {
    const { getByRole, getByText, queryByText } = renderForm({ kind: 'IDLE' }, false, {
      ...OFFER,
      unitPriceMinor: '1.5',
    });
    fireEvent.change(getByRole('combobox'), { target: { value: 'OFR_1' } });
    fireEvent.change(getByRole('textbox'), { target: { value: '3' } });
    expect(getByText(/قیمت یا اطلاعات پیشنهاد معتبر نیست/)).toBeInTheDocument();
    expect(queryByText(/جمع برآوردی:/)).toBeNull();
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
  });

  it.each([
    { availableQuantity: 0 },
    { availableQuantity: 1 },
    { minimumQuantity: 1_000_001, availableQuantity: 2_000_000 },
  ])('disables an offer with no permitted quantity %j', (limits) => {
    const { getAllByRole } = renderForm({ kind: 'IDLE' }, false, { ...OFFER, ...limits });
    const [, unavailable, other] = getAllByRole('option');
    expect(unavailable).toBeDisabled();
    expect(unavailable).toHaveTextContent('تعداد مجاز برای سفارش ندارد');
    expect(other).toBeEnabled();
  });

  it('does not offer the refused missing offer again but allows another', () => {
    const { getByRole, getByText } = renderForm({
      kind: 'NOT_FOUND',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-OFR_1' },
    });
    expect(getByText(/این پیشنهاد در دسترس نیست؛/)).toBeInTheDocument();
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    fireEvent.change(getByRole('combobox'), { target: { value: 'OFR_2' } });
    expect(getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
  });

  it('carries the CSRF token and the submission id, and no price field', () => {
    const { container } = renderForm();
    expect(container.querySelector('[name="csrf"]')).toHaveValue(CSRF);
    expect(container.querySelector('[name="submission"]')).toHaveValue(SUBMISSION);
    expect(container.querySelector('[name*="price" i]')).toBeNull();
    expect(container.querySelector('[name*="amount" i]')).toBeNull();
  });

  it('offers no note field: the service refuses any order note (Q-110)', () => {
    const { container } = renderForm();
    expect(container.querySelector('[name="note"]')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('offers each offer with its supplier, price, minimum and availability', () => {
    const { getAllByRole } = renderForm();
    const options = getAllByRole('option').map((option) => option.textContent);
    expect(options[0]).toBe('انتخاب کنید');
    expect(options[1]).toContain('ORG-DEH-0002');
    expect(options[1]).toContain(formatMoney('300000'));
    expect(options[1]).toContain('کمینه ۲');
    expect(options[1]).toContain('موجودی ۱۵');
  });

  it('does not pre-select an offer', () => {
    const { container } = renderForm();
    expect(container.querySelector('select[name="offerId"]')).toHaveValue('');
  });

  it('confirms the displayed price and delivery terms and says no bank is connected', () => {
    const { container } = renderForm();
    expect(container).toHaveTextContent(
      'فقط با قیمت و زمان تحویلی که در این صفحه می‌بینید ثبت می‌شود',
    );
    expect(container.textContent).not.toMatch(/ممکن است با آنچه در این\s*صفحه خوانده‌اید فرق کند/);
    expect(container.textContent).toMatch(/به بانک واقعی وصل\s*نیست/);
    expect(container.textContent).toMatch(/شبیه‌سازی/);
    // Not a payment box, and not a promise that it is done.
    expect(container.textContent).not.toMatch(/پرداخت امن|درگاه|کارت/);
    expect(container.textContent).not.toMatch(/سفارش شما تأیید شد|پرداخت شد/);
  });

  it('shows the field errors the service named, on the fields', () => {
    const { getByText, container } = renderForm({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_1', quantity: '0', offerStamp: 'stamp-OFR_1' },
      fieldErrors: { quantity: 'تعداد باید دست‌کم ۱ باشد' },
      message: null,
    });
    expect(getByText('تعداد باید دست‌کم ۱ باشد')).toBeInTheDocument();
    const quantity = within(container).getByRole('textbox');
    expect(quantity).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(quantity, { target: { value: '۲' } });
    expect(quantity).not.toHaveAttribute('aria-invalid');
    expect(container).not.toHaveTextContent('تعداد باید دست‌کم ۱ باشد');
  });

  it('clears the rejected choice and checks the replacement offer’s limits', () => {
    const { getByRole } = renderForm({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_1', quantity: '1', offerStamp: 'stamp-OFR_1' },
      fieldErrors: { offerId: 'پیشنهاد را انتخاب کنید' },
      message: null,
    });
    const select = getByRole('combobox');
    expect(select).toHaveAccessibleDescription('پیشنهاد را انتخاب کنید');
    fireEvent.change(select, { target: { value: 'OFR_2' } });
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(getByRole('textbox')).toHaveAccessibleDescription(/۲ تا ۱۵/);
    expect(getByRole('button')).toBeDisabled();
  });

  it('keeps the person’s choice and links to their buyer list after a refusal', () => {
    const { container, getByRole } = renderForm({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_2', quantity: '5', offerStamp: 'stamp-OFR_2' },
      fieldErrors: {},
      message: 'سفارش با شرایط کنونی این پیشنهاد جور نیست',
    });
    expect(container.querySelector('select[name="offerId"]')).toHaveValue('OFR_2');
    expect(container.querySelector('[name="quantity"]')).toHaveValue('5');
    expect(getByRole('link', { name: /فهرست سفارش/ })).toHaveAttribute('href', BUYER_ORDERS);
  });

  it('carries the new submission id of a refused attempt, not the page’s', () => {
    const { container } = renderForm({
      kind: 'INVALID',
      submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
      values: { offerId: 'OFR_1', quantity: '0', offerStamp: 'stamp-OFR_1' },
      fieldErrors: {},
      message: null,
    });
    expect(container.querySelector('[name="submission"]')).toHaveValue('sub_BBBBBBBBBBBBBBBBBBBB');
  });

  it('shows the business refusal as a sentence, not a failure', () => {
    const { getByText } = renderForm({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_1', quantity: '1', offerStamp: 'stamp-OFR_1' },
      fieldErrors: {},
      message: 'سازمان شما نمی‌تواند از پیشنهاد خودش سفارش بدهد.',
    });
    expect(getByText('سازمان شما نمی‌تواند از پیشنهاد خودش سفارش بدهد.')).toBeInTheDocument();
  });

  it('says an offer that is gone is gone, and that nothing was ordered', () => {
    const { getByText } = renderForm({
      kind: 'NOT_FOUND',
      submissionId: SUBMISSION,
      values: { offerId: 'OFR_1', quantity: '1', offerStamp: 'stamp-OFR_1' },
    });
    expect(getByText(/این پیشنهاد دیگر در دسترس نیست و سفارشی ثبت نشد/)).toBeInTheDocument();
  });

  it('shows a session-expired banner distinctly from a tampered-request banner', () => {
    expect(
      renderForm({ kind: 'REFUSED', reason: 'NO_SESSION' }).getByText(/نشست شما پایان یافته/),
    ).toBeInTheDocument();
    expect(
      renderForm({ kind: 'REFUSED', reason: 'CSRF' }).getByText(/این درخواست معتبر شناخته نشد/),
    ).toBeInTheDocument();
  });

  it('says the provider could not be read and nothing was sent when the action withheld it (PR 361 r4)', () => {
    const { getByText, queryByText } = renderForm({ kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' });
    expect(getByText('درخواست ارسال نشد')).toBeInTheDocument();
    expect(getByText(/فرستاده نشد و چیزی تغییر نکرد/)).toBeInTheDocument();
    expect(queryByText(/این درخواست معتبر شناخته نشد/)).not.toBeInTheDocument();
  });

  it('a session only unavailable: says so, not "ended", with no accessibility violations', async () => {
    const { container, getByText, queryByText } = renderForm({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(getByText(/همین حالا در دسترس نیست/)).toBeInTheDocument();
    expect(queryByText(/پایان یافته/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows the correlation id on a forbidden attempt', () => {
    expect(
      renderForm({ kind: 'FORBIDDEN', correlationId: 'COR_1' }).getByText(/COR_1/),
    ).toBeInTheDocument();
  });

  describe('an unconfirmed order', () => {
    const UNCONFIRMED: PlaceOrderFormState = {
      kind: 'UNCONFIRMED',
      correlationId: 'COR_3',
      submissionId: 'sub_CCCCCCCCCCCCCCCCCCCC',
      values: { offerId: 'OFR_2', quantity: '5', offerStamp: 'stamp-OFR_2' },
    };

    it('never claims nothing was ordered, and links to the orders list', () => {
      const { container, getByRole } = renderForm(UNCONFIRMED);
      expect(container.textContent).toMatch(/ممکن است سفارش ثبت شده باشد/);
      expect(container.textContent).not.toMatch(/سفارش ثبت نشد|سفارشی ثبت نشد/);
      expect(container.textContent).toContain('COR_3');
      expect(getByRole('link', { name: /فهرست سفارش/ })).toHaveAttribute('href', BUYER_ORDERS);
    });

    it('after a refused retry keeps the warning, the orders link and the submission id, and says the outcome is unknown', () => {
      const { container, getByRole } = renderForm({ ...UNCONFIRMED, retryRefused: true });
      expect(container.textContent).toMatch(
        /ارسال دوباره رد شد و نتیجهٔ درخواست نخست همچنان معلوم نیست/,
      );
      expect(container.textContent).toMatch(/ممکن است سفارش ثبت شده باشد/);
      expect(container.textContent).not.toMatch(/سفارش ثبت نشد|سفارشی ثبت نشد/);
      expect(container.textContent).toContain('COR_3');
      expect(getByRole('link', { name: /فهرست سفارش/ })).toHaveAttribute('href', BUYER_ORDERS);
      expect(container.querySelector('[name="submission"]')).toHaveValue(
        'sub_CCCCCCCCCCCCCCCCCCCC',
      );
    });

    it('after a retry whose outcome is unknown keeps the original correlation id and the retry button', () => {
      const { container, getByRole } = renderForm({ ...UNCONFIRMED, retryUnknown: true });
      expect(container.textContent).toMatch(/ارسال دوباره نیز نتیجهٔ روشنی نداشت/);
      expect(container.textContent).toContain('COR_3');
      expect(container.textContent).not.toMatch(/ارسال دوباره رد شد/);
      expect(getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
    });

    it('after the session ended says to sign in again and check the orders list, with no retry button', () => {
      const { container, getByRole, queryByRole } = renderForm({
        ...UNCONFIRMED,
        sessionEnded: true,
      });
      expect(container.textContent).toMatch(/نشست شما پایان یافته است. دوباره وارد شوید/);
      expect(container.textContent).toMatch(/فهرست سفارش‌ها را\s*ببینید/);
      expect(container.textContent).toContain('COR_3');
      expect(queryByRole('button')).toBeNull();
      expect(getByRole('link', { name: 'شروع سفارش تازه' })).toBeInTheDocument();
    });

    it('a restored order of another login is shown without a retry button, and says to check the orders list', () => {
      const { container, queryByRole } = renderForm({ ...UNCONFIRMED, viewOnly: true });
      expect(container.textContent).toMatch(/در نشست پیشین فرستاده شده بود/);
      expect(container.textContent).toMatch(/فهرست سفارش‌ها را ببینید/);
      expect(container.textContent).toContain('COR_3');
      expect(queryByRole('button')).toBeNull();
    });

    it('retries with the kept values and the kept submission id, not the page’s', () => {
      const { container, getByRole } = renderForm(UNCONFIRMED);
      expect(container.querySelector('[name="submission"]')).toHaveValue(
        'sub_CCCCCCCCCCCCCCCCCCCC',
      );
      expect(container.querySelector('[name="offerId"]')).toHaveValue('OFR_2');
      expect(container.querySelector('[name="quantity"]')).toHaveValue('5');
      expect(container.querySelector('[name="csrf"]')).toHaveValue(CSRF);
      expect(getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
    });

    it('offers a new order as a separate, labelled action — a navigation, not a submit', () => {
      const { getByRole, getAllByRole } = renderForm(UNCONFIRMED);
      expect(getByRole('link', { name: 'شروع سفارش تازه' })).toHaveAttribute(
        'href',
        '/marketplace/PRD_1',
      );
      expect(getAllByRole('button')).toHaveLength(1);
    });
  });

  it('disables submission while pending', () => {
    const { getByRole } = renderForm({ kind: 'IDLE' }, true);
    expect(getByRole('button', { name: /در حال ثبت/ })).toBeDisabled();
  });

  it('uses logical CSS only — no physical left/right', () => {
    const { container } = renderForm();
    expect(container.innerHTML).not.toMatch(/\b(ml|mr|pl|pr|left|right)-/);
  });

  it.each<[string, PlaceOrderFormState]>([
    ['idle', { kind: 'IDLE' }],
    [
      'invalid',
      {
        kind: 'INVALID',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '0', offerStamp: 'stamp-OFR_1' },
        fieldErrors: { quantity: 'تعداد باید دست‌کم ۱ باشد', offerId: 'پیشنهاد را انتخاب کنید' },
        message: 'پیام',
      },
    ],
    [
      'unconfirmed',
      {
        kind: 'UNCONFIRMED',
        correlationId: 'COR_3',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '2', offerStamp: 'stamp-OFR_1' },
      },
    ],
    [
      'unconfirmed, retry refused',
      {
        kind: 'UNCONFIRMED',
        correlationId: 'COR_3',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '2', offerStamp: 'stamp-OFR_1' },
        retryRefused: true,
      },
    ],
    [
      'unconfirmed, retry unknown',
      {
        kind: 'UNCONFIRMED',
        correlationId: 'COR_3',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '2', offerStamp: 'stamp-OFR_1' },
        retryUnknown: true,
      },
    ],
    [
      'unconfirmed, session ended',
      {
        kind: 'UNCONFIRMED',
        correlationId: 'COR_3',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '2', offerStamp: 'stamp-OFR_1' },
        sessionEnded: true,
      },
    ],
    [
      'unconfirmed, restored view only',
      {
        kind: 'UNCONFIRMED',
        correlationId: 'COR_3',
        submissionId: SUBMISSION,
        values: { offerId: 'OFR_1', quantity: '2', offerStamp: 'stamp-OFR_1' },
        viewOnly: true,
      },
    ],
  ])('has no accessibility violations (%s)', async (_name, state) => {
    const { container } = renderForm(state);
    expect(await axe(container)).toHaveNoViolations();
  });
});
