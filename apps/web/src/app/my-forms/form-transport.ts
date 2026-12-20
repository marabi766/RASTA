const endpoint = '/site/mine';
const policy = {
  mode: 'same-origin',
  credentials: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
} as const;

export function readMyForms(): Promise<Response> {
  return fetch(endpoint, policy);
}

export function sendMyForm(
  formId: number,
  answers: Record<string, string | string[]>,
  nonce: string,
): Promise<Response> {
  return fetch(endpoint, {
    ...policy,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ formId, website: '', answers, nonce }),
  });
}
