// Only serialized records survive a module restart. Match PendingFixtureStore's
// compare-and-swap contract for both enabled streams, even in a single-flow test.
export function journalStorage(organizationId) {
  let row = { pending: null, purchases: null, issuances: null };
  function replace(tenant, expected, next) {
    if (tenant !== organizationId || row.pending !== expected) return false;
    row.pending = next;
    return true;
  }
  return {
    read: (tenant) => (tenant === organizationId ? row.pending : null),
    readPurchases: (tenant) => (tenant === organizationId ? row.purchases : undefined),
    readIssuances: (tenant) => (tenant === organizationId ? row.issuances : undefined),
    create: (tenant, next) => Boolean(next) && replace(tenant, null, next),
    replace: (tenant, expected, next) =>
      Boolean(expected && next) && replace(tenant, expected, next),
    remove: (tenant, expected) => Boolean(expected) && replace(tenant, expected, null),
    savePostings(tenant, pending, changes) {
      if (
        tenant !== organizationId ||
        !pending ||
        row.pending !== pending ||
        (!changes.purchases && !changes.issuances)
      )
        return false;
      const next = { ...row, pending: changes.replacePending ?? pending };
      for (const stream of ['purchases', 'issuances']) {
        const change = changes[stream];
        if (!change) continue;
        if (row[stream] !== change.expected || (row[stream] !== null && change.record === null))
          return false;
        next[stream] = change.record;
      }
      row = next;
      return true;
    },
  };
}
