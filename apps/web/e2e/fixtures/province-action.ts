import { expect, type Locator, type Request, type Route } from '../expect';

/**
 * Chromium can discard a streamed Server Action response before response.text()
 * runs. Keep the actual reply of this isolated fixture while returning its
 * original bytes, status and headers to the browser. No second submission.
 */
export async function localActionReply(button: Locator): Promise<string> {
  const page = button.page();
  const current = new URL(page.url());
  if (current.protocol !== 'http:' || current.hostname !== '127.0.0.1') {
    throw new Error('Expected the local provincial test portal');
  }
  const matches = (url: URL): boolean =>
    url.origin === current.origin && url.pathname === current.pathname;
  const replies: string[] = [];
  const serve = async (route: Route, request: Request): Promise<void> => {
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    try {
      replies.push(await response.text());
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  };
  await page.route(matches, serve);
  try {
    const [request] = await Promise.all([
      page.waitForRequest((req) => req.method() === 'POST' && matches(new URL(req.url()))),
      button.click(),
    ]);
    const response = await request.response();
    if (!response) throw new Error('Missing provincial form response');
    expect(response.status()).toBe(200);
    expect(replies.length).toBe(1);
    const [body] = replies;
    if (!body?.trim()) throw new Error('Missing provincial form response body');
    return body;
  } finally {
    await page.unroute(matches, serve);
  }
}
