import { render, within } from '@testing-library/react';

import { OffersScreen } from './OffersScreen';
import type { Offer, Product } from '@/server/marketplace';
import type { SupplierSummary } from '@/server/suppliers';
import { nonStandardSpelling } from '@/test/orthography';
import { TEST_CONTEXT } from '@/test/page-context';

/**
 * The supplier's name and qualification beside each offer (task 305): every
 * badge state, an unreadable directory as unknown, and never an id as a name.
 */

const OFFER: Offer = {
  id: 'OFR_1',
  productId: 'PRD_1',
  supplierOrganizationId: 'ORG_9',
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'UNAVAILABLE',
};

const PRODUCT: Product = {
  id: 'PRD_1',
  sku: 'SKU-1',
  name: 'شیلنگ هیدرولیک صنعتی',
  description: null,
  category: 'PARTS',
  kind: 'GOOD',
  unit: 'عدد',
  offers: [],
};

function comparisonQuery(offerId: string): string {
  return `?fromProduct=${PRODUCT.id}&fromOffer=${offerId}&ctx=${TEST_CONTEXT}`;
}

const SUPPLIER: SupplierSummary = {
  id: 'SUP_1',
  organizationId: 'ORG_9',
  displayName: 'بازرگانی البرز',
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: ['GOODS_SUPPLY'],
  registeredAt: '2026-08-01T08:00:00.000Z',
};

function screen(suppliers?: ReadonlyMap<string, SupplierSummary>, items: Offer[] = [OFFER]) {
  return render(
    <OffersScreen
      context={TEST_CONTEXT}
      product={{ kind: 'OK', data: PRODUCT }}
      offers={{ kind: 'OK', data: { items } }}
      suppliers={suppliers}
      supplierScope={{ kind: 'PLATFORM' }}
      productId="PRD_1"
      demoMode="REAL"
    />,
  );
}

const withSupplier = (overrides: Partial<SupplierSummary>) =>
  new Map([['ORG_9', { ...SUPPLIER, ...overrides }]]);

describe('the supplier name and qualification beside an offer', () => {
  it.each([
    ['qualified', {}, 'واجد صلاحیت', 'APPROVED'],
    ['not qualified', { qualifiedFor: [] }, 'فاقد صلاحیت', 'REJECTED'],
    [
      'qualified only for another capability',
      { qualifiedFor: ['CONTRACTING'] },
      'فاقد صلاحیت',
      'REJECTED',
    ],
    ['suspended', { status: 'SUSPENDED', qualifiedFor: [] }, 'معلق', 'SUSPENDED'],
    ['suspended even if a stale approval is listed', { status: 'SUSPENDED' }, 'معلق', 'SUSPENDED'],
    ['a status the portal has no word for', { status: 'ARCHIVED' }, 'وضعیت نامشخص', 'PENDING'],
  ])('%s', (_case, overrides, label, badge) => {
    const { getByRole, getByText, container } = screen(withSupplier(overrides));
    expect(getByRole('link', { name: 'بازرگانی البرز' })).toHaveAttribute(
      'href',
      `/suppliers/SUP_1${comparisonQuery(OFFER.id)}`,
    );
    expect(getByText(label)).toBeInTheDocument();
    expect(container.querySelector(`[data-status="${badge}"]`)).not.toBeNull();
    // No raw enum code on screen.
    for (const code of ['ACTIVE', 'SUSPENDED', 'GOODS_SUPPLY', 'UNAVAILABLE', 'ARCHIVED']) {
      expect(container.textContent).not.toContain(code);
    }
  });

  it('links each name to its own record for a platform reader regardless of directory order', () => {
    const second = {
      ...SUPPLIER,
      id: 'SUP_2?#',
      organizationId: 'ORG_7',
      displayName: 'قطعه‌سازان',
    };
    const { getByRole } = screen(
      new Map([
        [second.organizationId, second],
        [SUPPLIER.organizationId, SUPPLIER],
      ]),
      [OFFER, { ...OFFER, id: 'OFR_2', supplierOrganizationId: second.organizationId }],
    );
    const table = within(getByRole('table'));
    expect(
      within(table.getByRole('row', { name: /ORG_9/ })).getByRole('link', {
        name: SUPPLIER.displayName,
      }),
    ).toHaveAttribute('href', `/suppliers/SUP_1${comparisonQuery(OFFER.id)}`);
    expect(
      within(table.getByRole('row', { name: /ORG_7/ })).getByRole('link', {
        name: second.displayName,
      }),
    ).toHaveAttribute('href', `/suppliers/SUP_2%3F%23${comparisonQuery('OFR_2')}`);
  });

  it('keeps the product comparison without a target for an unsafe offer segment', () => {
    const { getByRole, container } = screen(withSupplier({}), [{ ...OFFER, id: 'OFR_1#bad' }]);
    expect(getByRole('link', { name: SUPPLIER.displayName })).toHaveAttribute(
      'href',
      `/suppliers/SUP_1?fromProduct=${PRODUCT.id}&ctx=${TEST_CONTEXT}`,
    );
    expect(container.querySelector('tbody tr[id], tbody td[id]')).toBeNull();
  });

  it.each(['', '   ', '.', '..'])('keeps the name and standing unlinked for record id %j', (id) => {
    const { getByRole, getByText } = screen(withSupplier({ id }));
    expect(getByText(SUPPLIER.displayName)).toBeInTheDocument();
    expect(getByText('واجد صلاحیت')).toBeInTheDocument();
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
  });

  it.each([
    ['a qualified supplier', withSupplier({})],
    ['an unreadable directory', new Map<string, SupplierSummary>()],
  ])('is in standard orthography as rendered, for %s', (_case, suppliers) => {
    const { container } = screen(suppliers);
    expect(container.textContent).toContain('تأمین‌کننده');
    expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
  });

  it('reads as unknown, not qualified, when the directory read failed (no entry)', () => {
    const { getByRole, getByText, queryByText } = screen(new Map());
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
    expect(getByText('وضعیت نامشخص')).toBeInTheDocument();
    expect(getByText('نام تأمین‌کننده در دسترس نیست')).toBeInTheDocument();
    expect(queryByText('واجد صلاحیت')).toBeNull();
  });

  it('reads as unknown when the screen was given no directory at all', () => {
    const { getByRole, getByText } = screen(undefined);
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
    expect(getByText('وضعیت نامشخص')).toBeInTheDocument();
  });

  it('ignores an entry that belongs to another organization', () => {
    const { getByRole, getByText, queryByText } = screen(
      new Map([['ORG_9', { ...SUPPLIER, organizationId: 'ORG_OTHER' }]]),
    );
    expect(getByText('وضعیت نامشخص')).toBeInTheDocument();
    expect(queryByText('بازرگانی البرز')).toBeNull();
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
  });

  it.each(['ORG_9', 'SUP_1', '   '])('never shows %j as the supplier’s name', (displayName) => {
    const { getByRole, getByText, getAllByText } = screen(withSupplier({ displayName }));
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
    expect(getByText('نام تأمین‌کننده در دسترس نیست')).toBeInTheDocument();
    // The id is still there as an identifier, but only once and not in the name line.
    expect(getAllByText('ORG_9')).toHaveLength(1);
  });
});
