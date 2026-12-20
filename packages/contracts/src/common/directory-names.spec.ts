import { ORGANIZATION_NAME_PATTERN, PERSON_NAME_PATTERN } from './directory-names';

describe('shared directory name alphabets', () => {
  it('accepts Persian and Latin orthography and keeps organization punctuation out of person names', () => {
    for (const name of ['نام‌خانوادگی', "O'Neil", 'نام-نمونه', 'مثال. دوم']) {
      expect(name).toMatch(PERSON_NAME_PATTERN);
      expect(name).toMatch(ORGANIZATION_NAME_PATTERN);
    }
    for (const label of ['دهیاری، بخش یک', 'دفتر (مرکزی)', 'سازمان «نمونه»', 'Office/Office']) {
      expect(label).toMatch(ORGANIZATION_NAME_PATTERN);
      expect(label).not.toMatch(PERSON_NAME_PATTERN);
    }
  });
  it.each(['کنترل\u202eمتن', 'نام\u2068', '\u061cجهت', '<script>', 'نمونه🙂'])(
    'refuses unsafe names %#',
    (name) => {
      expect(name).not.toMatch(PERSON_NAME_PATTERN);
      expect(name).not.toMatch(ORGANIZATION_NAME_PATTERN);
    },
  );
});
