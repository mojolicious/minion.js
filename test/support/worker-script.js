// Script without mojo.js application that starts its own workers with child processes
import {writeSync} from 'node:fs';
import Minion from '../../src/minion.ts';
import Pg from '@mojojs/pg';

writeSync(1, 'loaded\n');

const minion = new Minion(new Pg(process.env.TEST_ONLINE, {searchPath: [process.env.TEST_SCHEMA]}));
minion.addTask('once', async job => {
  writeSync(1, 'performed\n');
  await job.finish(process.pid);
});

const workers = ['one', 'two'].map(queue => {
  const status = {dequeueTimeout: 1000, jobs: 1, queues: [queue], spare: 0};
  return minion.worker({fork: true, status});
});
await Promise.all(workers.map(worker => worker.start()));

writeSync(1, 'started\n');
process.on('SIGTERM', async () => {
  await Promise.all(workers.map(worker => worker.stop()));
});
