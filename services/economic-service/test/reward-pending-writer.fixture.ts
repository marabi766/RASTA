import { type ChildProcess, fork } from 'node:child_process';
import { resolve } from 'node:path';
import { runWithContext } from '@rasta/nest-common';
import { type PendingFixtureStore, RewardFixtureJournal } from '../src/reward/fixture-journal';
import { openPendingFixtureStore } from '../src/reward/fixture-store';
import { asOf, fixtureEnv, organizationId, system } from './reward-fixture-recovery.fixture';

type Write =
  | { kind: 'stage'; batch: unknown }
  | {
      kind: 'postings';
      pending: string;
      changes: Parameters<PendingFixtureStore['savePostings']>[2];
    };

// Only private IPC carries synthetic inputs, including Date values. The
// isolated writer has no recovery instance, service configuration or broker.
export function startPendingWriter(directory: string, write: Write): ChildProcess {
  const writer = fork(__filename, [directory], {
    cwd: resolve(__dirname, '..'),
    env: { NODE_ENV: 'test' },
    execArgv: ['-r', require.resolve('@swc-node/register')],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    timeout: 20_000,
  });
  writer.send(write);
  return writer;
}

if (require.main === module) {
  const directory = process.argv[2];
  if (!process.connected || !directory) throw new Error('Missing fixture channel');
  process.once('message', (write: Write) => {
    const store = openPendingFixtureStore(directory);
    const saved = runWithContext(system, () =>
      write.kind === 'stage'
        ? new RewardFixtureJournal(store, fixtureEnv).stage(write.batch, asOf)
        : store.savePostings(organizationId, write.pending, write.changes),
    );
    process.exitCode = saved ? 0 : 1;
    process.disconnect();
  });
}
