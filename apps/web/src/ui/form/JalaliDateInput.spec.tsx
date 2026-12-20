import { axe } from 'jest-axe';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { renderInDirection } from '@/test/directions';

import { Field } from './Field';
import { JalaliDateInput } from './JalaliDateInput';

function form(type: 'date' | 'datetime-local', defaultValue = '') {
  return (
    <form aria-label="فرم">
      <Field label="تاریخ" hint="راهنما">
        {(control) => (
          <JalaliDateInput {...control} type={type} name="when" defaultValue={defaultValue} />
        )}
      </Field>
    </form>
  );
}

const field = () => screen.getByLabelText('تاریخ') as HTMLInputElement;
const owner = () => screen.getByRole('form', { name: 'فرم' }) as HTMLFormElement;
const submitted = () => new FormData(owner()).get('when');

describe('JalaliDateInput', () => {
  it('renders the Gregorian default in Jalali and submits its canonical value once', () => {
    renderInDirection(form('date', '2026-09-18'), 'rtl');

    expect(field()).toHaveValue('۱۴۰۵/۰۶/۲۷');
    expect([...new FormData(owner()).entries()]).toEqual([['when', '2026-09-18']]);
  });

  it.each(['۱۴۰۳/۱۲/۳۰', '١٤٠٣/١٢/٣٠', '1403/12/30'])(
    'accepts a real leap day entered as %s',
    (value) => {
      renderInDirection(form('date'), 'rtl');
      fireEvent.change(field(), { target: { value } });

      expect(field()).toBeValid();
      expect(submitted()).toBe('2025-03-20');
    },
  );

  it.each(['۱۴۰۴/۱۲/۳۰', '۱۴۰۵/۰۷/۳۱', '۱۴۰۵/۱۳/۰۱', '۱۴۰۵/۰۱/۰۰'])(
    'blocks submission of impossible date %s even when the date is optional',
    (value) => {
      renderInDirection(form('date'), 'rtl');
      fireEvent.change(field(), { target: { value } });

      expect(owner().checkValidity()).toBe(false);
      expect(submitted()).toBe('');
    },
  );

  it('keeps a wall-clock reading in Tehran and validates the clock separately', () => {
    renderInDirection(form('datetime-local', '2026-09-19T01:00'), 'rtl');
    expect(field()).toHaveValue('۱۴۰۵/۰۶/۲۸ ۰۱:۰۰');
    expect(submitted()).toBe('2026-09-19T01:00');

    fireEvent.change(field(), { target: { value: '۱۴۰۵/۰۶/۲۸ ۲۳:۵۹:۴۲' } });
    expect(submitted()).toBe('2026-09-19T23:59:42');

    fireEvent.change(field(), { target: { value: '۱۴۰۵/۰۶/۲۸ ۲۴:۰۰' } });
    expect(owner().checkValidity()).toBe(false);
  });

  it('lets a user select a Jalali year, month and day with labeled controls', async () => {
    renderInDirection(form('date', '2025-03-20'), 'rtl');
    const calendar = screen.getByText('انتخاب از تقویم شمسی').closest('details')!;
    calendar.open = true;

    const year = await screen.findByLabelText('سال');
    fireEvent.change(year, { target: { value: '1404' } });
    expect(screen.queryByRole('option', { name: '۳۰' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'اعمال تاریخ' }));
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue('۱۴۰۴/۱۲/۲۹');
    expect(submitted()).toBe('2026-03-20');
    expect(calendar.open).toBe(false);
  });

  it('resets both the displayed and submitted values with the parent form', async () => {
    renderInDirection(form('date', '2026-09-18'), 'rtl');
    fireEvent.change(field(), { target: { value: '' } });
    expect(submitted()).toBe('');

    await act(async () => owner().reset());

    expect(field()).toHaveValue('۱۴۰۵/۰۶/۲۷');
    expect(submitted()).toBe('2026-09-18');
  });

  it('ties the field hint and format to the control and has no axe violations', async () => {
    const { container } = renderInDirection(form('date', '2026-09-18'), 'rtl');
    const described = (field().getAttribute('aria-describedby') ?? '').split(' ');
    expect(described).toHaveLength(2);
    for (const id of described) expect(document.getElementById(id)).not.toBeNull();

    const calendar = screen.getByText('انتخاب از تقویم شمسی').closest('details')!;
    calendar.open = true;
    await waitFor(() => expect(screen.getByLabelText('ماه')).toBeVisible());
    expect(await axe(container)).toHaveNoViolations();
  });
  it('labels all calendar controls and returns focus to the opener on Escape', async () => {
    renderInDirection(form('datetime-local', '2026-09-18T09:30'), 'rtl');
    const opener = screen.getByText('انتخاب از تقویم شمسی');
    const panel = opener.closest('details')!;
    panel.open = true;
    const month = await screen.findByLabelText('ماه');
    for (const title of ['سال', 'ماه', 'روز', 'ساعت به وقت تهران']) {
      const label = screen.getByText(title, { selector: 'label' });
      expect(label).toHaveAttribute('for', screen.getByLabelText(title).id);
    }
    month.focus();
    fireEvent.keyDown(month, { key: 'Escape' });
    expect(panel.open).toBe(false);
    expect(opener).toHaveFocus();
    expect(submitted()).toBe('2026-09-18T09:30');
  });
});
