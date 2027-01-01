/** A fresh document GET can recover even when the pending action blocks the router. */
export function replaceDecisionPage(href: string): void {
  try {
    window.location.replace(href);
  } catch {
    // If navigation is blocked the page retains its read-only link and the write lock.
  }
}
