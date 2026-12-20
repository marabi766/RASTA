/** @jest-environment node */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

jest.mock('node:fs', () => ({ existsSync: jest.fn() }));

it.each([
  [true, true, true],
  [true, false, false],
  [false, true, false],
  [false, false, false],
])('gates discovery on the list (%s) and detail (%s) pages', (list, detail, expected) => {
  const root = resolve(__dirname, 'app/procurement/discovery');
  jest
    .mocked(existsSync)
    .mockImplementation(
      (path) =>
        (list && path === resolve(root, 'page.tsx')) ||
        (detail && path === resolve(root, '[id]/page.tsx')),
    );
  jest.isolateModules(() => {
    const { hasDiscoveryPages } = jest.requireActual<{ hasDiscoveryPages: boolean }>(
      '../discovery-pages.cjs',
    );
    expect(hasDiscoveryPages).toBe(expected);
  });
});
