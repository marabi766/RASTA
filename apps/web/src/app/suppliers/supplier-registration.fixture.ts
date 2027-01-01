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

export async function reviewQualification(container: HTMLElement): Promise<void> {
  const ui = within(container);
  const category = ui.getByRole<HTMLSelectElement>('combobox', { name: /دسته/ });
  if (!category.value) {
    fireEvent.change(category, { target: { value: 'GOODS_SUPPLY' } });
  }
  await act(async () => {
    fireEvent.click(ui.getByRole('button', { name: 'بازبینی درخواست صلاحیت' }));
  });
  expect(ui.getByRole('button', { name: 'ارسال درخواست صلاحیت' })).toBeEnabled();
}

export async function reviewDecision(container: HTMLElement): Promise<void> {
  const ui = within(container);
  const reason = ui.queryByRole<HTMLTextAreaElement>('textbox', { name: /دلیل رد/ });
  if (reason && !reason.value) {
    fireEvent.change(reason, { target: { value: 'پروانه کسب خوانا نیست' } });
  }
  await act(async () => {
    fireEvent.click(ui.getByRole('button', { name: /^بازبینی (رد|تأیید) صلاحیت/ }));
  });
  expect(ui.getByRole('button', { name: /^(رد|تأیید) صلاحیت / })).toBeEnabled();
}

export async function reviewSuspension(container: HTMLElement): Promise<void> {
  const ui = within(container);
  const reason = ui.getByRole<HTMLTextAreaElement>('textbox', { name: /دلیل (رفع )?تعلیق/ });
  if (!reason.value) {
    fireEvent.change(reason, { target: { value: 'نیاز به بررسی مدارک' } });
  }
  await act(async () => {
    fireEvent.click(ui.getByRole('button', { name: /^بازبینی (رفع )?تعلیق/ }));
  });
  expect(ui.getByRole('button', { name: /^(رفع تعلیق|تعلیق تأمین‌کننده)$/ })).toBeEnabled();
}
