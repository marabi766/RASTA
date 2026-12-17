import { searchEntries, type SearchEntry } from './match';

const entries: readonly SearchEntry[] = [
  {
    id: 'driver',
    title: 'راننده و تخصیص',
    aliases: ['ناوگان'],
    href: '/drivers',
    group: 'module',
  },
  {
    id: 'asset',
    title: 'ماشین‌آلات',
    aliases: ['دارایی', 'ماشین آلات'],
    href: '/assets',
    group: 'module',
  },
  {
    id: 'office',
    title: 'دهیاری اله‌آباد',
    description: 'شهرستان زارچ · ناحیه ۱۲',
    href: '/organizations#organization-directory',
    group: 'organization',
  },
];

describe('searchEntries', () => {
  it.each(['ماشين‌آلات', 'ماشینآلات', 'ماشین آلات', 'دَارایی', 'ماشنی'])(
    'finds the same section for «%s»',
    (query) => {
      expect(searchEntries(entries, query).map(({ id }) => id)).toEqual(['asset']);
    },
  );

  it('matches across the title and description and normalizes digits', () => {
    expect(searchEntries(entries, 'اله آباد ١٢').map(({ id }) => id)).toEqual(['office']);
  });

  it('puts a title match above an alias match', () => {
    const alternate = { ...entries[0]!, title: 'ناوگان' };
    expect(searchEntries([...entries, alternate], 'ناوگان')[0]).toBe(alternate);
  });

  it('does not apply typo tolerance to short queries', () => {
    expect(searchEntries(entries, 'نو')).toEqual([]);
  });

  it('leaves blank input as the unfiltered authorized catalog', () => {
    expect(searchEntries(entries, ' ​ ')).toEqual(entries);
  });
});

it('matches a record identifier typed with Persian digits or without its punctuation', () => {
  const records = [
    {
      id: 'asset:AST-NO-2026',
      title: 'ماشین',
      href: '/assets/AST-NO-2026',
      group: 'asset',
      identifier: 'AST-NO-2026',
    },
  ] as const;
  expect(searchEntries(records, 'astno۲۰۲۶')).toEqual(records);
});
