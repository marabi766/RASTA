import { act, fireEvent, within } from '@testing-library/react';

/** Drive the extra step in the suites shared by all six supplier commands. */
export async function reviewRegistration(container: HTMLElement): Promise<void> {
  const ui = within(container);
  const name = ui.getByRole<HTMLInputElement>('textbox', { name: /نام تأمین‌کننده/ });
  if (!name.value) {
    fireEvent.change(name, { target: { value: 'کارگاه نمونه' } });
    fireEvent.click(ui.getByRole('checkbox', { name: 'تأمین کالا' }));
  }
  await act(async () => {
    fireEvent.click(ui.getByRole('button', { name: 'بازبینی اطلاعات' }));
  });
  expect(ui.getByRole('button', { name: 'ثبت پرونده تأمین‌کننده' })).toBeEnabled();
}
