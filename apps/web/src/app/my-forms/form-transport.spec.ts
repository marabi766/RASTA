/** @jest-environment node */
import { readMyForms, sendMyForm } from './form-transport';

it('keeps form reads and writes on the fixed same-origin endpoint without redirects', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    const answers = { topic: 'https://example.invalid' };
    const nonce = 'form-request-1234';
    await readMyForms();
    await sendMyForm(42, answers, nonce);
    const policy = {
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    };
    expect(request.mock.calls).toEqual([
      ['/site/mine', policy],
      [
        '/site/mine',
        {
          ...policy,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ formId: 42, website: '', answers, nonce }),
        },
      ],
    ]);
  } finally {
    request.mockRestore();
  }
});
