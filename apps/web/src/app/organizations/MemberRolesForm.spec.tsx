import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { UNCONFIRMED_WRITE_MESSAGE } from '@/lib/unconfirmed-write';

import { MemberRolesForm } from './MemberRolesForm';
import { submitUpdateMemberRoles } from './actions';
import type { UpdateMemberRolesFormState } from './form-state';

// Keep React's actual form action lifecycle, including the pending transition.
jest.mock('./actions', () => ({ submitUpdateMemberRoles: jest.fn() }));
const submit = jest.mocked(submitUpdateMemberRoles);
const member = {
  membershipId: 'MBR_2',
  memberName: 'همکار اول',
  currentRoles: ['DRIVER'],
  grantableRoles: ['DRIVER', 'OPERATOR', 'FLEET_MANAGER'],
  csrfToken: 'csrf-for-test',
  submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
};
const other = {
  ...member,
  membershipId: 'MBR_3',
  memberName: 'همکار دوم',
  currentRoles: ['OPERATOR'],
  submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
};

function roleForm(): HTMLFormElement {
  const { form } = screen.getByRole<HTMLButtonElement>('button', { name: 'ذخیرهٔ نقش‌ها' });
  if (!form) throw new Error('Missing role form');
  return form;
}

beforeEach(() => {
  submit.mockReset();
});

it('blocks unchanged, empty and reverted edits, including direct submit events', () => {
  render(<MemberRolesForm {...member} />);
  const form = roleForm();
  const save = screen.getByRole('button');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'جابه‌جایی مسئولیت' } });
  expect(save).toBeDisabled();
  fireEvent.submit(form);

  fireEvent.click(screen.getByLabelText('راننده'));
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک نقش');
  expect(save).toBeDisabled();
  fireEvent.submit(form);

  fireEvent.click(screen.getByLabelText('راننده'));
  fireEvent.click(screen.getByLabelText('اپراتور'));
  expect(save).toBeEnabled();
  fireEvent.click(screen.getByLabelText('اپراتور'));
  expect(screen.getByRole('status')).toHaveTextContent('تغییری در نقش‌ها انتخاب نشده است');
  expect(save).toBeDisabled();
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
});

it('reviews only the actual additions and removals, preserving locked roles even on removal alone', async () => {
  const { container } = render(
    <MemberRolesForm {...member} currentRoles={['DRIVER', 'UNION_ADMIN']} />,
  );
  const form = roleForm();
  fireEvent.click(screen.getByLabelText('راننده'));
  const review = screen.getByRole('status');
  expect(review).toHaveTextContent(member.memberName);
  expect(review).toHaveTextContent('حذف «راننده»');
  expect(review).toHaveTextContent('عضویت او لغو نمی‌شود');
  expect(review).not.toHaveTextContent(/افزودن|مدیر اتحادیه|دست‌کم یک نقش/);
  expect(new FormData(form).getAll('roles')).toEqual(['UNION_ADMIN']);
  expect(screen.getByRole('button')).toBeEnabled();

  fireEvent.click(screen.getByLabelText('مدیر ناوگان'));
  fireEvent.click(screen.getByLabelText('اپراتور'));
  expect(review).toHaveTextContent('افزودن «اپراتور»، «مدیر ناوگان»');
  expect(review).toHaveTextContent('حذف «راننده»');
  expect(new FormData(form).getAll('roles')).toEqual(['UNION_ADMIN', 'OPERATOR', 'FLEET_MANAGER']);
  expect(await axe(container)).toHaveNoViolations();
});

it('keeps neighbouring editors independent and discards a draft when switching members', () => {
  const { container, rerender } = render(<MemberRolesForm {...member} />);
  const sibling = render(<MemberRolesForm {...other} />);
  const first = within(container);
  fireEvent.click(first.getByLabelText('مدیر ناوگان'));
  fireEvent.change(first.getByRole('textbox'), { target: { value: 'درخواست اول' } });
  expect(first.getByRole('status')).toHaveTextContent('افزودن «مدیر ناوگان»');
  expect(within(sibling.container).getByRole('button')).toBeDisabled();
  expect(within(sibling.container).getByRole('textbox')).toHaveValue('');
  sibling.unmount();

  rerender(<MemberRolesForm {...other} />);
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('status')).not.toHaveTextContent(member.memberName);
  expect(new FormData(roleForm()).getAll('roles')).toEqual(other.currentRoles);
});

it('does not propose undoing a role granted since the editor opened', () => {
  const { rerender } = render(<MemberRolesForm {...member} />);
  fireEvent.click(screen.getByLabelText('مدیر ناوگان'));
  const refreshed = ['DRIVER', 'OPERATOR'];
  rerender(<MemberRolesForm {...member} currentRoles={refreshed} />);
  expect(new FormData(roleForm()).getAll('roles')).toEqual(refreshed);
  expect(screen.getByRole('button')).toBeDisabled();
});

it('posts one reviewed change while pending and shows the ladder refusal only for its member', async () => {
  let finish!: (state: UpdateMemberRolesFormState) => void;
  submit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { rerender } = render(<MemberRolesForm {...member} />);
  const form = roleForm();
  fireEvent.click(screen.getByLabelText('اپراتور'));
  fireEvent.click(screen.getByLabelText('راننده'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'جابه‌جایی مسئولیت' } });
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByLabelText('راننده')).toBeDisabled();
  fireEvent.submit(form);
  await act(async () => finish({ kind: 'FORBIDDEN', correlationId: 'corr-refused' }));

  expect(submit).toHaveBeenCalledTimes(1);
  const data = submit.mock.calls[0]?.[1];
  expect(data?.getAll('roles')).toEqual(['OPERATOR']);
  expect(data?.get('membershipId')).toBe(member.membershipId);
  expect(data?.get('reason')).toBe('جابه‌جایی مسئولیت');
  expect(data?.get(CSRF_FIELD)).toBe(member.csrfToken);
  expect(data?.get(SUBMISSION_FIELD)).toBe(member.submissionId);
  expect(screen.getByText(/در اختیار شما نیست/)).toHaveTextContent('corr-refused');
  rerender(<MemberRolesForm {...other} />);
  expect(screen.queryByText(/corr-refused/)).toBeNull();
});

it('retries only on request with the original key, roles and reason after an uncertain result', async () => {
  submit.mockResolvedValue({
    kind: 'UNCONFIRMED',
    correlationId: 'corr-unknown',
    submissionId: member.submissionId,
  });
  const { rerender } = render(<MemberRolesForm {...member} />);
  fireEvent.click(screen.getByLabelText('اپراتور'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'جابه‌جایی مسئولیت' } });
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByText(/corr-unknown/)).toHaveTextContent(UNCONFIRMED_WRITE_MESSAGE);
  rerender(<MemberRolesForm {...member} submissionId="sub_CCCCCCCCCCCCCCCCCCCC" />);
  expect(new FormData(roleForm()).get(SUBMISSION_FIELD)).toBe(member.submissionId);
  expect(submit).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(screen.getByRole('button'));
  });
  expect(submit).toHaveBeenCalledTimes(2);
  const [original, retry] = submit.mock.calls.map(([, data]) => [...data.entries()]);
  expect(retry).toEqual(original);
  expect(screen.getByText(/corr-unknown/)).toHaveTextContent(UNCONFIRMED_WRITE_MESSAGE);
});
