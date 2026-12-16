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

  it('keeps module links usable when the organization data is unavailable', () => {
    render(<SearchPanel entries={[entries[0]!]} organizationsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('فهرست سازمان‌ها بارگیری نشد');
    expect(screen.getByRole('link', { name: 'ماشین‌آلات' })).toBeVisible();
  });
});
