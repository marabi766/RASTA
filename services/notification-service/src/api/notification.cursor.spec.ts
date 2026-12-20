import { decodeCursor, encodeCursor, InvalidCursorError } from './notification.cursor';

describe('the notification page cursor', () => {
  const position = { createdAtUtc: '2026-09-17T10:00:00.123900Z', id: 'NTN_01J' };

  it('round-trips a position and is opaque', () => {
    const encoded = encodeCursor(position);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded).not.toContain('NTN_01J');
    expect(decodeCursor(encoded)).toEqual(position);
  });

  it('keeps the original position format for an unfiltered page', () => {
    const decoded = JSON.parse(Buffer.from(encodeCursor(position), 'base64url').toString('utf8'));
    expect(Object.keys(decoded).sort()).toEqual(['c', 'i']);
  });

  it('checks both filters without returning them as query inputs', () => {
    const filters = { ruleKey: 'insurance.expiring', state: 'UNREAD' } as const;
    const raw = encodeCursor(position, filters);
    expect(decodeCursor(raw, filters)).toEqual(position);
    for (const other of [
      {},
      { ruleKey: filters.ruleKey },
      { state: filters.state },
      { ...filters, ruleKey: 'inspection.expiring' },
      { ...filters, state: 'DISMISSED' },
    ] as const) {
      expect(() => decodeCursor(raw, other)).toThrow(InvalidCursorError);
      expect(() => decodeCursor(encodeCursor(position, other), filters)).toThrow(
        InvalidCursorError,
      );
    }
  });

  it('accepts a legacy millisecond cursor at its original instant', () => {
    const raw = Buffer.from(
      JSON.stringify({ c: '2026-09-17T10:00:00.123Z', i: position.id }),
    ).toString('base64url');
    expect(decodeCursor(raw)).toEqual({ ...position, createdAtUtc: '2026-09-17T10:00:00.123000Z' });
  });

  it.each([
    '2026-09-17T10:00:00.1239001Z',
    '2026-09-17T10:00:00.1239Z',
    '2026-09-17T10:00:00.123900+00:00',
    '0000-01-01T10:00:00.123900Z',
  ])('rejects a noncanonical database position %s', (c) => {
    const raw = Buffer.from(JSON.stringify({ c, i: position.id })).toString('base64url');
    expect(() => decodeCursor(raw)).toThrow(InvalidCursorError);
  });

  it.each([
    ['not base64 at all', '!!!'],
    ['base64 of non-JSON', Buffer.from('hello').toString('base64url')],
    [
      'an unknown field',
      Buffer.from(JSON.stringify({ c: '2026-01-01T00:00:00Z', i: 'x', org: 'ORG_B' })).toString(
        'base64url',
      ),
    ],
    [
      'a missing id',
      Buffer.from(JSON.stringify({ c: '2026-01-01T00:00:00Z' })).toString('base64url'),
    ],
    ['a bad date', Buffer.from(JSON.stringify({ c: 'yesterday', i: 'x' })).toString('base64url')],
    [
      'an id outside the alphabet',
      Buffer.from(JSON.stringify({ c: '2026-01-01T00:00:00Z', i: "x' OR 1=1" })).toString(
        'base64url',
      ),
    ],
    [
      'an oversized id',
      Buffer.from(JSON.stringify({ c: '2026-01-01T00:00:00Z', i: 'x'.repeat(65) })).toString(
        'base64url',
      ),
    ],
    ['an empty string', ''],
  ])('refuses %s with one undetailed error', (_label, raw) => {
    expect(() => decodeCursor(raw)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(raw)).toThrow('The cursor is not valid');
  });
});
