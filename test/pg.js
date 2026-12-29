import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import Minion from '../src/minion.ts';
import mojo, {util} from '@mojojs/core';
import Pg from '@mojojs/pg';

const skip = process.env.TEST_ONLINE === undefined ? {skip: 'set TEST_ONLINE to enable this test'} : {};

test('PostgreSQL backend', skip, async t => {
  // Isolate tests
  const pg = new Pg(process.env.TEST_ONLINE, {searchPath: ['minion_backend_test']});
  await pg.query`DROP SCHEMA IF EXISTS minion_backend_test CASCADE`;
  await pg.query`CREATE SCHEMA minion_backend_test`;

  const minion = new Minion(pg);
  await minion.update();

  await t.test('Nothing to repair', async () => {
    await minion.repair();
    assert.ok(minion.backend !== undefined);
    assert.ok(minion.app instanceof mojo().constructor);
  });

  await t.test('Migrate up and down', async () => {
    assert.equal(await minion.backend.pg.migrations.active(), 26);
    await minion.backend.pg.migrations.migrate(0);
    assert.equal(await minion.backend.pg.migrations.active(), 0);
    await minion.backend.pg.migrations.migrate();
    assert.equal(await minion.backend.pg.migrations.active(), 26);
    assert.equal(minion.backend.name, 'Pg');
  });

  await t.test('Register and unregister', async () => {
    const worker = minion.worker();
    await worker.register();
    assert.deepEqual((await worker.info()).started instanceof Date, true);
    const notified = (await worker.info()).notified;
    assert.deepEqual(notified instanceof Date, true);
    const id = worker.id;
    await worker.register();
    await util.sleep(500);
    await worker.register();
    assert.deepEqual((await worker.info()).notified > notified, true);
    await worker.unregister();
    assert.equal(await worker.info(), null);
    await worker.register();
    assert.notEqual(worker.id, id);
    assert.equal((await worker.info()).host, os.hostname());
    await worker.unregister();
    assert.equal(await worker.info(), null);
  });

  await t.test('Job results', async () => {
    minion.addTask('test', async () => {
      return;
    });
    const worker = minion.worker();
    await worker.register();

    const id = await minion.enqueue('test');
    const promise = minion.result(id, {interval: 0});
    const job = await worker.dequeue(0);
    assert.equal(job.id, id);
    assert.deepEqual(await job.note({foo: 'bar'}), true);
    assert.deepEqual(await job.finish({just: 'works'}), true);
    const info = await promise;
    assert.deepEqual(info.result, {just: 'works'});
    assert.deepEqual(info.notes, {foo: 'bar'});

    let failed;
    const id2 = await minion.enqueue('test');
    assert.notEqual(id2, id);
    const promise2 = minion.result(id2, {interval: 0}).catch(reason => (failed = reason));
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.notEqual(job2.id, id);
    assert.deepEqual(await job2.fail({just: 'works too'}), true);
    await promise2;
    assert.deepEqual(failed.result, {just: 'works too'});

    const promise3 = minion.result(id, {interval: 0});
    const info2 = await promise3;
    assert.deepEqual(info2.result, {just: 'works'});
    assert.deepEqual(info2.notes, {foo: 'bar'});

    let finished;
    failed = undefined;
    const job3 = await minion.job(id);
    assert.deepEqual(await job3.retry(), true);
    assert.equal((await job3.info()).state, 'inactive');
    const ac = new AbortController();
    const signal = ac.signal;
    const promise4 = minion
      .result(id, {interval: 10, signal})
      .then(value => (finished = value))
      .catch(reason => (failed = reason));
    setTimeout(() => ac.abort(), 250);
    await promise4;
    assert.deepEqual(finished, undefined);
    assert.deepEqual(failed.name, 'AbortError');

    finished = undefined;
    failed = undefined;
    const job4 = await minion.job(id);
    assert.deepEqual(await job4.remove(), true);
    const promise5 = minion
      .result(id, {interval: 10, signal})
      .then(value => (finished = value))
      .catch(reason => (failed = reason));
    await promise5;
    assert.equal(finished, null);
    assert.deepEqual(failed, undefined);

    await worker.unregister();
  });

  await t.test('Wait for job', async () => {
    const worker = await minion.worker().register();
    setTimeout(() => minion.enqueue('test'), 500);

    // Notifications are shared by all schemas, so jobs from tests running in parallel can wake us up early
    const start = Date.now();
    let job = null;
    while (job === null && Date.now() - start < 10000) job = await worker.dequeue(10000);
    assert.notDeepEqual(job, null);
    await job.finish({one: ['two', ['three']]});
    assert.deepEqual((await job.info()).result, {one: ['two', ['three']]});
    await worker.unregister();
  });

  await t.test('Repair missing worker', async () => {
    const worker = await minion.worker().register();
    const worker2 = await minion.worker().register();
    assert.notEqual(worker.id, worker2.id);

    const id = await minion.enqueue('test');
    const job = await worker2.dequeue();
    assert.equal(job.id, id);
    assert.equal((await job.info()).state, 'active');
    const workerId = worker2.id;
    const missingAfter = minion.missingAfter + 1;
    assert.ok(await worker2.info());
    await minion.backend.pg.query`
      UPDATE minion_workers SET notified = NOW() - INTERVAL '1 millisecond' * ${missingAfter} WHERE id = ${workerId}
    `;

    await minion.repair();
    assert.equal(await worker2.info(), null);
    const info = await job.info();
    assert.equal(info.state, 'failed');
    assert.equal(info.result, 'Worker went away');
    await worker.unregister();
  });

  await t.test('Repair abandoned job', async () => {
    const worker = await minion.worker().register();
    await minion.enqueue('test');
    const job = await worker.dequeue();
    await worker.unregister();
    await minion.repair();
    const info = await job.info();
    assert.equal(info.state, 'failed');
    assert.equal(info.result, 'Worker went away');
  });

  await t.test('Repair abandoned job in minion_foreground queue (have to be handled manually)', async () => {
    const worker = await minion.worker().register();
    const id = await minion.enqueue('test', [], {queue: 'minion_foreground'});
    const job = await worker.dequeue(0, {queues: ['minion_foreground']});
    assert.equal(job.id, id);
    await worker.unregister();
    await minion.repair();
    const info = await job.info();
    assert.equal(info.state, 'active');
    assert.equal(info.queue, 'minion_foreground');
    assert.deepEqual(info.result, null);
  });

  await t.test('Repair old jobs', async () => {
    assert.equal(minion.removeAfter, 172800000);

    const worker = await minion.worker().register();
    const id = await minion.enqueue('test');
    const id2 = await minion.enqueue('test');
    const id3 = await minion.enqueue('test');

    await worker.dequeue().then(job => job.perform());
    await worker.dequeue().then(job => job.perform());
    await worker.dequeue().then(job => job.perform());

    const pg = minion.backend.pg;
    const finished = (
      await pg.query`SELECT EXTRACT(EPOCH FROM finished) AS finished FROM minion_jobs WHERE id = ${id2}`
    ).first.finished;
    await pg.query`UPDATE minion_jobs SET finished = TO_TIMESTAMP(${
      finished - (minion.removeAfter + 1000) / 1000
    }) WHERE id = ${id2}`;
    const finished2 = (
      await pg.query`SELECT EXTRACT(EPOCH FROM finished) AS finished FROM minion_jobs WHERE id = ${id3}`
    ).first.finished;
    await pg.query`UPDATE minion_jobs SET finished = TO_TIMESTAMP(${
      finished2 - (minion.removeAfter + 1000) / 1000
    }) WHERE id = ${id3}`;

    await worker.unregister();
    await minion.repair();
    assert.ok(await minion.job(id));
    assert.ok(!(await minion.job(id2)));
    assert.ok(!(await minion.job(id3)));
  });

  await t.test('Repair stuck jobs', async () => {
    assert.equal(minion.stuckAfter, 172800000);

    const worker = await minion.worker().register();
    const id = await minion.enqueue('test');
    const id2 = await minion.enqueue('test');
    const id3 = await minion.enqueue('test');
    const id4 = await minion.enqueue('test');

    const pg = minion.backend.pg;
    const stuck = minion.stuckAfter + 1;
    await pg.query`UPDATE minion_jobs SET delayed = NOW() - ${stuck} * INTERVAL '1 millisecond' WHERE id = ${id}`;
    await pg.query`UPDATE minion_jobs SET delayed = NOW() - ${stuck} * INTERVAL '1 millisecond' WHERE id = ${id2}`;
    await pg.query`UPDATE minion_jobs SET delayed = NOW() - ${stuck} * INTERVAL '1 millisecond' WHERE id = ${id3}`;
    await pg.query`UPDATE minion_jobs SET delayed = NOW() - ${stuck} * INTERVAL '1 millisecond' WHERE id = ${id4}`;

    const job = await worker.dequeue(0, {id: id4});
    await job.finish('Works!');
    const job2 = await worker.dequeue(0, {id: id2});
    await minion.repair();

    assert.equal((await job2.info()).state, 'active');
    assert.ok(await job2.finish());
    const job3 = await minion.job(id);
    assert.equal((await job3.info()).state, 'failed');
    assert.equal((await job3.info()).result, 'Job appears stuck in queue');
    const job4 = await minion.job(id3);
    assert.equal((await job4.info()).state, 'failed');
    assert.equal((await job4.info()).result, 'Job appears stuck in queue');
    const job5 = await minion.job(id4);
    assert.equal((await job5.info()).state, 'finished');
    assert.equal((await job5.info()).result, 'Works!');
    await worker.unregister();
  });

  await t.test('List workers', async () => {
    const worker = await minion.worker().register();
    const worker2 = minion.worker();
    worker2.status.whatever = 'works!';
    await worker2.register();
    const results = await minion.backend.listWorkers(0, 10);
    assert.equal(results.total, 2);

    const host = os.hostname();
    const batch = results.workers;
    assert.equal(batch[0].id, worker2.id);
    assert.equal(batch[0].host, host);
    assert.equal(batch[0].pid, process.pid);
    assert.deepEqual(batch[0].started instanceof Date, true);
    assert.equal(batch[1].id, worker.id);
    assert.equal(batch[1].host, host);
    assert.equal(batch[1].pid, process.pid);
    assert.deepEqual(batch[1].started instanceof Date, true);
    assert.ok(!batch[2]);

    const results2 = await minion.backend.listWorkers(0, 1);
    const batch2 = results2.workers;
    assert.equal(results2.total, 2);
    assert.equal(batch2[0].id, worker2.id);
    assert.equal(batch2[0].status.whatever, 'works!');
    assert.ok(!batch2[1]);
    worker2.status.whatever = 'works too!';
    await worker2.register();
    const batch3 = (await minion.backend.listWorkers(0, 1)).workers;
    assert.equal(batch3[0].status.whatever, 'works too!');
    const batch4 = (await minion.backend.listWorkers(1, 1)).workers;
    assert.equal(batch4[0].id, worker.id);
    assert.ok(!batch4[1]);
    await worker.unregister();
    await worker2.unregister();

    await minion.reset({all: true});

    const worker3 = await minion.worker({status: {test: 'one'}}).register();
    const worker4 = await minion.worker({status: {test: 'two'}}).register();
    const worker5 = await minion.worker({status: {test: 'three'}}).register();
    const worker6 = await minion.worker({status: {test: 'four'}}).register();
    const worker7 = await minion.worker({status: {test: 'five'}}).register();
    const workers = minion.workers();
    workers.fetch = 2;
    assert.ok(!workers.options.before);
    assert.equal((await workers.next()).status.test, 'five');
    assert.equal(workers.options.before, worker6.id);
    assert.equal((await workers.next()).status.test, 'four');
    assert.equal((await workers.next()).status.test, 'three');
    assert.equal(workers.options.before, worker4.id);
    assert.equal((await workers.next()).status.test, 'two');
    assert.equal((await workers.next()).status.test, 'one');
    assert.equal(workers.options.before, worker3.id);
    assert.ok(!(await workers.next()));

    const workers1 = minion.workers({ids: [worker4.id, worker6.id, worker3.id]});
    const result = [];
    for await (const worker of workers1) {
      result.push(worker.status.test);
    }
    assert.deepEqual(result, ['four', 'two', 'one']);

    const workers2 = minion.workers({ids: [worker4.id, worker6.id, worker3.id]});
    assert.ok(!workers2.options.before);
    assert.equal((await workers2.next()).status.test, 'four');
    assert.equal(workers2.options.before, worker3.id);
    assert.equal((await workers2.next()).status.test, 'two');
    assert.equal((await workers2.next()).status.test, 'one');
    assert.ok(!(await workers2.next()));

    const workers3 = minion.workers();
    workers3.fetch = 2;
    assert.equal((await workers3.next()).status.test, 'five');
    assert.equal((await workers3.next()).status.test, 'four');
    assert.equal(await workers3.total(), 5);
    await worker7.unregister();
    await worker6.unregister();
    await worker5.unregister();
    assert.equal((await workers3.next()).status.test, 'two');
    assert.equal((await workers3.next()).status.test, 'one');
    assert.ok(!(await workers3.next()));
    assert.equal(await workers3.total(), 4);
    assert.equal(await minion.workers().total(), 2);
    await worker4.unregister();
    await worker3.unregister();
  });

  await t.test('Exclusive lock', async () => {
    assert.ok(await minion.lock('foo', 3600000));
    assert.ok(!(await minion.lock('foo', 3600000)));
    assert.ok(await minion.unlock('foo'));
    assert.ok(!(await minion.unlock('foo')));
    assert.ok(await minion.lock('foo', -3600000));
    assert.ok(await minion.lock('foo', 0));
    assert.ok(!(await minion.isLocked('foo')));
    assert.ok(await minion.lock('foo', 3600000));
    assert.ok(await minion.isLocked('foo'));
    assert.ok(!(await minion.lock('foo', -3600000)));
    assert.ok(!(await minion.lock('foo', 3600000)));
    assert.ok(await minion.unlock('foo'));
    assert.ok(!(await minion.unlock('foo')));
    assert.ok(await minion.lock('foo', 3600000, {limit: 1}));
    assert.ok(!(await minion.lock('foo', 3600000, {limit: 1})));
    assert.ok(!(await minion.lock('neg', 3600000, {limit: -1})));
  });

  await t.test('Shared lock', async () => {
    assert.ok(await minion.lock('bar', 3600000, {limit: 3}));
    assert.ok(await minion.lock('bar', 3600000, {limit: 3}));
    assert.ok(await minion.isLocked('bar'));
    assert.ok(await minion.lock('bar', -3600000, {limit: 3}));
    assert.ok(await minion.lock('bar', 3600000, {limit: 3}));
    assert.ok(!(await minion.lock('bar', 3600000, {limit: 3})));
    assert.ok(await minion.lock('baz', 3600000, {limit: 3}));
    assert.ok(await minion.unlock('bar'));
    assert.ok(await minion.lock('bar', 3600000, {limit: 3}));
    assert.ok(await minion.unlock('bar'));
    assert.ok(await minion.unlock('bar'));
    assert.ok(await minion.unlock('bar'));
    assert.ok(!(await minion.unlock('bar')));
    assert.ok(!(await minion.isLocked('bar')));
    assert.ok(await minion.unlock('baz'));
    assert.ok(!(await minion.unlock('baz')));
  });

  await t.test('List locks', async () => {
    assert.equal((await minion.stats()).active_locks, 1);
    const results = await minion.backend.listLocks(0, 2);
    assert.equal(results.locks[0].name, 'foo');
    assert.ok(results.locks[0].id > 0);
    assert.deepEqual(results.locks[0].expires instanceof Date, true);
    assert.ok(!results.locks[1]);
    assert.equal(results.total, 1);
    await minion.unlock('foo');

    await minion.lock('yada', 3600000, {limit: 2});
    await minion.lock('test', 3600000, {limit: 1});
    await minion.lock('yada', 3600000, {limit: 2});
    assert.equal((await minion.stats()).active_locks, 3);
    const results2 = await minion.backend.listLocks(1, 1);
    assert.equal(results2.locks[0].name, 'test');
    assert.deepEqual(results2.locks[0].expires instanceof Date, true);
    assert.ok(!results2.locks[1]);
    assert.equal(results2.total, 3);

    const results3 = await minion.backend.listLocks(0, 10, {names: ['yada']});
    assert.equal(results3.locks[0].name, 'yada');
    assert.deepEqual(results3.locks[0].expires instanceof Date, true);
    assert.equal(results3.locks[1].name, 'yada');
    assert.deepEqual(results3.locks[1].expires instanceof Date, true);
    assert.ok(!results3.locks[2]);
    assert.equal(results3.total, 2);

    await minion.backend.pg
      .query`UPDATE minion_locks SET expires = NOW() - INTERVAL '1 second' * 1 WHERE name = 'yada'`;
    await minion.unlock('test');
    assert.equal((await minion.stats()).active_locks, 0);
    assert.deepEqual((await minion.backend.listLocks(0, 10)).total, 0);
  });

  await t.test('Expired locks are cleaned up', async () => {
    const pg = minion.backend.pg;
    const count = async name =>
      (await pg.query`SELECT COUNT(*) AS count FROM minion_locks WHERE name = ${name}`).first.count;
    await pg.query`INSERT INTO minion_locks (name, expires) VALUES ('clean1', NOW() - INTERVAL '1 second')`;
    await pg.query`INSERT INTO minion_locks (name, expires) VALUES ('clean2', NOW() - INTERVAL '1 second')`;
    assert.ok(await minion.lock('clean1', 3600000));
    assert.equal(await count('clean1'), 1);
    assert.equal(await count('clean2'), 1);
    await minion.repair();
    assert.equal(await count('clean2'), 0);
    assert.equal(await count('clean1'), 1);
    assert.ok(await minion.unlock('clean1'));
  });

  await t.test('Reset (locks)', async () => {
    await minion.enqueue('test');
    await minion.lock('test', 3600000);
    await minion.worker().register();
    assert.equal((await minion.backend.listJobs(0, 1)).total, 1);
    assert.equal((await minion.backend.listLocks(0, 1)).total, 1);
    assert.equal((await minion.backend.listWorkers(0, 1)).total, 1);
    await minion.reset({locks: true});
    assert.equal((await minion.backend.listJobs(0, 1)).total, 1);
    assert.equal((await minion.backend.listLocks(0, 1)).total, 0);
    assert.equal((await minion.backend.listWorkers(0, 1)).total, 1);
  });

  await t.test('Reset (all)', async () => {
    await minion.lock('test', 3600000);
    await minion.schedule('reset_test', '0 4 * * *', 'test');
    assert.equal((await minion.backend.listJobs(0, 1)).total, 1);
    assert.equal((await minion.backend.listLocks(0, 1)).total, 1);
    assert.equal((await minion.backend.listSchedules(0, 1)).total, 1);
    assert.equal((await minion.backend.listWorkers(0, 1)).total, 1);
    await minion.reset({all: true});
    assert.equal((await minion.backend.listJobs(0, 1)).total, 0);
    assert.equal((await minion.backend.listLocks(0, 1)).total, 0);
    assert.equal((await minion.backend.listSchedules(0, 1)).total, 0);
    assert.equal((await minion.backend.listWorkers(0, 1)).total, 0);
  });

  await t.test('Schedules', async () => {
    assert.equal((await minion.listSchedules(0, 10)).total, 0);
    const id = await minion.schedule('daily', '0 4 * * *', 'test');
    assert.ok(id > 0);
    const info = (await minion.listSchedules(0, 10)).schedules[0];
    assert.equal(info.id, id);
    assert.equal(info.name, 'daily');
    assert.equal(info.cron, '0 4 * * *');
    assert.equal(info.task, 'test');
    assert.deepEqual(info.args, []);
    assert.equal(info.attempts, 1);
    assert.equal(info.expire, null);
    assert.equal(info.lax, false);
    assert.deepEqual(info.notes, {});
    assert.equal(info.queue, 'default');
    assert.equal(info.priority, 0);
    assert.equal(info.paused, false);
    assert.equal(info.last_job, null);
    assert.equal(info.last_run, null);
    assert.ok(info.created instanceof Date);
    assert.ok(info.next_run > new Date());
    assert.equal(info.next_run.getUTCHours(), 4);
    assert.equal(info.next_run.getUTCMinutes(), 0);

    const next = info.next_run;
    assert.equal(await minion.schedule('daily', '0 4 * * *', 'test'), id);
    assert.deepEqual((await minion.listSchedules(0, 10)).schedules[0].next_run, next);
    await minion.schedule('daily', '30 5 * * *', 'test');
    const info2 = (await minion.listSchedules(0, 10)).schedules[0];
    assert.notDeepEqual(info2.next_run, next);
    assert.equal(info2.cron, '30 5 * * *');

    assert.ok(await minion.pauseSchedule('daily'));
    assert.equal((await minion.listSchedules(0, 10)).schedules[0].paused, true);
    assert.ok(await minion.resumeSchedule('daily'));
    assert.equal((await minion.listSchedules(0, 10)).schedules[0].paused, false);
    assert.equal(await minion.pauseSchedule('does_not_exist'), false);
    assert.equal(await minion.resumeSchedule('does_not_exist'), false);

    await minion.schedule('opts', '*/5 * * * *', 'test', [1, 2, 3], {
      attempts: 3,
      expire: 600000,
      lax: true,
      notes: {kind: 'unit'},
      priority: 5,
      queue: 'important'
    });
    const opts = (await minion.listSchedules(0, 10)).schedules.find(schedule => schedule.name === 'opts');
    assert.equal(opts.attempts, 3);
    assert.equal(opts.expire, 600000);
    assert.equal(opts.lax, true);
    assert.equal(opts.priority, 5);
    assert.equal(opts.queue, 'important');
    assert.deepEqual(opts.notes, {kind: 'unit'});
    assert.deepEqual(opts.args, [1, 2, 3]);

    // Long expiration times (30 days) and sub-second precision (rounded up)
    await minion.schedule('long', '@daily', 'test', [], {expire: 2592000000});
    assert.equal((await minion.listSchedules(0, 1, {names: ['long']})).schedules[0].expire, 2592000000);
    await minion.backend.pg
      .query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 minute' WHERE name = 'long'`;
    const [longDispatch] = await minion.dispatchSchedules();
    const longJob = await (await minion.job(longDispatch.job)).info();
    assert.ok(longJob.expires - longJob.created > 2591990000);
    await (await minion.job(longDispatch.job)).remove();
    await minion.schedule('long', '@daily', 'test', [], {expire: 1500});
    assert.equal((await minion.listSchedules(0, 1, {names: ['long']})).schedules[0].expire, 2000);
    assert.ok(await minion.unschedule('long'));

    // Expiration is stored in seconds for compatibility with Perl Minion
    const stored = await minion.backend.pg.query`SELECT expire FROM minion_schedules WHERE name = 'opts'`;
    assert.equal(stored.first.expire, 600);

    const byName = await minion.listSchedules(0, 10, {names: ['daily']});
    assert.equal(byName.total, 1);
    assert.equal(byName.schedules[0].name, 'daily');
    assert.equal((await minion.listSchedules(0, 10, {ids: [id]})).total, 1);
    assert.equal((await minion.listSchedules(0, 1)).schedules[0].name, 'opts');
    assert.equal((await minion.listSchedules(1, 1)).schedules[0].name, 'daily');
    assert.equal((await minion.listSchedules(0, 10, {before: opts.id})).schedules[0].name, 'daily');

    await assert.rejects(minion.schedule('bad', 'not a cron', 'test'), /Invalid cron/);
    assert.equal((await minion.listSchedules(0, 10, {names: ['bad']})).total, 0);

    assert.ok(await minion.unschedule('daily'));
    assert.ok(await minion.unschedule('opts'));
    assert.equal(await minion.unschedule('daily'), false);
    assert.equal((await minion.listSchedules(0, 10)).total, 0);
  });

  await t.test('Dispatch schedules', async () => {
    assert.deepEqual(await minion.dispatchSchedules(), []);

    const id = await minion.schedule('due', '0 4 * * *', 'test', [23], {expire: 60000, priority: 3});
    const pg = minion.backend.pg;
    await pg.query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 minute' WHERE id = ${id}`;

    const dispatched = await minion.dispatchSchedules();
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].id, id);
    assert.equal(dispatched[0].name, 'due');
    assert.ok(dispatched[0].job > 0);

    const job = await minion.job(dispatched[0].job);
    const jobInfo = await job.info();
    assert.equal(jobInfo.task, 'test');
    assert.deepEqual(jobInfo.args, [23]);
    assert.equal(jobInfo.priority, 3);
    assert.ok(jobInfo.expires - jobInfo.created >= 59000 && jobInfo.expires - jobInfo.created <= 61000);

    const info = (await minion.listSchedules(0, 10, {ids: [id]})).schedules[0];
    assert.equal(info.last_job, dispatched[0].job);
    assert.ok(info.last_run instanceof Date);
    assert.ok(info.next_run > new Date());

    assert.deepEqual(await minion.dispatchSchedules(), []);

    await pg.query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 hour' WHERE id = ${id}`;
    const before = (await minion.stats()).inactive_jobs;
    await minion.dispatchSchedules();
    assert.equal((await minion.stats()).inactive_jobs, before + 1);

    await pg.query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 minute' WHERE id = ${id}`;
    await minion.pauseSchedule('due');
    assert.deepEqual(await minion.dispatchSchedules(), []);
    await minion.resumeSchedule('due');
    await minion.unschedule('due');
  });

  await t.test('Dispatch schedules with concurrent dispatchers', async () => {
    const id = await minion.schedule('racy', '0 4 * * *', 'test');
    const pg = minion.backend.pg;
    await pg.query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 minute' WHERE id = ${id}`;

    const blocker = await pg.db();
    const tx = await blocker.begin();
    const lock =
      await blocker.query`SELECT pg_try_advisory_xact_lock(hashtext(CONCAT('minion.schedules.', CURRENT_SCHEMA()))) AS locked`;
    assert.equal(lock.first.locked, true);
    assert.deepEqual(await minion.dispatchSchedules(), []);
    await tx.commit();
    await blocker.release();

    assert.equal((await minion.dispatchSchedules()).length, 1);

    await minion.unschedule('racy');
    await minion.reset({all: true});
  });

  await t.test('Stats)', async () => {
    minion.addTask('add', async (job, first, second) => {
      await job.finish({added: first + second});
    });
    minion.addTask('fail', async () => {
      throw new Error('Intentional failure!');
    });

    const stats = await minion.stats();
    assert.equal(stats.workers, 0);
    assert.equal(stats.active_workers, 0);
    assert.equal(stats.inactive_workers, 0);
    assert.equal(stats.enqueued_jobs, 0);
    assert.equal(stats.active_jobs, 0);
    assert.equal(stats.failed_jobs, 0);
    assert.equal(stats.finished_jobs, 0);
    assert.equal(stats.inactive_jobs, 0);
    assert.equal(stats.delayed_jobs, 0);
    assert.equal(stats.active_locks, 0);
    assert.equal(stats.schedules, 0);
    assert.equal(stats.inactive_schedules, 0);
    assert.equal(typeof stats.uptime, 'number');

    await minion.schedule('stats_test', '@daily', 'test');
    await minion.schedule('stats_test2', '@daily', 'test');
    await minion.pauseSchedule('stats_test2');
    const scheduleStats = await minion.stats();
    assert.equal(scheduleStats.schedules, 1);
    assert.equal(scheduleStats.inactive_schedules, 1);
    await minion.unschedule('stats_test');
    await minion.unschedule('stats_test2');

    const worker = await minion.worker().register();
    assert.equal((await minion.stats()).workers, 1);
    assert.equal((await minion.stats()).inactive_workers, 1);
    await minion.enqueue('fail');
    assert.equal((await minion.stats()).enqueued_jobs, 1);
    await minion.enqueue('fail');
    assert.equal((await minion.stats()).enqueued_jobs, 2);
    assert.equal((await minion.stats()).inactive_jobs, 2);

    const job = await worker.dequeue(0);
    const stats2 = await minion.stats();
    assert.equal(stats2.workers, 1);
    assert.equal(stats2.active_workers, 1);
    assert.equal(stats2.active_jobs, 1);
    assert.equal(stats2.inactive_jobs, 1);

    await minion.enqueue('fail');
    const job2 = await worker.dequeue();
    const stats3 = await minion.stats();
    assert.equal(stats3.active_workers, 1);
    assert.equal(stats3.active_jobs, 2);
    assert.equal(stats3.inactive_jobs, 1);

    assert.deepEqual(await job2.finish(), true);
    assert.deepEqual(await job.finish(), true);
    assert.equal((await minion.stats()).finished_jobs, 2);
    const job3 = await worker.dequeue();
    assert.deepEqual(await job3.fail(), true);
    assert.equal((await minion.stats()).failed_jobs, 1);
    assert.deepEqual(await job3.retry(), true);
    assert.equal((await minion.stats()).failed_jobs, 0);

    const job4 = await worker.dequeue();
    await job4.finish(['works']);
    await worker.unregister();
    const stats4 = await minion.stats();
    assert.equal(stats4.workers, 0);
    assert.equal(stats4.active_workers, 0);
    assert.equal(stats4.inactive_workers, 0);
    assert.equal(stats4.active_jobs, 0);
    assert.equal(stats4.failed_jobs, 0);
    assert.equal(stats4.finished_jobs, 3);
    assert.equal(stats4.inactive_jobs, 0);

    await worker.unregister();
  });

  await t.test('History', async () => {
    await minion.enqueue('fail');
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.ok(await job.fail());
    await worker.unregister();
    const history = await minion.history();
    assert.equal(history.daily.length, 24);
    assert.equal(history.daily[23].finished_jobs + history.daily[22].finished_jobs, 3);
    assert.equal(history.daily[23].failed_jobs + history.daily[22].failed_jobs, 1);
    assert.equal(history.daily[0].finished_jobs, 0);
    assert.equal(history.daily[0].failed_jobs, 0);
    assert.equal(typeof history.daily[0].epoch, 'number');
    assert.equal(typeof history.daily[1].epoch, 'number');
    assert.equal(typeof history.daily[12].epoch, 'number');
    assert.equal(typeof history.daily[23].epoch, 'number');
  });

  await t.test('List jobs', async () => {
    const id2 = await minion.enqueue('add');
    assert.equal((await minion.backend.listJobs(1, 1)).total, 5);
    const results = await minion.backend.listJobs(0, 10);
    const batch = results.jobs;
    assert.equal(results.total, 5);
    assert.ok(batch[0].id);
    assert.equal(batch[0].task, 'add');
    assert.equal(batch[0].state, 'inactive');
    assert.equal(batch[0].retries, 0);
    assert.deepEqual(batch[0].created instanceof Date, true);
    assert.equal(batch[2].task, 'fail');
    assert.deepEqual(batch[2].args, []);
    assert.deepEqual(batch[2].notes, {});
    assert.deepEqual(batch[2].result, ['works']);
    assert.equal(batch[2].state, 'finished');
    assert.equal(batch[2].priority, 0);
    assert.deepEqual(batch[2].parents, []);
    assert.deepEqual(batch[2].children, []);
    assert.equal(batch[2].retries, 1);
    assert.deepEqual(batch[2].created instanceof Date, true);
    assert.deepEqual(batch[2].delayed instanceof Date, true);
    assert.deepEqual(batch[2].finished instanceof Date, true);
    assert.deepEqual(batch[2].retried instanceof Date, true);
    assert.deepEqual(batch[2].started instanceof Date, true);
    assert.equal(batch[3].task, 'fail');
    assert.equal(batch[3].state, 'finished');
    assert.equal(batch[3].retries, 0);
    assert.equal(batch[4].task, 'fail');
    assert.equal(batch[4].state, 'finished');
    assert.equal(batch[4].retries, 0);
    assert.ok(!batch[5]);

    const batch2 = (await minion.backend.listJobs(0, 10, {states: ['inactive']})).jobs;
    assert.equal(batch2[0].state, 'inactive');
    assert.equal(batch2[0].retries, 0);
    assert.ok(!batch2[1]);

    const batch3 = (await minion.backend.listJobs(0, 10, {tasks: ['add']})).jobs;
    assert.equal(batch3[0].task, 'add');
    assert.equal(batch3[0].retries, 0);
    assert.ok(!batch3[1]);

    const batch4 = (await minion.backend.listJobs(0, 10, {tasks: ['add', 'fail']})).jobs;
    assert.equal(batch4[0].task, 'add');
    assert.equal(batch4[1].task, 'fail');
    assert.equal(batch4[2].task, 'fail');
    assert.equal(batch4[3].task, 'fail');
    assert.equal(batch4[4].task, 'fail');
    assert.ok(!batch4[5]);

    const batch5 = (await minion.backend.listJobs(0, 10, {queues: ['default']})).jobs;
    assert.equal(batch5[0].queue, 'default');
    assert.equal(batch5[1].queue, 'default');
    assert.equal(batch5[2].queue, 'default');
    assert.equal(batch5[3].queue, 'default');
    assert.equal(batch5[4].queue, 'default');
    assert.ok(!batch5[5]);

    const id = await minion.enqueue('test', [], {notes: {isTest: true}});
    const batch6 = (await minion.backend.listJobs(0, 10, {notes: ['isTest']})).jobs;
    assert.equal(batch6[0].id, id);
    assert.equal(batch6[0].task, 'test');
    assert.deepEqual(batch6[0].notes, {isTest: true});
    assert.ok(!batch6[1]);
    await (await minion.job(id)).remove();

    const batch7 = (await minion.backend.listJobs(0, 10, {queues: ['does_not_exist']})).jobs;
    assert.ok(!batch7[0]);

    const results4 = await minion.backend.listJobs(0, 1);
    const batch8 = results4.jobs;
    assert.equal(results4.total, 5);
    assert.equal(batch8[0].state, 'inactive');
    assert.equal(batch8[0].retries, 0);
    assert.ok(!batch8[1]);

    const batch9 = (await minion.backend.listJobs(2, 1)).jobs;
    assert.equal(batch9[0].state, 'finished');
    assert.equal(batch9[0].retries, 1);
    assert.ok(!batch9[1]);

    const jobs = minion.jobs();
    assert.equal((await jobs.next()).task, 'add');
    assert.equal(jobs.options.before, 1);
    assert.equal((await jobs.next()).task, 'fail');
    assert.equal((await jobs.next()).task, 'fail');
    assert.equal((await jobs.next()).task, 'fail');
    assert.equal((await jobs.next()).task, 'fail');
    assert.ok(!(await jobs.next()));
    assert.equal(await jobs.total(), 5);

    const jobs2 = minion.jobs({states: ['inactive']});
    assert.equal(await jobs2.total(), 1);
    assert.equal((await jobs2.next()).task, 'add');
    assert.ok(!(await jobs2.next()));

    const jobs3 = minion.jobs({states: ['active']});
    assert.ok(!(await jobs3.next()));

    const jobs4 = minion.jobs();
    assert.ok(!jobs4.options.before);
    jobs4.fetch = 2;
    assert.equal((await jobs4.next()).task, 'add');
    assert.equal(jobs4.options.before, 4);
    assert.equal((await jobs4.next()).task, 'fail');
    assert.equal(jobs4.options.before, 4);
    assert.equal((await jobs4.next()).task, 'fail');
    assert.equal(jobs4.options.before, 2);
    assert.equal((await jobs4.next()).task, 'fail');
    assert.equal(jobs4.options.before, 2);
    assert.equal((await jobs4.next()).task, 'fail');
    assert.equal(jobs4.options.before, 1);
    assert.ok(!(await jobs4.next()));
    assert.equal(await jobs4.total(), 5);

    await minion.job(id2).then(job => job.remove());
  });

  await t.test('Enqueue, dequeue and perform', async () => {
    assert.ok(!(await minion.job(12345)));
    const id = await minion.enqueue('add', [2, 2]);
    const info = await minion.job(id).then(job => job.info());
    assert.deepEqual(info.args, [2, 2]);
    assert.equal(info.priority, 0);
    assert.equal(info.state, 'inactive');

    const worker = minion.worker();
    assert.deepEqual(await worker.dequeue(), null);
    await worker.register();
    const job = await worker.dequeue();
    assert.deepEqual((await worker.info()).jobs, [id]);
    assert.deepEqual((await job.info()).created instanceof Date, true);
    assert.deepEqual((await job.info()).started instanceof Date, true);
    assert.deepEqual((await job.info()).time instanceof Date, true);
    assert.equal((await job.info()).state, 'active');
    assert.deepEqual(job.args, [2, 2]);
    assert.equal(job.task, 'add');
    assert.equal(job.retries, 0);
    assert.equal((await job.info()).worker, worker.id);
    assert.ok(!(await job.info()).finished);

    await job.perform();
    assert.deepEqual((await worker.info()).jobs, []);
    assert.deepEqual((await job.info()).finished instanceof Date, true);
    assert.deepEqual((await job.info()).result, {added: 4});
    assert.equal((await job.info()).state, 'finished');
    await worker.unregister();

    const job2 = await minion.job(job.id);
    assert.deepEqual(job2.task, 'add');
    assert.deepEqual(job2.args, [2, 2]);
    assert.equal((await job2.info()).state, 'finished');
  });

  await t.test('Retry and remove', async () => {
    const id = await minion.enqueue('add', [5, 6]);
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.equal((await job.info()).attempts, 1);
    assert.equal((await job.info()).retries, 0);
    assert.ok(await job.finish());

    const job2 = await minion.job(id);
    assert.ok(!(await job2.info()).retried);
    assert.ok(await job.retry());
    assert.deepEqual((await job2.info()).retried instanceof Date, true);
    assert.equal((await job2.info()).state, 'inactive');
    assert.equal((await job2.info()).retries, 1);

    const job3 = await worker.dequeue();
    assert.equal((await job3.info()).retries, 1);
    assert.ok(await job3.retry());
    assert.equal(job3.id, id);
    assert.equal((await job3.info()).retries, 2);

    const job4 = await worker.dequeue();
    assert.equal((await job4.info()).state, 'active');
    assert.ok(await job4.finish());
    assert.ok(await job4.remove());
    assert.equal(await job4.retry(), false);
    assert.equal(await job4.info(), null);

    const id2 = await minion.enqueue('add', [6, 5]);
    const job5 = await minion.job(id2);
    assert.equal((await job5.info()).state, 'inactive');
    assert.equal((await job5.info()).retries, 0);
    assert.ok(await job5.retry());
    assert.equal((await job5.info()).state, 'inactive');
    assert.equal((await job5.info()).retries, 1);

    const job6 = await worker.dequeue();
    assert.equal(job6.id, id2);
    assert.ok(await job6.fail());
    assert.ok(await job6.remove());
    assert.equal(await job6.info(), null);

    const id3 = await minion.enqueue('add', [5, 5]);
    const job7 = await minion.job(id3);
    assert.ok(await job7.remove());

    await worker.unregister();
  });

  await t.test('Jobs with priority', async () => {
    await minion.enqueue('add', [1, 2]);
    const id = await minion.enqueue('add', [2, 4], {priority: 1});
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.equal((await job.info()).priority, 1);
    assert.ok(await job.finish());
    assert.notEqual((await worker.dequeue()).id, id);
    const id2 = await minion.enqueue('add', [2, 5]);
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.equal((await job2.info()).priority, 0);
    assert.ok(await job2.finish());
    assert.ok(await job2.retry({priority: 100}));
    const job3 = await worker.dequeue();
    assert.equal(job3.id, id2);
    assert.equal((await job3.info()).retries, 1);
    assert.equal((await job3.info()).priority, 100);
    assert.ok(await job3.finish());
    assert.ok(await job3.retry({priority: 0}));
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id2);
    assert.equal((await job4.info()).retries, 2);
    assert.equal((await job4.info()).priority, 0);
    assert.ok(await job4.finish());

    const id3 = await minion.enqueue('add', [2, 6], {priority: 2});
    assert.ok(!(await worker.dequeue(0, {minPriority: 5})));
    assert.ok(!(await worker.dequeue(0, {minPriority: 3})));
    const job5 = await worker.dequeue(0, {minPriority: 2});
    assert.equal(job5.id, id3);
    assert.equal((await job5.info()).priority, 2);
    assert.ok(await job5.finish());
    await minion.enqueue('add', [2, 8], {priority: 0});
    await minion.enqueue('add', [2, 7], {priority: 5});
    await minion.enqueue('add', [2, 8], {priority: -2});
    assert.ok(!(await worker.dequeue(0, {minPriority: 6})));
    const job6 = await worker.dequeue(0, {minPriority: 0});
    assert.equal((await job6.info()).priority, 5);
    assert.ok(await job6.finish());
    const job7 = await worker.dequeue(0, {minPriority: 0});
    assert.equal((await job7.info()).priority, 0);
    assert.ok(await job7.finish());
    assert.ok(!(await worker.dequeue(0, {minPriority: 0})));
    const job8 = await worker.dequeue(0, {minPriority: -10});
    assert.equal((await job8.info()).priority, -2);
    assert.ok(await job8.finish());
    await worker.unregister();
  });

  await t.test('Delayed jobs', async () => {
    const id = await minion.enqueue('add', [2, 1], {delay: 100000});
    assert.equal((await minion.stats()).delayed_jobs, 1);
    const worker = await minion.worker().register();
    assert.ok(!(await worker.dequeue()));
    const job = await minion.job(id);
    const info = await job.info();
    assert.ok(info.delayed > info.created);
    await minion.backend.pg.query`UPDATE minion_jobs SET delayed = NOW() - INTERVAL '1 day' WHERE id = ${id}`;
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id);
    assert.deepEqual((await job2.info()).delayed instanceof Date, true);
    assert.ok(await job2.finish());
    assert.ok(await job2.retry());
    const job3 = await minion.job(id);
    const info2 = await job3.info();
    assert.ok(info2.delayed <= info2.retried);
    assert.ok(await job3.remove());
    assert.equal(await job3.retry(), false);

    const id2 = await minion.enqueue('add', [6, 9]);
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id2);
    const info3 = await job4.info();
    assert.ok(info3.delayed <= info3.created);
    assert.ok(await job4.fail());
    assert.ok(await job4.retry({delay: 100000}));
    const info4 = await job4.info();
    assert.equal(info4.retries, 1);
    assert.ok(info4.delayed > info4.retried);
    assert.ok(await minion.job(id2).then(job => job.remove()));
    await worker.unregister();
  });

  await t.test('Queues', async () => {
    const id = await minion.enqueue('add', [100, 1]);
    const worker = await minion.worker().register();
    assert.ok(!(await worker.dequeue(0, {queues: ['test1']})));
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.equal((await job.info()).queue, 'default');
    assert.ok(await job.finish());

    const id2 = await minion.enqueue('add', [100, 3], {queue: 'test1'});
    assert.ok(!(await worker.dequeue()));
    const job2 = await worker.dequeue(0, {queues: ['test1']});
    assert.equal(job2.id, id2);
    assert.equal((await job2.info()).queue, 'test1');
    assert.ok(await job2.finish());
    assert.ok(await job2.retry({queue: 'test2'}));
    const job3 = await worker.dequeue(0, {queues: ['default', 'test2']});
    assert.equal(job3.id, id2);
    assert.equal((await job3.info()).queue, 'test2');
    assert.ok(await job3.finish());
    await worker.unregister();
  });

  await t.test('Task limits', async () => {
    const id = await minion.enqueue('foo');
    const id2 = await minion.enqueue('foo');
    const id3 = await minion.enqueue('bar');
    const id4 = await minion.enqueue('baz');
    const id5 = await minion.enqueue('bar');
    const worker = await minion.worker().register();
    const job = await worker.dequeue(0, {tasks: ['foo', 'bar', 'baz']});
    assert.equal(job.id, id);
    assert.ok(await job.finish());
    const job2 = await worker.dequeue(0, {tasks: ['bar']});
    assert.equal(job2.id, id3);
    assert.ok(await job2.finish());
    const job3 = await worker.dequeue(0, {tasks: ['bar', 'baz']});
    assert.equal(job3.id, id4);
    assert.ok(await job3.finish());
    const job4 = await worker.dequeue(0, {tasks: ['bar', 'baz']});
    assert.equal(job4.id, id5);
    assert.ok(await job4.finish());
    assert.ok(!(await worker.dequeue(0, {tasks: []})));
    const job5 = await worker.dequeue(0, {tasks: ['foo', 'bar', 'baz']});
    assert.equal(job5.id, id2);
    assert.ok(await job5.finish());
    await worker.unregister();
  });

  await t.test('Failed jobs', async () => {
    const id = await minion.enqueue('add', [5, 6]);
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.ok(!(await job.info()).result);
    assert.ok(await job.fail());
    assert.equal(await job.finish(), false);
    assert.equal((await job.info()).state, 'failed');
    assert.equal((await job.info()).result, 'Unknown error');

    const id2 = await minion.enqueue('add', [6, 7]);
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.ok(await job2.fail('Something bad happened'));
    assert.equal((await job2.info()).state, 'failed');
    assert.equal((await job2.info()).result, 'Something bad happened');

    const id3 = await minion.enqueue('fail');
    const job3 = await worker.dequeue();
    assert.equal(job3.id, id3);
    await job3.perform();
    assert.equal((await job3.info()).state, 'failed');
    const {result} = await job3.info();
    assert.equal(result.name, 'Error');
    assert.match(result.message, /Intentional failure/);
    assert.match(result.stack, /Intentional failure/);
    await worker.unregister();
  });

  await t.test('Nested data structures', async () => {
    minion.addTask('nested', async (job, object, array) => {
      await job.note({bar: {baz: [1, 2, 3]}});
      await job.note({baz: 'yada'});
      await job.finish([{23: object.first[0].second + array[0][0]}]);
    });
    await minion.enqueue('nested', [{first: [{second: 'test'}]}, [[3]]], {notes: {foo: [4, 5, 6]}});
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    await job.perform();
    assert.equal((await job.info()).state, 'finished');
    assert.ok(await job.note({yada: ['works']}));
    assert.equal(await minion.backend.note(-1, {yada: ['failed']}), false);
    assert.deepEqual((await job.info()).notes, {foo: [4, 5, 6], bar: {baz: [1, 2, 3]}, baz: 'yada', yada: ['works']});
    assert.deepEqual((await job.info()).result, [{23: 'test3'}]);
    assert.ok(await job.note({yada: null, bar: null}));
    assert.deepEqual((await job.info()).notes, {foo: [4, 5, 6], baz: 'yada'});
    await worker.unregister();
  });

  await t.test('Multiple attempts while processing', async () => {
    assert.equal(minion.backoff(0), 15000);
    assert.equal(minion.backoff(1), 16000);
    assert.equal(minion.backoff(2), 31000);
    assert.equal(minion.backoff(3), 96000);
    assert.equal(minion.backoff(4), 271000);
    assert.equal(minion.backoff(5), 640000);
    assert.equal(minion.backoff(25), 390640000);

    const id = await minion.enqueue('fail', [], {attempts: 3});
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.equal(job.retries, 0);
    const info = await job.info();
    assert.equal(info.attempts, 3);
    assert.equal(info.state, 'active');
    await job.perform();
    const info2 = await job.info();
    assert.equal(info2.attempts, 2);
    assert.equal(info2.state, 'inactive');
    assert.match(info2.result.message, /Intentional failure/);
    assert.ok(info.retried < info.delayed);
    assert.ok(info2.delayed - info2.retried >= minion.backoff(0) - 1000);

    await minion.backend.pg.query`UPDATE minion_jobs SET delayed = NOW() WHERE id = ${id}`;
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id);
    assert.equal(job2.retries, 1);
    const info3 = await job2.info();
    assert.equal(info3.attempts, 2);
    assert.equal(info3.state, 'active');
    await job2.perform();
    const info4 = await job2.info();
    assert.equal(info4.attempts, 1);
    assert.equal(info4.state, 'inactive');

    await minion.backend.pg.query`UPDATE minion_jobs SET delayed = NOW() WHERE id = ${id}`;
    const job3 = await worker.dequeue();
    assert.equal(job3.id, id);
    assert.equal(job3.retries, 2);
    const info5 = await job3.info();
    assert.equal(info5.attempts, 1);
    assert.equal(info5.state, 'active');
    await job3.perform();
    const info6 = await job3.info();
    assert.equal(info6.attempts, 1);
    assert.equal(info6.state, 'failed');
    assert.match(info6.result.message, /Intentional failure/);

    assert.ok(await job3.retry({attempts: 2}));
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id);
    await job4.perform();
    assert.equal((await job4.info()).state, 'inactive');
    await minion.backend.pg.query`UPDATE minion_jobs SET delayed = NOW() WHERE id = ${id}`;
    const job5 = await worker.dequeue();
    assert.equal(job5.id, id);
    await job5.perform();
    assert.equal((await job5.info()).state, 'failed');
    await worker.unregister();
  });

  await t.test('Backoff receives the task name', async () => {
    const seen = [];
    minion.backoff = (retries, task) => {
      seen.push([retries, task]);
      return task === 'slow' ? 100000 : 0;
    };
    minion.addTask('slow', async () => {
      throw new Error('Intentional failure!');
    });
    minion.addTask('fast', async () => {
      throw new Error('Intentional failure!');
    });
    const slow = await minion.enqueue('slow', [], {attempts: 2});
    const fast = await minion.enqueue('fast', [], {attempts: 2});
    await minion.performJobs();
    assert.deepEqual(seen.map(s => s[1]).sort(), ['fast', 'slow']);
    assert.deepEqual(
      seen.map(s => s[0]),
      [0, 0]
    );
    const slowInfo = await (await minion.job(slow)).info();
    assert.equal(slowInfo.state, 'inactive');
    assert.ok(slowInfo.delayed - slowInfo.retried >= 99000);
    assert.equal((await (await minion.job(fast)).info()).state, 'failed');
    assert.ok(await (await minion.job(slow)).remove());
    assert.ok(await (await minion.job(fast)).remove());
    delete minion.backoff;
  });

  await t.test('Multiple attempts during maintenance', async () => {
    const id = await minion.enqueue('fail', [], {attempts: 2});
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.equal(job.retries, 0);
    assert.equal((await job.info()).attempts, 2);
    assert.equal((await job.info()).state, 'active');
    await worker.unregister();
    await minion.repair();
    assert.equal((await job.info()).state, 'inactive');
    assert.equal((await job.info()).result, 'Worker went away');
    assert.ok((await job.info()).retried < (await job.info()).delayed);
    await minion.backend.pg.query`UPDATE minion_jobs SET delayed = NOW() WHERE id = ${id}`;
    const worker2 = await minion.worker().register();
    const job2 = await worker2.dequeue();
    assert.equal(job2.id, id);
    assert.equal(job2.retries, 1);
    await worker2.unregister();
    await minion.repair();
    assert.equal((await job2.info()).state, 'failed');
    assert.equal((await job2.info()).result, 'Worker went away');
  });

  await t.test('A job needs to be dequeued again after a retry', async () => {
    minion.addTask('restart', async () => {
      return;
    });
    const id = await minion.enqueue('restart');
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.ok(await job.finish());
    assert.equal((await job.info()).state, 'finished');
    assert.ok(await job.retry());
    assert.equal((await job.info()).state, 'inactive');
    const job2 = await worker.dequeue();
    assert.equal((await job2.info()).state, 'active');
    assert.equal(await job.finish(), false);
    assert.equal((await job2.info()).state, 'active');
    assert.equal(job2.id, id);
    assert.ok(await job2.finish());
    assert.equal(await job.retry(), false);
    assert.equal((await job2.info()).state, 'finished');
    await worker.unregister();
  });

  await t.test('Perform jobs concurrently', async () => {
    const id = await minion.enqueue('add', [10, 11]);
    const id2 = await minion.enqueue('add', [12, 13]);
    const id3 = await minion.enqueue('test');
    const id4 = await minion.enqueue('fail');
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    const job2 = await worker.dequeue();
    const job3 = await worker.dequeue();
    const job4 = await worker.dequeue();
    await Promise.all([job.perform(), job2.perform(), job3.perform(), job4.perform()]);
    assert.equal((await minion.job(id).then(job => job.info())).state, 'finished');
    assert.equal((await minion.job(id2).then(job => job.info())).state, 'finished');
    assert.equal((await minion.job(id3).then(job => job.info())).state, 'finished');
    assert.equal((await minion.job(id4).then(job => job.info())).state, 'failed');
    await worker.unregister();
  });

  await t.test('Job dependencies', async () => {
    minion.removeAfter = 0;
    await minion.repair();
    assert.equal((await minion.stats()).finished_jobs, 0);
    const worker = await minion.worker().register();
    const id = await minion.enqueue('test');
    const id2 = await minion.enqueue('test');
    const id3 = await minion.enqueue('test', [], {parents: [id, id2]});
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.deepEqual((await job.info()).children, [id3]);
    assert.deepEqual((await job.info()).parents, []);
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.deepEqual((await job2.info()).children, [id3]);
    assert.deepEqual((await job2.info()).parents, []);
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job.finish());
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job2.fail());
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job2.retry());
    const job3 = await worker.dequeue();
    assert.equal(job3.id, id2);
    assert.ok(await job3.finish());
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id3);
    assert.deepEqual((await job4.info()).children, []);
    assert.deepEqual((await job4.info()).parents, [id, id2]);
    assert.equal((await minion.stats()).finished_jobs, 2);
    await minion.repair();
    assert.equal((await minion.stats()).finished_jobs, 2);
    assert.ok(await job4.finish());
    assert.equal((await minion.stats()).finished_jobs, 3);
    await minion.repair();
    assert.equal((await minion.stats()).finished_jobs, 0);

    minion.removeAfter = 172800000;
    const id4 = await minion.enqueue('test', [], {parents: [-1]});
    const job5 = await worker.dequeue();
    assert.equal(job5.id, id4);
    assert.ok(await job5.finish());
    const id5 = await minion.enqueue('test', [], {parents: [-1]});
    const job6 = await worker.dequeue();
    assert.equal(job6.id, id5);
    assert.deepEqual((await job6.info()).parents, [-1]);
    assert.ok(await job6.retry({parents: [-1, -2]}));
    const job7 = await worker.dequeue();
    assert.deepEqual((await job7.info()).parents, [-1, -2]);
    assert.ok(await job7.finish());

    const id6 = await minion.enqueue('test');
    const id7 = await minion.enqueue('test');
    const id8 = await minion.enqueue('test', [], {parents: [id6, id7]});
    const child = await minion.job(id8);
    const parents = await child.parents();
    assert.equal(parents.length, 2);
    assert.equal(parents[0].id, id6);
    assert.equal(parents[1].id, id7);
    await parents[0].remove();
    await parents[1].remove();
    assert.equal((await child.parents()).length, 0);
    assert.ok(await child.remove());
    await worker.unregister();
  });

  await t.test('Job dependencies (lax)', async () => {
    const worker = await minion.worker().register();
    const id = await minion.enqueue('test');
    const id2 = await minion.enqueue('test');
    const id3 = await minion.enqueue('test', [], {lax: true, parents: [id, id2]});
    const job = await worker.dequeue();
    assert.equal(job.id, id);
    assert.deepEqual((await job.info()).children, [id3]);
    assert.deepEqual((await job.info()).parents, []);
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.deepEqual((await job2.info()).children, [id3]);
    assert.deepEqual((await job2.info()).parents, []);
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job.finish());
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job2.fail());
    const job3 = await worker.dequeue();
    assert.equal(job3.id, id3);
    assert.deepEqual((await job3.info()).children, []);
    assert.deepEqual((await job3.info()).parents, [id, id2]);
    assert.ok(await job3.finish());

    const id4 = await minion.enqueue('test');
    const id5 = await minion.enqueue('test', [], {parents: [id4]});
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id4);
    assert.ok(!(await worker.dequeue()));
    assert.ok(await job4.fail());
    assert.ok(!(await worker.dequeue()));
    assert.ok(await minion.job(id5).then(job => job.retry({lax: true})));
    const job5 = await worker.dequeue();
    assert.equal(job5.id, id5);
    assert.deepEqual((await job5.info()).children, []);
    assert.deepEqual((await job5.info()).parents, [id4]);
    assert.ok(await job5.finish());
    assert.ok(await job4.remove());

    assert.deepEqual((await minion.jobs({ids: [id5]}).next()).lax, true);
    assert.ok(await minion.job(id5).then(job => job.retry()));
    assert.deepEqual((await minion.jobs({ids: [id5]}).next()).lax, true);
    assert.ok(await minion.job(id5).then(job => job.retry({lax: false})));
    assert.deepEqual((await minion.jobs({ids: [id5]}).next()).lax, false);
    assert.ok(await minion.job(id5).then(job => job.retry()));
    assert.deepEqual((await minion.jobs({ids: [id5]}).next()).lax, false);
    assert.ok(await minion.job(id5).then(job => job.remove()));
    await worker.unregister();
  });

  await t.test('Expiring jobs', async () => {
    const id = await minion.enqueue('test');
    assert.ok(!(await minion.job(id).then(job => job.info())).expires);
    assert.ok(await minion.job(id).then(job => job.remove()));

    const id2 = await minion.enqueue('test', [], {expire: 300000});
    assert.deepEqual((await minion.job(id2).then(job => job.info())).expires instanceof Date, true);
    const worker = await minion.worker().register();
    const job = await worker.dequeue();
    assert.equal(job.id, id2);
    const expires = (await job.info()).expires;
    assert.deepEqual(expires instanceof Date, true);
    assert.ok(await job.finish());
    assert.ok(await job.retry({expire: 600000}));
    const info = await minion.job(id2).then(job => job.info());
    assert.equal(info.state, 'inactive');
    assert.deepEqual(info.expires instanceof Date, true);
    assert.notEqual(info.expires.getTime(), expires.getTime());
    await minion.repair();
    assert.equal(await minion.jobs({states: ['inactive']}).total(), 1);
    const job2 = await worker.dequeue();
    assert.equal(job2.id, id2);
    assert.ok(await job2.finish());

    const id3 = await minion.enqueue('test', [], {expire: 300000});
    assert.equal(await minion.jobs({states: ['inactive']}).total(), 1);
    await minion.backend.pg.query`UPDATE minion_jobs SET expires = NOW() - INTERVAL '1 day' WHERE id = ${id3}`;
    await minion.repair();
    assert.ok(!(await worker.dequeue()));
    assert.equal(await minion.jobs({states: ['inactive']}).total(), 0);

    const id4 = await minion.enqueue('test', [], {expire: 300000});
    const job4 = await worker.dequeue();
    assert.equal(job4.id, id4);
    assert.ok(await job4.finish());
    await minion.backend.pg.query`UPDATE minion_jobs SET expires = NOW() - INTERVAL '1 day' WHERE id = ${id4}`;
    await minion.repair();
    assert.equal((await job4.info()).state, 'finished');

    const id5 = await minion.enqueue('test', [], {expire: 300000});
    const job5 = await worker.dequeue();
    assert.equal(job5.id, id5);
    assert.ok(await job5.fail());
    await minion.backend.pg.query`UPDATE minion_jobs SET expires = NOW() - INTERVAL '1 day' WHERE id = ${id5}`;
    await minion.repair();
    assert.equal((await job5.info()).state, 'failed');

    const id6 = await minion.enqueue('test', [], {expire: 300000});
    const job6 = await worker.dequeue();
    assert.equal(job6.id, id6);
    await minion.backend.pg.query`UPDATE minion_jobs SET expires = NOW() - INTERVAL '1 day' WHERE id = ${id6}`;
    await minion.repair();
    assert.equal((await job6.info()).state, 'active');
    assert.ok(await job6.finish());

    const id7 = await minion.enqueue('test', [], {expire: 300000});
    const id8 = await minion.enqueue('test', [], {expire: 300000, parents: [id7]});
    assert.ok(!(await worker.dequeue(0, {id: id8})));
    await minion.backend.pg.query`UPDATE minion_jobs SET expires = NOW() - INTERVAL '1 day' WHERE id = ${id7}`;
    await minion.repair();
    const job8 = await worker.dequeue(0, {id: id8});
    assert.ok(await job8.finish());
    await worker.unregister();
  });

  await t.test('performJobs', async () => {
    minion.addTask('record_pid', async job => {
      await job.finish({pid: process.pid});
    });
    minion.addTask('perform_fails', async () => {
      throw new Error('Just a test');
    });

    const id = await minion.enqueue('record_pid');
    const id2 = await minion.enqueue('perform_fails');
    const id3 = await minion.enqueue('record_pid');
    await minion.performJobs();
    const job = await minion.job(id);
    assert.equal(job.task, 'record_pid');
    assert.equal((await job.info()).state, 'finished');
    assert.deepEqual((await job.info()).result, {pid: process.pid});
    const job2 = await minion.job(id2);
    assert.equal(job2.task, 'perform_fails');
    assert.equal((await job2.info()).state, 'failed');
    assert.match((await job2.info()).result.message, /Just a test/);
    const job3 = await minion.job(id3);
    assert.equal(job3.task, 'record_pid');
    assert.equal((await job3.info()).state, 'finished');
    assert.deepEqual((await job3.info()).result, {pid: process.pid});

    const id4 = await minion.enqueue('record_pid');
    await minion.performJobs();
    const job4 = await minion.job(id4);
    assert.equal(job4.task, 'record_pid');
    assert.equal((await job4.info()).state, 'finished');
    assert.deepEqual((await job4.info()).result, {pid: process.pid});
  });

  await t.test('Foreground', async () => {
    const id = await minion.enqueue('test', [], {attempts: 2});
    const id2 = await minion.enqueue('test');
    const id3 = await minion.enqueue('test', [], {parents: [id, id2]});
    assert.equal(await minion.foreground(id3 + 1), false);
    assert.equal(await minion.foreground(id3), false);
    const info = await minion.job(id).then(job => job.info());
    assert.equal(info.attempts, 2);
    assert.equal(info.state, 'inactive');
    assert.equal(info.queue, 'default');
    assert.ok(await minion.foreground(id));
    const info2 = await minion.job(id).then(job => job.info());
    assert.equal(info2.attempts, 1);
    assert.equal(info2.retries, 1);
    assert.equal(info2.state, 'finished');
    assert.equal(info2.queue, 'minion_foreground');
    assert.ok(await minion.foreground(id2));
    const info3 = await minion.job(id2).then(job => job.info());
    assert.equal(info3.retries, 1);
    assert.equal(info3.state, 'finished');
    assert.equal(info3.queue, 'minion_foreground');

    assert.ok(await minion.foreground(id3));
    const info4 = await minion.job(id3).then(job => job.info());
    assert.equal(info4.retries, 2);
    assert.equal(info4.state, 'finished');
    assert.equal(info4.queue, 'minion_foreground');

    const id4 = await minion.enqueue('fail');
    let result;
    try {
      await minion.foreground(id4);
    } catch (error) {
      result = error;
    }
    assert.match(result.message, /Intentional failure/);
    const info5 = await minion.job(id4).then(job => job.info());
    assert.ok(info5.worker);
    assert.equal((await minion.stats()).workers, 0);
    assert.equal(info5.retries, 1);
    assert.equal(info5.state, 'failed');
    assert.equal(info5.queue, 'minion_foreground');
    assert.match(info5.result.message, /Intentional failure/);
  });

  await t.test('Worker remote control commands', async () => {
    const worker = await minion.worker().register();
    await worker.processCommands();
    const worker2 = await minion.worker().register();
    let commands = [];
    for (const current of [worker, worker2]) {
      current.addCommand('test_id', async (w, ...args) => commands.push([w.id, ...args]));
    }
    worker.addCommand('test_args', async (w, ...args) => commands.push([w.id, ...args]));
    assert.ok(await minion.broadcast('test_id', [], [worker.id]));
    assert.ok(await minion.broadcast('test_id', [], [worker.id, worker2.id]));
    await worker.processCommands();
    await worker2.processCommands();
    assert.deepEqual(commands, [[worker.id], [worker.id], [worker2.id]]);

    commands = [];
    assert.ok(await minion.broadcast('test_id'));
    assert.ok(await minion.broadcast('test_whatever'));
    assert.ok(await minion.broadcast('test_args', [23]));
    assert.ok(await minion.broadcast('test_args', [1, [2], {3: 'three'}], [worker.id]));
    await worker.processCommands();
    await worker2.processCommands();
    assert.deepEqual(commands, [[worker.id], [worker.id, 23], [worker.id, 1, [2], {3: 'three'}], [worker2.id]]);

    // Built-in commands (status is updated right away)
    assert.ok(await minion.broadcast('jobs', [10], [worker.id]));
    assert.ok(await minion.broadcast('spare', [0], [worker.id]));
    assert.ok(await minion.broadcast('spare', ['invalid'], [worker.id]));
    assert.ok(await minion.broadcast('spare', ['3abc'], [worker.id]));
    assert.ok(await minion.broadcast('jobs', [-1], [worker.id]));
    assert.ok(await minion.broadcast('jobs', [], [worker.id]));
    await worker.processCommands();
    assert.equal(worker.status.jobs, 10);
    assert.equal(worker.status.spare, 0);
    const info = await worker.info();
    assert.equal(info.status.jobs, 10);
    assert.equal(info.status.spare, 0);

    await worker.unregister();
    await worker2.unregister();
    assert.equal(await minion.broadcast('test_id', []), false);
  });

  await minion.end();

  await t.test('Worker ids do not start over after a database crash', async () => {
    await minion.update();
    const results = await pg.query`
      SELECT relpersistence FROM pg_class WHERE oid = TO_REGCLASS('minion_workers_id_seq')
    `;
    assert.equal(results.first.relpersistence, 'p');
  });

  await t.test('Worker ids do not start over after a reset', async () => {
    const worker = await minion.worker().register();
    await minion.reset({all: true});
    const worker2 = await minion.worker().register();
    assert.ok(worker2.id > worker.id);
    await worker.register();
    assert.equal(await minion.workers().total(), 2);
    await worker.unregister();
    await worker2.unregister();
  });

  await t.test('Attempts are not lost if a failed job cannot be retried', async () => {
    const queue = 'atomic';
    const id = await minion.enqueue('test', [], {attempts: 2, queue});
    const worker = await minion.worker().register();
    const job = await worker.dequeue(0, {queues: [queue], tasks: ['test']});
    assert.equal(job.id, id);
    const backend = minion.backend;
    const original = backend._retryJob;
    backend._retryJob = async () => {
      throw new Error('Connection lost');
    };
    await assert.rejects(job.fail('First'), /Connection lost/);
    backend._retryJob = original;
    assert.equal((await job.info()).state, 'active');

    assert.equal(await job.fail('Second'), true);
    const info = await job.info();
    assert.equal(info.state, 'inactive');
    assert.equal(info.attempts, 1);
    assert.equal(info.result, 'Second');
    await job.remove();
    await worker.unregister();
  });

  await t.test('Job enqueued right before listening for notifications', async () => {
    const queue = 'gap';
    const worker = await minion.worker().register();
    const backend = minion.backend;
    const original = backend._try;
    let id;
    backend._try = async function (...args) {
      const job = await original.apply(this, args);
      if (id === undefined) id = await minion.enqueue('test', [], {queue});
      return job;
    };
    const before = Date.now();
    const job = await worker.dequeue(30000, {queues: [queue], tasks: ['test']});
    backend._try = original;
    assert.equal(job.id, id);
    assert.ok(Date.now() - before < 10000);
    await job.finish();
    await job.remove();
    await worker.unregister();
  });

  // Clean up once we are done
  await pg.query`DROP SCHEMA minion_backend_test CASCADE`;

  await pg.end();
});
