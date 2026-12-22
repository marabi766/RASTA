/** @jest-environment jsdom */
/* global jest, __dirname, document, Event, beforeEach, afterEach, sessionStorage, Storage, crypto, global, test, expect, setTimeout */
const { randomUUID } = jest.requireActual('node:crypto');
const { readFileSync } = jest.requireActual('node:fs');
const { join } = jest.requireActual('node:path');

const page = readFileSync(join(__dirname, 'index.html'), 'utf8');
const reply = (status, data) => ({ status, json: async () => data });
const accepted = reply(201, { ok: true });
let contact;

function load() {
  document.documentElement.innerHTML = page;
  jest.isolateModules(() => jest.requireActual('./app.js'));
  const form = document.querySelector('#contact form');
  form.elements.namedItem('name').value = 'آزمایشی';
  form.elements.namedItem('phone').value = '021-00000000';
  return {
    submit: () => form.onsubmit(new Event('submit')),
    out: form.querySelector('output'),
    phone: form.elements.namedItem('phone'),
  };
}

function keys() {
  return contact.mock.calls.map(([request]) => request.headers['Idempotency-Key']);
}

beforeEach(() => {
  sessionStorage.clear();
  crypto.randomUUID = randomUUID;
  contact = jest.fn();
  global.fetch = async (url, request) => {
    if (url === '/site/content') return reply(200, {});
    if (url === '/site/contact') return contact(request);
    throw Error('Unexpected request');
  };
});

afterEach(async () => {
  jest.restoreAllMocks();
  // Let the page's initial <details> toggle events finish before jsdom teardown.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test('a blocked storage API still permits a same-page retry after a timeout', async () => {
  for (const method of ['getItem', 'setItem', 'removeItem']) {
    jest.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw Error('Storage disabled');
    });
  }
  contact
    .mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('Timeout')));
        }),
    )
    .mockResolvedValue(accepted);
  const form = load();
  jest.useFakeTimers();
  try {
    const request = form.submit();
    jest.runOnlyPendingTimers();
    await request;
    expect(form.out.textContent).toContain('تأیید نشد');
    await form.submit();
    expect(keys()).toEqual([expect.any(String), keys()[0]]);
    expect(form.out.textContent).toContain('ثبت شد');
  } finally {
    jest.useRealTimers();
  }
});

test('only a confirmed creation releases the key, even after reloading the form', async () => {
  contact
    .mockRejectedValueOnce(Error('lost reply'))
    .mockResolvedValueOnce(reply(503, { ok: true }))
    .mockResolvedValueOnce(reply(201, { ok: 'true' }))
    .mockResolvedValueOnce({ status: 201, json: async () => JSON.parse('{') })
    .mockResolvedValue(accepted);
  const first = load();
  await Promise.all([first.submit(), first.submit()]);
  expect(contact).toHaveBeenCalledTimes(1);
  const [key] = keys();
  expect(key).toMatch(/^[a-f0-9-]{36}$/);
  expect(Object.values(sessionStorage)).toEqual([key]);
  expect(first.out.textContent).toContain('تأیید نشد');
  const retry = load();
  for (let i = 0; i < 3; i++) {
    await retry.submit();
    expect(retry.out.textContent).toContain('تأیید نشد');
    expect(retry.phone.value).toBe('021-00000000');
    expect(retry.phone.readOnly).toBe(false);
  }
  await retry.submit();
  expect(keys()).toEqual(Array(5).fill(key));
  expect(retry.out.textContent).toContain('ثبت شد');
  expect(retry.phone.value).toBe('');
  expect(sessionStorage.length).toBe(0);
  await load().submit();
  expect(keys()[5]).not.toBe(key);
});

test('a conflict keeps edits and requires explicit new intent before rotating the key', async () => {
  contact
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce(reply(409, { error: 'تداخل' }))
    .mockResolvedValue(accepted);
  const form = load();
  await form.submit();
  form.phone.value = '02100000001';
  await form.submit();
  expect(keys()[1]).toBe(keys()[0]);
  expect(form.out.textContent).toBe('تداخل');
  expect(form.phone.value).toBe('02100000001');
  form.out.nextElementSibling.click();
  expect(contact).toHaveBeenCalledTimes(2);
  await form.submit();
  expect(keys()[2]).not.toBe(keys()[0]);
  expect(form.out.textContent).toContain('ثبت شد');
});

test('company identifiers stay separate from managed prose and are readable without scripts', () => {
  document.documentElement.innerHTML = page;
  const section = document.querySelector('#story');
  section.querySelector('#about').textContent = 'ویرایش معرفی شرکت';
  const register = section.querySelector('dl.company-register');
  expect([...register.querySelectorAll('dt')].map((el) => el.textContent)).toEqual([
    'شناسهٔ ملی',
    'شمارهٔ ثبت',
  ]);
  expect([...register.querySelectorAll('dd bdi[dir="ltr"]')].map((el) => el.textContent)).toEqual([
    '۱۴۰۱۵۹۹۵۲۳۹',
    '۲۷۳۸۲',
  ]);
  expect(register.querySelector('a, address, object, iframe, img')).toBeNull();
});

test('each public service shortcut opens exactly its own description and switches the diagram', () => {
  load();
  const links = Array.from(document.querySelectorAll('#platform-services a'));
  const fragments = links.map((link) => link.getAttribute('href'));
  expect(links).toHaveLength(8);
  expect(new Set(fragments).size).toBe(links.length);
  for (const link of links) {
    const href = link.getAttribute('href');
    const panel = document.querySelector(href);
    expect(panel.tagName).toBe('DETAILS');
    expect(link.textContent.trim()).not.toBe('');
    expect(link.querySelector('svg').getAttribute('aria-hidden')).toBe('true');
    const icon = link.querySelector('use').getAttribute('href');
    expect(document.querySelector(icon).tagName.toLowerCase()).toBe('symbol');
    link.click();
    expect(Array.from(document.querySelectorAll('#services details[open]'))).toEqual([panel]);
    expect(document.activeElement).toBe(panel.querySelector('summary'));
    expect(document.querySelector('#symbol').getAttribute('href')).toBe(icon);
    expect(document.location.hash).toBe(href);
  }
  expect(contact).not.toHaveBeenCalled();
  document.defaultView.history.replaceState(null, '', '/');
});
