import { runWithContext } from '@rasta/nest-common';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import { asOf, fixtureEnv, system } from './reward-fixture-recovery.fixture';
import { openPendingFixtureStore } from './reward-pending-store.fixture';

// Private IPC from the test sends a synthetic batch, including Date values.
// This process has no recovery instance and exits immediately after staging.
const directory = process.argv[2];
if (!process.connected || !directory) throw new Error('Missing fixture channel');
process.once('message', (batch: unknown) => {
  const journal = new RewardFixtureJournal(openPendingFixtureStore(directory), fixtureEnv);
  const staged = runWithContext(system, () => journal.stage(batch, asOf));
  process.exitCode = staged ? 0 : 1;
  process.disconnect();
});
