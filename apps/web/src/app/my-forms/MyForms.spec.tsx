import { Readable } from 'node:stream';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MyForms } from './MyForms';

const originalFetch = global.fetch;
const request = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();
const form = {
  id: 7,
  title: 'بازخورد',
  nonce: 'issued-for-first-organization',
  fields: [{ key: 'note', type: 'text', label: 'نظر', required: true, options: [] }],
};
const inbox = { memberCode: 'R-TEST', forms: [form], requests: [] };
const reference = 'RF-TEST';

function response(data: unknown, status = 200): Response {
  return {
    ok: status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: Readable.toWeb(Readable.from([Buffer.from(JSON.stringify(data))])),
  } as unknown as Response;
}

beforeEach(() => {
  global.fetch = request.mockReset().mockResolvedValueOnce(response(inbox));
  jest.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

async function submit(): Promise<void> {
  render(<MyForms />);
  fireEvent.click(await screen.findByRole('button', { name: /تکمیل فرم/ }));
  fireEvent.change(screen.getByLabelText('نظر'), { target: { value: 'پاسخ خصوصی' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'ثبت و ارسال' }));
  });
}

it('clears stale answers and requires reload without reposting into another organization', async () => {
  request.mockResolvedValueOnce(response({ code: 'STALE_FORM' }, 409));
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('دوباره بارگذاری کنید');
  expect(screen.queryByDisplayValue('پاسخ خصوصی')).not.toBeInTheDocument();
  expect(screen.queryByText(inbox.memberCode)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'پیگیری درخواست‌ها' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'به‌روزرسانی' })).toBeEnabled();
  expect(request).toHaveBeenCalledTimes(2);
});

it('retries with the issued nonce and confirms the matching receipt', async () => {
  const receipt = { id: 1, title: form.title, status: 'new', fields: [], created: 1, reference };
  request
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response({ ok: true, reference }))
    .mockResolvedValueOnce(response({ ...inbox, requests: [receipt] }));
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('ثبت پاسخ تأیید نشد');
  fireEvent.click(screen.getByRole('button', { name: 'ثبت و ارسال' }));
  expect(await screen.findByText(/پاسخ شما ثبت شد/)).toHaveTextContent(reference);
  const post = {
    method: 'POST',
    body: JSON.stringify({
      formId: form.id,
      website: '',
      answers: { note: 'پاسخ خصوصی' },
      nonce: form.nonce,
    }),
    mode: 'same-origin',
    redirect: 'error',
    credentials: 'same-origin',
    cache: 'no-store',
  };
  for (const call of [2, 3])
    expect(request).toHaveBeenNthCalledWith(call, '/site/mine', expect.objectContaining(post));
});

it('does not disclose a reference missing from the refreshed history', async () => {
  request
    .mockResolvedValueOnce(response({ ok: true, reference }, 201))
    .mockResolvedValueOnce(response({ ...inbox, forms: [], memberCode: 'R-SECOND' }));
  await submit();
  expect(await screen.findByText('R-SECOND')).toBeInTheDocument();
  expect(screen.queryByText(/RF-TEST/)).not.toBeInTheDocument();
  expect(screen.queryByText(/پاسخ شما ثبت شد/)).not.toBeInTheDocument();
});

it('does not render a form from an oversized inbox', async () => {
  request
    .mockReset()
    .mockResolvedValueOnce(response({ ...inbox, ignored: 'a'.repeat(2 * 1024 * 1024) }));
  render(<MyForms />);
  expect(await screen.findByText(/دریافت اطلاعات ممکن نشد/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /تکمیل فرم/ })).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});
