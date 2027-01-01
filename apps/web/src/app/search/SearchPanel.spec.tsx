import { fireEvent, render, screen } from '@testing-library/react';

import { SearchPanel } from './SearchPanel';
import type { SearchEntry } from './match';

const entries: readonly SearchEntry[] = [
  { id: 'assets', title: 'ماشین‌آلات', href: '/assets', group: 'module' },
  {
    id: 'organization',
    title: 'دهیاری اله‌آباد',
    href: '/organizations#organization-directory',
    group: 'organization',
  },
];

describe('global search input', () => {
  it('keeps the non-binding demand link beside its matching product and removes stale links', () => {
    const product = {
      id: 'product:PRD_01J00000000000000000000000',
      group: 'product',
      title: 'فیلتر روغن',
      identifier: 'FLT-1001',
      href: '/marketplace/PRD_01J00000000000000000000000',
    } as const;
    const demandHref = '/procurement/demands?q=PRD_01J00000000000000000000000&ctx=test-tag';
    const { rerender } = render(
      <SearchPanel entries={[...entries, { ...product, demandHref }]} organizationsAvailable />,
    );
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'FLT-۱۰۰۱' } });
    expect(screen.getByText('۱ نتیجه')).toBeVisible();
    const details = screen.getByRole('link', { name: /فیلتر روغن.*FLT-1001/ });
    const demand = screen.getByRole('link', { name: /بررسی نیاز بدون تعهد خرید.*فیلتر روغن/ });
    expect(details).toHaveAttribute('href', product.href);
    expect(demand).toHaveAttribute('href', demandHref);
    expect(details).not.toContainElement(demand);
    expect(demand.closest('form')).toBeNull();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    rerender(<SearchPanel entries={[product]} organizationsAvailable />);
    expect(screen.queryByRole('link', { name: /بدون تعهد خرید/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /فیلتر روغن/ })).toHaveAttribute('href', product.href);
  });

  it('filters linked results from a labeled search box and announces the count', () => {
    render(<SearchPanel entries={entries} organizationsAvailable />);
    const box = screen.getByRole('searchbox', { name: 'نام بخش، سازمان یا شناسهٔ رکورد' });

    expect(screen.getByRole('link', { name: 'ماشین‌آلات' })).toHaveAttribute('href', '/assets');
    expect(screen.getByRole('link', { name: 'دهیاری اله‌آباد' })).toBeVisible();

    fireEvent.change(box, { target: { value: 'ماشين' } });

    expect(screen.getByText('۱ نتیجه')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('link', { name: 'ماشین‌آلات' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'دهیاری اله‌آباد' })).not.toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'گزینه ناموجود' } });
    expect(screen.getByText('نتیجه‌ای پیدا نشد')).toBeVisible();
  });

  it('links the matching Persian-digit query to the buyer order with its context intact', () => {
    const href = '/orders/ORD_1001?role=BUYER&ctx=test-tag';
    const order: SearchEntry = {
      id: 'order:ORD_1001',
      title: 'سفارش خرید',
      group: 'order',
      identifier: 'ORD_1001',
      href,
    };
    render(
      <SearchPanel
        entries={[...entries, order]}
        organizationsAvailable
        recordCoverage={[
          {
            group: 'order',
            label: 'سفارش‌های خرید',
            href: '/orders',
            state: 'READY',
            count: 1,
            limited: false,
          },
        ]}
      />,
    );
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ord۱۰۰۱' } });
    expect(screen.getByText('۱ نتیجه')).toBeVisible();
    expect(screen.getByRole('link', { name: /سفارش خرید.*ORD_1001/ })).toHaveAttribute(
      'href',
      href,
    );
  });

  it('preserves the buyer discovery link for a Persian-digit RFQ ID without guessing nearby IDs', () => {
    const href = '/procurement/discovery/RFQ-1001?side=BUYER&ctx=test-tag';
    render(
      <SearchPanel
        entries={[
          {
            id: 'buyerRfq:RFQ-1001',
            title: 'استعلام خرید',
            group: 'buyerRfq',
            identifier: 'RFQ-1001',
            href,
          },
        ]}
        organizationsAvailable
      />,
    );
    const box = screen.getByRole('searchbox');
    fireEvent.change(box, { target: { value: 'rfq۱۰۰۱' } });
    expect(screen.getByRole('heading', { name: 'استعلام‌های خرید' })).toBeVisible();
    expect(screen.getByRole('link', { name: /استعلام خرید.*RFQ-1001/ })).toHaveAttribute(
      'href',
      href,
    );
    fireEvent.change(box, { target: { value: 'RFQ-1002' } });
    expect(screen.getByText('نتیجه‌ای پیدا نشد')).toBeVisible();
  });

  it('matches a Persian supplier name with a typo and keeps the guarded record link', () => {
    const href = '/suppliers/SUP_4101?ctx=test-tag';
    const label = 'تأمین‌کنندگان';
    const supplier: SearchEntry = {
      id: 'supplier:SUP_4101',
      title: 'قطعه‌سازان کویر',
      identifier: 'SUP_4101',
      group: 'supplier',
      href,
    };
    render(
      <SearchPanel
        entries={[supplier]}
        organizationsAvailable
        recordCoverage={[
          {
            group: 'supplier',
            label,
            href: '/suppliers?ctx=test-tag',
            state: 'READY',
            count: 1,
            limited: false,
          },
        ]}
      />,
    );
    const box = screen.getByRole('searchbox');
    expect(box).toHaveAttribute('placeholder', 'مثلاً نام یا شناسهٔ تأمین‌کننده');
    fireEvent.change(box, { target: { value: 'کوبر' } });
    expect(screen.getByRole('heading', { name: label })).toBeVisible();
    expect(screen.getByRole('link', { name: /کویر.*SUP_4101/ })).toHaveAttribute('href', href);
    fireEvent.change(box, { target: { value: 'SUP_4102' } });
    expect(screen.getByText('نتیجه‌ای پیدا نشد')).toBeVisible();
  });

  it('separates incoming orders from purchases and filters by the supplier reference', () => {
    const href = '/orders/ORD_2002?role=SUPPLIER&ctx=test-tag';
    render(
      <SearchPanel
        entries={[
          {
            id: 'order:ORD_1001',
            title: 'سفارش خرید',
            group: 'order',
            identifier: 'ORD_1001',
            href: '/orders/ORD_1001?role=BUYER&ctx=test-tag',
          },
          {
            id: 'supplierOrder:ORD_2002',
            title: 'سفارش دریافتی',
            group: 'supplierOrder',
            identifier: 'ORD_2002',
            href,
          },
        ]}
        organizationsAvailable
      />,
    );
    expect(screen.getByRole('heading', { name: 'سفارش‌های خرید' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'سفارش‌های دریافتی' })).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ord۲۰۰۲' } });
    expect(screen.getByText('۱ نتیجه')).toBeVisible();
    expect(screen.getByRole('link', { name: /سفارش دریافتی.*ORD_2002/ })).toHaveAttribute(
      'href',
      href,
    );
    expect(screen.queryByRole('heading', { name: 'سفارش‌های خرید' })).not.toBeInTheDocument();
  });

  it('preserves the seller offer filter and shows partial coverage in Persian', () => {
    const href = '/marketplace/offers?offerQ=OFR_3003&ctx=test-tag';
    const label = 'پیشنهادهای فروش سازمان';
    render(
      <SearchPanel
        entries={[
          {
            id: 'sellerOffer:OFR_3003',
            title: 'پیشنهاد فروش',
            group: 'sellerOffer',
            identifier: 'OFR_3003',
            href,
          },
        ]}
        organizationsAvailable
        recordCoverage={[
          {
            group: 'sellerOffer',
            label,
            href: '/marketplace/offers',
            state: 'READY',
            count: 1,
            limited: true,
          },
        ]}
      />,
    );
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ofr۳۰۰۳' } });
    expect(screen.getByRole('heading', { name: label })).toBeVisible();
    expect(screen.getByRole('link', { name: /پیشنهاد فروش.*OFR_3003/ })).toHaveAttribute(
      'href',
      href,
    );
    expect(screen.getByRole('link', { name: label }).closest('li')).toHaveTextContent(
      '۱ رکورد از فهرست',
    );
  });

  it('warns when buyer orders are unavailable and keeps other links usable', () => {
    render(
      <SearchPanel
        entries={entries}
        organizationsAvailable
        recordCoverage={[
          {
            group: 'order',
            label: 'سفارش‌های خرید',
            href: '/orders',
            state: 'UNAVAILABLE',
            count: 0,
            limited: false,
          },
        ]}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('سفارش‌های خرید بارگیری نشد');
    expect(screen.queryByRole('link', { name: /سفارش/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'ماشین‌آلات' })).toBeVisible();
  });

  it('keeps module links usable when the organization data is unavailable', () => {
    render(<SearchPanel entries={[entries[0]!]} organizationsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('فهرست سازمان‌ها بارگیری نشد');
    expect(screen.getByRole('link', { name: 'ماشین‌آلات' })).toBeVisible();
  });
});
