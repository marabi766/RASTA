// A GET reloads the document. Carry only two fingerprints to the next
// comparison in this tab, never an id, a stamp or an order submission key.
export interface SortChoice {
  readonly page: string;
  readonly terms: string;
}

const SORT_CHOICE_KEY = 'rasta.marketplace.sort-choice.v1';
const SORT_CHOICE_MAX_AGE_MS = 60_000;

export function saveSortedChoice(choice: SortChoice | null): void {
  try {
    window.sessionStorage.removeItem(SORT_CHOICE_KEY);
    if (choice) {
      window.sessionStorage.setItem(
        SORT_CHOICE_KEY,
        `${Date.now()}:${choice.page}:${choice.terms}`,
      );
    }
  } catch {
    // Storage may be disabled. Keep the normal GET and require a new choice.
  }
}

export function takeSortedChoice(): SortChoice | null {
  try {
    const saved = window.sessionStorage.getItem(SORT_CHOICE_KEY);
    if (saved === null) return null;
    window.sessionStorage.removeItem(SORT_CHOICE_KEY);
    const [time, page, terms, extra] = saved.split(':', 4);
    const age = Date.now() - Number(time);
    if (!page || !terms || extra !== undefined) return null;
    if (!Number.isSafeInteger(age) || age < 0 || age > SORT_CHOICE_MAX_AGE_MS) return null;
    return { page, terms };
  } catch {
    return null;
  }
}
