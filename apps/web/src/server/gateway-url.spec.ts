/** @jest-environment node */
import { UnreadableUrlError } from '@rasta/config';

import { gatewayUrl } from './gateway';

describe('gateway URL error privacy', () => {
  it.each([
    { field: 'base', base: 'http://sentinel@[', path: '/v1/assets' },
    { field: 'path', base: 'http://gateway.test:3000', path: 'https://sentinel@[' },
  ])('discards the native error for a malformed $field', ({ base, path }) => {
    expect.assertions(5);
    try {
      gatewayUrl(base, path);
    } catch (error) {
      expect(error).toBeInstanceOf(UnreadableUrlError);
      expect(String(error)).not.toContain('sentinel');
      expect(error).not.toHaveProperty('input');
      expect(error).not.toHaveProperty('base');
      expect(error).not.toHaveProperty('cause');
    }
  });
});
