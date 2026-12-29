import assert from 'node:assert/strict';
import test from 'node:test';
import {minionPlugin, minionAdminPlugin, version} from '../src/minion.ts';
import mojo from '@mojojs/core';
import Pg from '@mojojs/pg';

const skip = process.env.TEST_ONLINE === undefined ? {skip: 'set TEST_ONLINE to enable this test'} : {};

const iso = /^\d{4}-\d\d-\d\dT/;

test('Admin', skip, async t => {
  // Isolate tests
  const pg = new Pg(process.env.TEST_ONLINE, {searchPath: ['minion_admin_test']});
  await pg.query`DROP SCHEMA IF EXISTS minion_admin_test CASCADE`;
  await pg.query`CREATE SCHEMA minion_admin_test`;

  const app = mojo();
  app.plugin(minionPlugin, {config: pg});
  app.plugin(minionAdminPlugin);

  app.any('/home').name('test_home');
  app.get('/dark', async ctx => {
    ctx.res.setCookie('minion_theme', 'dark', {path: '/'});
    await ctx.render({text: 'Dark'});
  });

  const ua = await app.newTestUserAgent();
  t.after(() => ua.stop());

  const minion = app.models.minion;
  minion.addTask('test', () => {
    // Do nothing
  });
  const finished = await minion.enqueue('test');
  await minion.performJobs();
  const inactive = await minion.enqueue('test');

  const dataConfig = () => JSON.parse(ua._html.at('#minion').attr['data-config']);

  let config;
  await t.test('Single page app', async () => {
    for (const path of ['/minion', '/minion/jobs', '/minion/locks', '/minion/schedules', '/minion/workers']) {
      (await ua.getOk(path))
        .statusIs(200)
        .elementExists('#minion[data-config]')
        .elementExists('script[type=module]')
        .elementExists('html[data-bs-theme=light]');
    }
    config = dataConfig();
    assert.equal(config.base, '/minion');
    assert.equal(config.returnTo, '/');
    assert.equal(config.version, version);
    assert.equal(config.backend, 'Pg');
    assert.equal(config.missingAfter, 1800);
    assert.deepEqual(config.tasks, ['test']);
    assert.ok(config.csrfToken);
  });

  await t.test('Dark mode', async () => {
    (await ua.getOk('/dark')).statusIs(200);
    (await ua.getOk('/minion')).statusIs(200).elementExists('html[data-bs-theme=dark]');
  });

  await t.test('Stats', async () => {
    (await ua.getOk('/minion/api/stats'))
      .statusIs(200)
      .jsonIs(0, '/active_jobs')
      .jsonIs(0, '/active_locks')
      .jsonIs(0, '/active_workers')
      .jsonIs(0, '/delayed_jobs')
      .jsonIs(2, '/enqueued_jobs')
      .jsonIs(0, '/failed_jobs')
      .jsonIs(1, '/finished_jobs')
      .jsonIs(1, '/inactive_jobs')
      .jsonIs(0, '/inactive_schedules')
      .jsonIs(0, '/inactive_workers')
      .jsonIs(0, '/schedules')
      .jsonHas('/uptime');
  });

  await t.test('History', async () => {
    (await ua.getOk('/minion/api/history')).statusIs(200).jsonHas('/daily/23/epoch');
    assert.equal(JSON.parse(ua.body).daily.length, 24);
  });

  await t.test('Jobs', async () => {
    (await ua.getOk('/minion/api/jobs?state=inactive'))
      .statusIs(200)
      .jsonIs(inactive, '/jobs/0/id')
      .jsonIs(1, '/total')
      .jsonIs(10, '/limit')
      .jsonIs(0, '/offset');
    let json = JSON.parse(ua.body);
    assert.equal(json.jobs.length, 1);
    assert.match(json.jobs[0].created, iso);

    (await ua.getOk('/minion/api/jobs?state=finished')).statusIs(200).jsonIs(finished, '/jobs/0/id');
    json = JSON.parse(ua.body);
    assert.equal(json.jobs.length, 1);
    assert.match(json.jobs[0].finished, iso);

    (await ua.getOk('/minion/api/jobs?limit=1&offset=1'))
      .statusIs(200)
      .jsonIs(finished, '/jobs/0/id')
      .jsonIs(2, '/total')
      .jsonIs(1, '/limit')
      .jsonIs(1, '/offset');
    assert.equal(JSON.parse(ua.body).jobs.length, 1);
  });

  await t.test('Task filter', async () => {
    const id = await minion.enqueue('unregistered');
    (await ua.getOk('/minion/api/jobs?task=unregistered')).statusIs(200).jsonIs(id, '/jobs/0/id');
    assert.equal(JSON.parse(ua.body).jobs.length, 1);
    await (await minion.job(id)).remove();
  });

  await t.test('Invalid ids', async () => {
    (await ua.getOk('/minion/api/jobs?id=abc')).statusIs(200).jsonIs([], '/jobs').jsonIs(0, '/total');
    (await ua.getOk(`/minion/api/jobs?id=${inactive}&id=1.5`)).statusIs(200).jsonIs([], '/jobs');
    (await ua.getOk('/minion/api/workers?id=abc')).statusIs(200).jsonIs([], '/workers').jsonIs(0, '/total');
  });

  await t.test('Invalid limit and offset', async () => {
    (await ua.getOk('/minion/api/jobs?limit=-1&offset=-1')).statusIs(200).jsonIs(10, '/limit').jsonIs(0, '/offset');
    (await ua.getOk('/minion/api/jobs?limit=0')).statusIs(200).jsonIs(10, '/limit');
    (await ua.getOk('/minion/api/locks?limit=-1')).statusIs(200).jsonIs(10, '/limit');
    (await ua.getOk('/minion/api/schedules?offset=-5')).statusIs(200).jsonIs(0, '/offset');
    (await ua.getOk('/minion/api/workers?limit=abc')).statusIs(200).jsonIs(10, '/limit');
  });

  await t.test('Workers', async () => {
    (await ua.getOk('/minion/api/workers')).statusIs(200).jsonIs([], '/workers').jsonIs(0, '/total');
    const worker = await minion.worker().register();
    (await ua.getOk('/minion/api/workers')).statusIs(200).jsonIs(worker.id, '/workers/0/id');
    assert.match(JSON.parse(ua.body).workers[0].started, iso);
    (await ua.getOk(`/minion/api/workers?id=${worker.id}`)).statusIs(200).jsonIs(worker.id, '/workers/0/id');
    await worker.unregister();
    (await ua.getOk('/minion/api/workers')).statusIs(200).jsonIs([], '/workers');
  });

  await t.test('Locks', async () => {
    await minion.lock('foo', 3600000);
    (await ua.getOk('/minion/api/stats')).statusIs(200).jsonIs(1, '/active_locks');
    await minion.lock('bar', 3600000);
    (await ua.getOk('/minion/api/stats')).statusIs(200).jsonIs(2, '/active_locks');
    (await ua.getOk('/minion/api/locks')).statusIs(200).jsonIs('bar', '/locks/0/name').jsonIs(2, '/locks/0/id');
    (await ua.getOk('/minion/api/locks?name=foo'))
      .statusIs(200)
      .jsonIs('foo', '/locks/0/name')
      .jsonIs(1, '/locks/0/id');
    assert.equal(JSON.parse(ua.body).locks.length, 1);
    (await ua.deleteOk('/minion/api/locks', {form: {name: 'bar', csrf_token: config.csrfToken}}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected named locks released.'});
    (await ua.getOk('/minion/api/locks')).statusIs(200).jsonIs('foo', '/locks/0/name');
    assert.equal(JSON.parse(ua.body).locks.length, 1);
    (await ua.deleteOk('/minion/api/locks', {form: {name: 'foo', csrf_token: config.csrfToken}}))
      .statusIs(200)
      .jsonIs('success', '/type');
    (await ua.getOk('/minion/api/locks')).statusIs(200).jsonIs([], '/locks');
  });

  await t.test('Manage jobs', async () => {
    const token = config.csrfToken;
    assert.equal((await (await minion.job(finished)).info()).state, 'finished');
    (await ua.patchOk('/minion/api/jobs', {form: {id: finished, do: 'retry', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected jobs retried.'});
    assert.equal((await (await minion.job(finished)).info()).state, 'inactive');
    (await ua.patchOk('/minion/api/jobs', {form: {id: finished, do: 'stop', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'info', message: 'Trying to stop all selected jobs.'});
    (await ua.patchOk('/minion/api/jobs', {form: {id: finished, do: 'sig_usr1', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'info', message: 'Trying to send USR1 signal to all selected jobs.'});

    const logs = app.log.capture('debug');
    (await ua.patchOk('/minion/api/jobs', {form: {id: finished, do: 'remove', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected jobs removed.'});
    logs.stop();
    assert.match(logs.toString(), new RegExp(`Jobs removed by user ".+": ${finished}`));
    assert.equal(await minion.job(finished), null);
  });

  await t.test('Invalid requests', async () => {
    const token = config.csrfToken;
    (await ua.patchOk('/minion/api/jobs', {form: {id: inactive, do: 'retry'}}))
      .statusIs(400)
      .jsonIs({type: 'danger', message: 'Invalid request.'});
    (await ua.patchOk('/minion/api/jobs', {form: {id: inactive, do: 'retry', csrf_token: 'wrong'}}))
      .statusIs(400)
      .jsonIs('danger', '/type');
    (await ua.patchOk('/minion/api/jobs', {form: {do: 'retry', csrf_token: token}})).statusIs(400);
    (await ua.patchOk('/minion/api/jobs', {form: {id: inactive, do: 'nope', csrf_token: token}})).statusIs(400);
    (await ua.patchOk('/minion/api/jobs', {form: {id: 'abc', do: 'retry', csrf_token: token}})).statusIs(400);
    (await ua.patchOk('/minion/api/schedules', {form: {name: 'foo', do: 'pause'}})).statusIs(400);
    (await ua.deleteOk('/minion/api/locks', {form: {name: 'foo'}})).statusIs(400);
    assert.equal((await (await minion.job(inactive)).info()).retries, 0);
  });

  await t.test('Missing jobs', async () => {
    const token = config.csrfToken;
    const form = [
      ['id', inactive],
      ['id', 99999],
      ['do', 'retry'],
      ['csrf_token', token]
    ];
    (await ua.patchOk('/minion/api/jobs', {form}))
      .statusIs(200)
      .jsonIs({type: 'danger', message: "Couldn't retry all jobs."});
    assert.equal((await (await minion.job(inactive)).info()).retries, 1);
    (await ua.patchOk('/minion/api/jobs', {form: {id: 99999, do: 'remove', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'danger', message: "Couldn't remove all jobs."});
  });

  await t.test('Schedules', async () => {
    const token = config.csrfToken;
    (await ua.getOk('/minion/api/schedules')).statusIs(200).jsonIs([], '/schedules').jsonIs(0, '/total');
    await minion.schedule('daily', '0 4 * * *', 'test');
    await minion.schedule('hourly', '0 * * * *', 'test');
    (await ua.getOk('/minion/api/stats')).statusIs(200).jsonIs(2, '/schedules');
    (await ua.getOk('/minion/api/schedules'))
      .statusIs(200)
      .jsonIs('hourly', '/schedules/0/name')
      .jsonIs('daily', '/schedules/1/name')
      .jsonIs('0 4 * * *', '/schedules/1/cron');
    assert.match(JSON.parse(ua.body).schedules[1].next_run, iso);
    (await ua.getOk('/minion/api/schedules?name=daily')).statusIs(200).jsonIs('daily', '/schedules/0/name');
    assert.equal(JSON.parse(ua.body).schedules.length, 1);
    (await ua.patchOk('/minion/api/schedules', {form: {name: 'daily', do: 'pause', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected schedules paused.'});
    (await ua.getOk('/minion/api/stats')).statusIs(200).jsonIs(1, '/schedules').jsonIs(1, '/inactive_schedules');
    (await ua.patchOk('/minion/api/schedules', {form: {name: 'daily', do: 'resume', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected schedules resumed.'});
    (await ua.getOk('/minion/api/stats')).statusIs(200).jsonIs(2, '/schedules');
    const form = [
      ['name', 'daily'],
      ['name', 'hourly'],
      ['do', 'remove'],
      ['csrf_token', token]
    ];
    (await ua.patchOk('/minion/api/schedules', {form}))
      .statusIs(200)
      .jsonIs({type: 'success', message: 'All selected schedules removed.'});
    (await ua.getOk('/minion/api/schedules')).statusIs(200).jsonIs([], '/schedules');
    (await ua.patchOk('/minion/api/schedules', {form: {name: 'gone', do: 'remove', csrf_token: token}}))
      .statusIs(200)
      .jsonIs({type: 'danger', message: "Couldn't remove all schedules."});
  });

  await t.test('Bundled static files', async () => {
    (await ua.getOk('/static/minion/app/minion.js')).statusIs(200).typeLike(/javascript/);
    (await ua.getOk('/static/minion/app/minion.css')).statusIs(200).typeLike(/text\/css/);
    for (const [, file] of ua.body.toString().matchAll(/url\(\.\/([^)?#]+)/g)) {
      (await ua.getOk(`/static/minion/app/${file}`)).statusIs(200);
    }
  });

  await t.test('Different prefix and return route', async () => {
    app.plugin(minionAdminPlugin, {route: app.any('/also_minion'), returnTo: 'test_home'});
    (await ua.getOk('/also_minion')).statusIs(200);
    const config = dataConfig();
    assert.equal(config.base, '/also_minion');
    assert.equal(config.returnTo, '/home');
    (await ua.getOk('/also_minion/api/stats')).statusIs(200).jsonHas('/uptime');
  });

  // Clean up once we are done
  await pg.query`DROP SCHEMA minion_admin_test CASCADE`;

  await pg.end();
});
