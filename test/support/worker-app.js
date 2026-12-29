// Application for tests that need a real worker process
import {appendFileSync} from 'node:fs';
import {setTimeout} from 'node:timers/promises';
import {minionPlugin} from '../../src/minion.ts';
import mojo from '@mojojs/core';
import Pg from '@mojojs/pg';

if (process.env.TEST_BROKEN_CHILD === '1' && process.env.MINION_CHILD === '1') throw new Error('Broken child');

if (process.env.TEST_SLOW_CHILD === '1' && process.env.MINION_CHILD === '1') await setTimeout(60000);

const app = mojo();
app.log.level = 'fatal';
app.plugin(minionPlugin, {
  autoUpdate: false,
  config: new Pg(process.env.TEST_ONLINE, {searchPath: [process.env.TEST_SCHEMA]})
});
app.onStop(async () => appendFileSync(1, 'app stopped\n'));

const minion = app.models.minion;
const started = job => job.note({pid: process.pid});

minion.addTask('pid', async job => {
  await job.finish(process.pid);
});
minion.addTask('sleep', async (job, ms) => {
  await started(job);
  await setTimeout(ms);
});
minion.addTask('block', async (job, ms) => {
  await started(job);
  const end = Date.now() + ms;
  while (Date.now() < end);
});
minion.addTask('fail', async () => {
  throw new Error('Intentional');
});
minion.addTask('invalid', async () => {
  throw new Error('Null character: \0');
});
minion.addTask('exit', async (job, code) => process.exit(code));
minion.addTask('stray', async () => {
  Promise.reject(new Error('Stray'));
  await setTimeout(5000);
});
minion.addTask('dieLater', async () => {
  globalThis.setTimeout(() => process.exit(1), 300);
});

app.start();
