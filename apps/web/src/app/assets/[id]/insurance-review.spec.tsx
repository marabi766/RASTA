import { fireEvent, render, screen, within } from '@testing-library/react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { InsuranceQuoteRead } from '@/server/asset-records';
import { AssetRecords } from './AssetRecords';
import { InsuranceReview } from './InsuranceReview';
import { submitInsuranceReview } from './insurance-actions';
import { NEW_SALE_STATUS_FIELD, RENEWAL_STATUS_FIELD } from './insurance-form-fields';

jest.mock('./insurance-actions', () => ({ submitInsuranceReview: jest.fn() }));

const action = jest.mocked(submitInsuranceReview);
const samples = { sampleA: 'بیمه‌گر نمونهٔ الف', sampleB: 'بیمه‌گر نمونهٔ ب' };
const coverageWindow = {
  coverage: 'THIRD_PARTY',
  validFrom: '2027-01-11T00:00:00Z',
  validTo: '2028-01-11T00:00:00Z',
} as const;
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
const policyId = 'INS-TEST';
const review = {
  assetId: 'AST-TEST',
  csrfToken: 'test-csrf',
  tokens: { sampleA: 'baseline-a', sampleB: 'baseline-b' },
};
const discard = { name: /کنار گذاشتن شرایط و بازگشت به انتخاب پیشنهاد/ };
const confirm = { name: /^تأیید شبیه‌سازی/ };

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
      .mockResolvedValueOnce({ ...terms, confirmation: 'discarded' })
      .mockResolvedValueOnce({ ...terms, confirmation: 'fresh' });
    const { container } = render(
      <InsuranceReview
        samples={samples}
        requireSelection={requireSelection}
        review={{ ...review, renewalPolicyId, ...(renewalPolicyId && { preview }) }}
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
      expect(screen.queryByRole('button')).toBeNull();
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

it('returns to the only renewal offer without enabling confirmation for review-only terms', async () => {
  action.mockResolvedValueOnce({
    kind: 'REVIEWED',
    sample: 'sampleA',
    window: coverageWindow,
    offer,
  });
  render(
    <InsuranceReview
      samples={samples}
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
  expect(screen.getByRole('button')).toHaveFocus();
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
    action
      .mockResolvedValueOnce({
        kind: 'REVIEWED',
        sample: 'sampleA',
        window: coverageWindow,
        offer,
        confirmation,
      })
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation })
      .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation })
      .mockResolvedValueOnce({ kind: 'UNVERIFIED', confirmation });
    render(
      <InsuranceReview
        samples={samples}
        requireSelection={false}
        review={{ ...review, renewalPolicyId, ...(renewalPolicyId && { preview }) }}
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
    const recheck = screen.getByRole('button', status);
    expect(screen.getAllByRole('button')).toEqual([recheck]);
    fireEvent.click(recheck);
    expect(await screen.findByText(/پاسخ شبیه‌ساز تأیید نشد/)).toBeVisible();
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', status)]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(action).toHaveBeenCalledTimes(4);
    for (const [asset, policy, , form] of action.mock.calls.slice(2)) {
      expect([asset, policy]).toEqual([review.assetId, renewalPolicyId]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [statusField, confirmation],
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
    const page = <InsuranceReview samples={samples} requireSelection review={props} />;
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
      .mockResolvedValueOnce({ kind: 'SIMULATED', ...terms });
    const first = render(page);
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    const dispatch = await screen.findByRole('button', confirm);
    expect(sessionStorage.getItem(slot)).toBeNull();
    fireEvent.click(dispatch);
    expect(await screen.findByRole('button', status)).toBeVisible();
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
    second.unmount();

    const third = render(page);
    fireEvent.click(screen.getByRole('button', status));
    expect(
      await screen.findByRole('heading', { name: 'رسید شبیه‌سازی ' + samples.sampleB }),
    ).toBeVisible();
    expect(screen.getByText(/حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال/)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(action).toHaveBeenCalledTimes(4);
    expect(action.mock.calls[1]?.[3].get(SUBMISSION_FIELD)).toBe('dispatch');
    for (const [asset, policy, , form] of action.mock.calls.slice(2)) {
      expect([asset, policy]).toEqual([review.assetId, renewalPolicyId]);
      expect(Array.from(form.entries())).toEqual([
        [CSRF_FIELD, review.csrfToken],
        [field, recoveryReference],
      ]);
    }
    third.rerender(
      <InsuranceReview
        samples={samples}
        requireSelection
        review={{ ...props, recoveryKey: 'another-scope' }}
      />,
    );
    expect(screen.queryByText(/رسید شبیه‌سازی/)).toBeNull();
  },
);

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
      .mockResolvedValueOnce({ kind: 'RETRY', confirmation: reference })
      .mockResolvedValueOnce({ kind: 'STATUS_TERMS_CHANGED', confirmation: reference })
      .mockResolvedValueOnce({ kind: 'SIMULATED', ...terms });
    const first = render(
      <InsuranceReview
        samples={samples}
        requireSelection
        review={{ ...scope, ...(renewalPolicyId && { preview }) }}
      />,
    );
    fireEvent.click(screen.getByRole('radio', { name: samples.sampleB }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleB }));
    fireEvent.click(await screen.findByRole('button', confirm));
    expect(await screen.findByRole('button', status)).toBeVisible();
    first.unmount();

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
    const reload = (quotes: InsuranceQuoteRead, key = recoveryKey) => (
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
    expect(comparison().getByText(/حق بیمهٔ نمونه ۵۱۰٬۰۰۰ ریال/)).toBeVisible();
    expect(sessionStorage.getItem(slot)).toBeNull();
    expect(action).toHaveBeenCalledTimes(5);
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
    expect(comparison().queryByRole('button')).toBeNull();
    expect(comparison().queryByText(/شبیه‌سازی|ریال/)).toBeNull();
  },
);

it('clears a rejected recovery reference without suggesting success or resubmitting', async () => {
  const recoveryKey = 'stale-slot';
  const slot = 'rasta:insurance:' + recoveryKey;
  sessionStorage.setItem(slot, 'expired');
  action.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  render(
    <InsuranceReview
      samples={samples}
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

it('stops before dispatch if the tab cannot retain the status reference', async () => {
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
      samples={samples}
      requireSelection={false}
      review={{ ...review, renewalPolicyId: null, recoveryKey: 'full' }}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی پیشنهاد ' + samples.sampleA }));
  const button = await screen.findByRole('button', confirm);
  const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('full');
  });
  try {
    fireEvent.click(button);
    expect(await screen.findByText(/ذخیرهٔ شناسهٔ پیگیری/)).toBeVisible();
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).toBeNull();
  } finally {
    storage.mockRestore();
  }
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
    .mockResolvedValueOnce({ kind: 'SIMULATED', sample: 'sampleA', window: coverageWindow, offer });
  const page = (
    <InsuranceReview
      samples={samples}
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
  expect(sessionStorage.getItem(slot)).toBe(recoveryReference);
  first.unmount();
  render(page);
  fireEvent.click(screen.getByRole('button', status));
  expect(await screen.findByText(/رسید شبیه‌سازی/)).toBeVisible();
  expect(action.mock.calls.map(([, , , form]) => form.get(SUBMISSION_FIELD))).toEqual([
    null,
    confirmation,
    confirmation,
    null,
  ]);
  expect(action.mock.calls[3]?.[3].get(NEW_SALE_STATUS_FIELD)).toBe(recoveryReference);
  expect(sessionStorage.getItem(slot)).toBeNull();
});
