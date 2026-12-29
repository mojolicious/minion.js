// Admin UI with fixtures and a browser for every test file (must be torn down even if tests fail)
import assert from 'node:assert/strict';
import {minionPlugin, minionAdminPlugin} from '../../../src/minion.ts';
import mojo, {Server} from '@mojojs/core';
import Pg from '@mojojs/pg';
import {chromium} from 'playwright';

export const skipUnlessOnline =
  process.env.TEST_ONLINE === undefined ? {skip: 'set TEST_ONLINE to enable this test'} : {};

export async function launchUi(schema) {
  const server = await startServer(schema);

  const browser = await chromium.launch(process.env.TEST_HEADLESS === '0' ? {headless: false, slowMo: 500} : {});
  const context = await browser.newContext();
  const page = await context.newPage();
  const url = `${server.urls[0].toString().replace(/\/$/, '')}/minion`;

  const errorLogs = [];
  page.on('console', message => {
    if (message.type() === 'error') errorLogs.push(message.text());
  });
  page.on('pageerror', error => errorLogs.push(error.message));

  const teardown = async () => {
    await context.close();
    await browser.close();
    await server.stop();
    await server.app.models.minion.end();
  };

  return {server, browser, context, page, url, errorLogs, teardown};
}

export function assertNoConsoleErrors(t, errorLogs) {
  for (const message of errorLogs) t.diagnostic(`Unexpected console error: ${message.replace(/\s+/g, ' ')}`);
  assert.equal(errorLogs.length, 0, 'no console errors');
}

// Data is loaded after navigation
export async function loaded(page, action) {
  const list = res => res.request().method() === 'GET' && /\/api\/(jobs|locks|schedules|workers)\?/.test(res.url());
  await Promise.all([page.waitForResponse(list), action()]);
  await page.locator('table[aria-busy=true]').waitFor({state: 'detached'});
}

// Total from the list header ("30 jobs")
export async function total(page) {
  return page.locator('.minion-list-title').evaluate(el =>
    [...el.children]
      .map(child => child.textContent.trim())
      .filter(text => text !== '')
      .join(' ')
  );
}

async function startServer(schema) {
  // Isolate tests
  const pg = new Pg(process.env.TEST_ONLINE, {searchPath: [schema]});
  await pg.rawQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pg.rawQuery(`CREATE SCHEMA ${schema}`);

  const app = mojo();
  app.log.level = 'warn';
  app.plugin(minionPlugin, {config: pg});
  const minion = app.models.minion;
  await minion.update();

  minion.addTask('test', () => {
    // Do nothing
  });
  minion.addTask('fail', () => {
    throw new Error('Something went wrong');
  });

  // Finished parent with a finished child (1, 2) and a failed job (3)
  const parent = await minion.enqueue('test', [1], {notes: {stage: 'ingest'}});
  await minion.enqueue('test', [2], {parents: [parent]});
  await minion.enqueue('fail');
  await minion.performJobs();

  // Active job (4) held by a busy worker (2) with 4 slots and 1 spare, and an idle worker (3) without status
  const busy = await minion.worker({status: {jobs: 4, spare: 1}}).register();
  await minion.enqueue('test', [3], {queue: 'important'});
  await busy.dequeue(0, {queues: ['important']});
  const idle = minion.worker();
  idle.status = {};
  await idle.register();

  // Delayed job (5) and enough inactive jobs (6-30) for pagination
  await minion.enqueue('test', [4], {delay: 3600000});
  for (let i = 0; i < 25; i++) {
    await minion.enqueue('bulk');
  }

  // Named locks
  await minion.lock('nightly_import', 3600000);
  await minion.lock('cache_rebuild', 3600000);

  // Schedules, one of them paused
  await minion.schedule('daily_cleanup', '0 4 * * *', 'test');
  await minion.schedule('hourly_sync', '0 * * * *', 'test', [], {queue: 'important'});
  await minion.schedule('weekly_report', '0 9 * * MON', 'test');
  await minion.pauseSchedule('weekly_report');

  // Last run of a schedule (without dispatching another job)
  await pg.query`
    UPDATE minion_schedules SET last_job = ${parent}, last_run = NOW() - INTERVAL '1 day' WHERE name = 'daily_cleanup'
  `;

  app.get('/home', async ctx => await ctx.render({text: 'Home'})).name('home');
  app.plugin(minionAdminPlugin, {returnTo: 'home'});

  const server = new Server(app, {listen: ['http://127.0.0.1:0'], quiet: true});
  await server.start();
  return server;
}
