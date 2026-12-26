import { rmSync } from 'node:fs';
import { completedPurchase, economic } from './province-purchase-fixtures.mjs';

const { RewardFixtureJournal } = economic('./dist/reward/fixture-journal.js');
const { createPendingFixtureDirectory, openPendingFixtureStore } = economic(
  './dist/reward/fixture-store.js',
);

export function localJournalStore(t) {
  // node --test leaves NODE_ENV unset. Never override an explicit environment.
  if (process.env.NODE_ENV === undefined) {
    process.env.NODE_ENV = 'test';
    t.after(() => {
      delete process.env.NODE_ENV;
    });
  }
  const directory = createPendingFixtureDirectory();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return () => openPendingFixtureStore(directory);
}

// Older writers could stop after saving the histories but before clearing pending.
// Keep the real store and its compare-and-swap checks for both steps.
export function interruptedJournal(store, options) {
  return new RewardFixtureJournal(
    {
      ...store,
      savePostings(id, pending, { clearPending, ...changes }) {
        if (!clearPending) return store.savePostings(id, pending, changes);
        store.savePostings(id, pending, changes);
        return false;
      },
    },
    options,
  );
}

export async function provinceRewardScenario(t, options) {
  const order = await completedPurchase(t, options.RASTA_PROVINCE_PROFILE);
  const tenant = { organizationId: order.scope.organizationId };
  const reopen = localJournalStore(t);
  return {
    ...order,
    tenant,
    reopen,
    batch: (issuances) => ({ ...tenant, purchases: [order.record], issuances }),
  };
}
