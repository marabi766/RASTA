import { normalizePersianText, toLatinDigits, withoutBidiControls } from '@/lib/format';

export type RecordSearchGroup =
  | 'asset'
  | 'project'
  | 'warehouse'
  | 'product'
  | 'order'
  | 'buyerRfq'
  | 'supplier'
  | 'supplierOrder'
  | 'sellerOffer';

export interface SearchEntry {
  readonly id: string;
  readonly title: string;
  readonly href: string;
  readonly group: 'module' | 'organization' | RecordSearchGroup;
  readonly identifier?: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
}

export const MAX_SEARCH_LENGTH = 100;
const MIN_FUZZY_LENGTH = 4;

export function isCommercialRecord(group: SearchEntry['group']): boolean {
  return (
    group === 'product' ||
    group === 'order' ||
    group === 'buyerRfq' ||
    group === 'supplier' ||
    group === 'supplierOrder' ||
    group === 'sellerOffer'
  );
}

function normalize(value: string): string {
  return toLatinDigits(
    normalizePersianText(withoutBidiControls(value.normalize('NFKC')))
      .toLowerCase()
      .replace(/[\p{M}\u0640]/gu, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim(),
  );
}

/** Accept one omitted, added, mistyped or transposed letter. */
function oneEditAway(query: string, word: string): boolean {
  if (query.length === word.length) {
    const first = query.split('').findIndex((letter, index) => letter !== word[index]);
    if (first < 0) return true;
    if (query.slice(first + 1) === word.slice(first + 1)) return true;
    return (
      query[first] === word[first + 1] &&
      query[first + 1] === word[first] &&
      query.slice(first + 2) === word.slice(first + 2)
    );
  }

  if (Math.abs(query.length - word.length) !== 1) return false;
  const [shorter, longer] = query.length < word.length ? [query, word] : [word, query];
  const first = shorter.split('').findIndex((letter, index) => letter !== longer[index]);
  return first < 0 || shorter.slice(first) === longer.slice(first + 1);
}

function matchWords(query: readonly string[], field: string, fuzzyField = field): number {
  const words = field.split(' ');
  const fuzzyWords = fuzzyField === field ? words : fuzzyField.split(' ');
  let score = 0;
  for (const token of query) {
    if (words.includes(token)) score += 4;
    else if (words.some((word) => word.startsWith(token))) score += 3;
    else if (token.length >= MIN_FUZZY_LENGTH && fuzzyWords.some((word) => oneEditAway(token, word)))
      score += 1;
    else return 0;
  }

  return score;
}

export function searchEntries(entries: readonly SearchEntry[], input: string): SearchEntry[] {
  const query = normalize(input.slice(0, MAX_SEARCH_LENGTH));
  if (!query) return [...entries];

  const parts = query.split(' ');
  const compactQuery = parts.join('');
  const results: { entry: SearchEntry; score: number }[] = [];

  for (const entry of entries) {
    const title = normalize(entry.title);
    const identifier = normalize(entry.identifier ?? '');
    const fields = [identifier, ...[entry.description ?? '', ...(entry.aliases ?? [])].map(normalize)];
    const words = [title, ...fields].join(' ');
    // A single edit can identify a different commercial record. Only tolerate typos in titles.
    const fuzzyField = isCommercialRecord(entry.group) ? title : words;
    let score = matchWords(parts, words, fuzzyField);
    if (identifier && identifier.replaceAll(' ', '') === compactQuery) score += 120;
    else if (title === query) score += 100;
    else if (title.startsWith(query)) score += 60;
    else if (title.includes(query) || title.replaceAll(' ', '').includes(compactQuery)) score += 40;
    else if (fields.some((field) => field.includes(query))) score += 20;
    if (score > 0) results.push({ entry, score });
  }

  return results.sort((a, b) => b.score - a.score).map(({ entry }) => entry);
}
