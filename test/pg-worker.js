import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout} from 'node:timers/promises';
import Minion from '../src/minion.ts';
import Pg from '@mojojs/pg';

const skip = process.env.TEST_ONLINE === undefined ? {skip: 'set TEST_ONLINE to enable this test'} : {};

test('Worker', skip, async t => {
  // Isolate tests
  const pg = new Pg(process.env.TEST_ONLINE, {searchPath: ['minion_worker_test']});
  await pg.query`DROP SCHEMA IF EXISTS minion_worker_test CASCADE`;
  await pg.query`CREATE SCHEMA minion_worker_test`;

  const minion = new Minion(pg);
  await minion.update();

  minion.addTask('test', async job => {
    await job.note({test: 'pass'});
  });

  const worker = await minion.worker().start();
  assert.equal(worker.isRunning, true);

  await t.test('Wait for jobs', async () => {
    const id = await minion.enqueue('test');
    const result = await minion.result(id, {interval: 500});
    assert.equal(result.state, 'finished');
    assert.deepEqual(result.notes, {test: 'pass'});
  });

  await t.test('Task limits', async () => {
    let running = 0;
    let maxRunning = 0;
    const releases = [];
    minion.addTask('slow', async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise(resolve => releases.push(resolve));
      running--;
    });
    minion.addTask('fast', async () => {});
    minion.addTask('disabled', async () => {});

    const status = {dequeueTimeout: 100, limits: {slow: 1, disabled: 0}, queues: ['limits']};
    const limited = await minion.worker({status}).start();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await minion.enqueue('slow', [], {queue: 'limits'}));
    const disabled = await minion.enqueue('disabled', [], {queue: 'limits'});
    const fast = await minion.enqueue('fast', [], {queue: 'limits'});

    // Other tasks are not blocked by the limit
    assert.equal((await minion.result(fast, {interval: 100})).state, 'finished');

    // Only one slow job at a time (and the event loop keeps running while the limit is reached)
    for (let i = 0; i < 3; i++) {
      while (releases.length === 0) await setTimeout(50);
      await setTimeout(300);
      assert.equal(running, 1);
      releases.shift()();
    }
    for (const id of ids) assert.equal((await minion.result(id, {interval: 100})).state, 'finished');
    assert.equal(maxRunning, 1);
    assert.equal((await (await minion.job(disabled)).info()).state, 'inactive');
    await limited.stop();

    // All tasks have reached their limits (worker must wait without blocking the event loop)
    const limits = Object.fromEntries(Object.keys(minion.tasks).map(task => [task, task === 'slow' ? 1 : 0]));
    const allLimited = await minion.worker({status: {dequeueTimeout: 100, limits, queues: ['limits']}}).start();
    const id = await minion.enqueue('slow', [], {queue: 'limits'});
    const id2 = await minion.enqueue('slow', [], {queue: 'limits'});
    while (releases.length === 0) await setTimeout(50);
    await setTimeout(300);
    assert.equal(running, 1);
    releases.shift()();
    while (releases.length === 0) await setTimeout(50);
    releases.shift()();
    assert.equal((await minion.result(id, {interval: 100})).state, 'finished');
    assert.equal((await minion.result(id2, {interval: 100})).state, 'finished');
    await allLimited.stop();
  });

  await t.test('Dispatch schedules', async () => {
    const status = {dequeueTimeout: 100, dispatchInterval: 100, queues: ['scheduled']};
    const dispatcher = await minion.worker({status}).start();
    const id = await minion.schedule('every_minute', '* * * * *', 'test', [], {queue: 'scheduled'});
    await pg.query`UPDATE minion_schedules SET next_run = NOW() - INTERVAL '1 minute' WHERE id = ${id}`;

    let info;
    while ((info = (await minion.listSchedules(0, 1, {ids: [id]})).schedules[0]).last_job === null) {
      await setTimeout(50);
    }
    const result = await minion.result(info.last_job, {interval: 100});
    assert.equal(result.state, 'finished');
    assert.equal(result.queue, 'scheduled');
    assert.deepEqual(result.notes, {test: 'pass'});
    assert.ok(info.next_run > info.last_run);

    await dispatcher.stop();
  });

  await t.test('Heartbeats while all slots are in use', async () => {
    const status = {heartbeatInterval: 100, jobs: 1, queues: ['busy'], spare: 0};
    const busy = await minion.worker({status}).start();
    let release;
    minion.addTask('busy', () => new Promise(resolve => (release = resolve)));
    const id = await minion.enqueue('busy', [], {queue: 'busy'});
    while (release === undefined) await setTimeout(50);

    const before = (await busy.info()).notified;
    await setTimeout(1200);
    assert.ok((await busy.info()).notified > before);

    release();
    await busy.stop();
    assert.equal((await (await minion.job(id)).info()).state, 'finished');
  });

  await t.test('Pause and resume', async () => {
    const paused = await minion
      .worker({status: {commandInterval: 100, dequeueTimeout: 100, queues: ['paused']}})
      .start();
    while (paused.id === null) await setTimeout(50);
    await minion.broadcast('jobs', [0], [paused.id]);
    await minion.broadcast('spare', [0], [paused.id]);
    while (paused.status.jobs !== 0) await setTimeout(50);
    const id = await minion.enqueue('test', [], {queue: 'paused'});
    await setTimeout(500);
    assert.equal((await (await minion.job(id)).info()).state, 'inactive');

    await minion.broadcast('jobs', [1], [paused.id]);
    assert.equal((await minion.result(id, {interval: 100})).state, 'finished');
    await paused.stop();
  });

  await t.test('Stop with active job', async () => {
    let started = false;
    minion.addTask('stopping', async () => {
      started = true;
      await setTimeout(300);
    });
    const stopping = await minion.worker({status: {queues: ['stopping']}}).start();
    const id = await minion.enqueue('stopping', [], {queue: 'stopping'});
    while (started === false) await setTimeout(10);

    const before = Date.now();
    await stopping.stop();
    assert.ok(Date.now() - before < 3000);
    assert.equal((await (await minion.job(id)).info()).state, 'finished');
    assert.equal(stopping.id, null);
  });

  await t.test('Stop while waiting for jobs', async () => {
    const waiting = await minion.worker({status: {dequeueTimeout: 60000, queues: ['waiting']}}).start();
    await setTimeout(500);
    const before = Date.now();
    await waiting.stop();
    assert.ok(Date.now() - before < 3000);
  });

  await t.test('Finished jobs free up slots right away', async () => {
    minion.addTask('short', async () => await setTimeout(100));
    for (const limits of [{}, {short: 1}]) {
      const status = {dequeueTimeout: 60000, jobs: limits.short === 1 ? 4 : 1, limits, queues: ['short']};
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await minion.enqueue('short', [], {queue: 'short'}));
      const before = Date.now();
      const short = await minion.worker({status}).start();
      for (const id of ids) assert.equal((await minion.result(id, {interval: 50})).state, 'finished');
      assert.ok(Date.now() - before < 5000);
      await short.stop();
    }
  });

  await t.test('Database errors', async () => {
    const unstable = new Minion(pg);
    unstable.app.log.level = 'fatal';
    let performed = 0;
    unstable.addTask('unstable', async () => {
      performed++;
    });

    // Fail once for every method
    const backend = unstable.backend;
    const failed = [];
    for (const method of ['dequeue', 'finishJob', 'unregisterWorker']) {
      const original = backend[method];
      backend[method] = async () => {
        failed.push(method);
        backend[method] = original;
        throw new Error('Connection lost');
      };
    }

    const worker = await unstable.worker({status: {dequeueTimeout: 100, queues: ['unstable']}}).start();
    const id = await unstable.enqueue('unstable', [], {queue: 'unstable'});
    assert.equal((await unstable.result(id, {interval: 100})).state, 'finished');
    await worker.stop();
    assert.equal(worker.isRunning, false);
    assert.equal(performed, 1);
    assert.deepEqual(failed, ['dequeue', 'finishJob', 'unregisterWorker']);
    await worker.unregister();
  });

  await t.test('Restart', async () => {
    const restarted = await minion.worker({status: {dequeueTimeout: 100, queues: ['restarted']}}).start();
    while (restarted.id === null) await setTimeout(50);
    const before = restarted.id;
    await restarted.stop();
    assert.equal(restarted.id, null);
    await restarted.start();
    const id = await minion.enqueue('test', [], {queue: 'restarted'});
    assert.equal((await minion.result(id, {interval: 50})).state, 'finished');
    assert.notEqual(restarted.id, before);
    await restarted.stop();
  });

  await t.test('Connection lost after job has been assigned', async () => {
    const unstable = new Minion(pg);
    unstable.app.log.level = 'fatal';
    unstable.addTask('lost', async () => {});
    const backend = unstable.backend;
    const original = backend.dequeue;
    let lost;
    backend.dequeue = async function (...args) {
      const job = await original.apply(this, args);
      if (job === null || lost !== undefined) return job;
      lost = job;
      throw new Error('Connection lost');
    };

    const worker = await unstable.worker({status: {dequeueTimeout: 100, queues: ['lost']}}).start();
    const id = await unstable.enqueue('lost', [], {queue: 'lost'});
    const result = await unstable.result(id, {interval: 50});
    assert.equal(lost.id, id);
    assert.equal(result.state, 'finished');
    assert.equal(result.attempts, 1);
    assert.equal(result.retries, 1);
    await worker.stop();
  });

  await t.test('Failed maintenance does not prevent jobs from being performed', async () => {
    const unstable = new Minion(pg);
    unstable.app.log.level = 'fatal';
    unstable.addTask('maintained', async () => {});
    for (const method of ['dispatchSchedules', 'repair']) {
      unstable.backend[method] = async () => {
        throw new Error('Canceling statement due to statement timeout');
      };
    }
    let called = false;
    const commands = {
      broken: async () => {
        throw new Error('Broken command');
      },
      working: async () => {
        called = true;
      }
    };

    const status = {commandInterval: 100, dequeueTimeout: 100, queues: ['maintained']};
    const worker = await unstable.worker({commands, status}).start();
    const id = await unstable.enqueue('maintained', [], {queue: 'maintained'});
    assert.equal((await unstable.result(id, {interval: 50})).state, 'finished');
    await pg.query`
      UPDATE minion_workers SET inbox = ${JSON.stringify([['broken'], ['working']])}::JSONB WHERE id = ${worker.id}
    `;
    while (called === false) await setTimeout(50);
    await worker.stop();
  });

  await t.test('Result that cannot be stored', async () => {
    const unstable = new Minion(pg);
    unstable.app.log.level = 'fatal';
    unstable.addTask('invalid', async () => {
      throw new Error('Null character: \0');
    });
    const id = await unstable.enqueue('invalid');
    await unstable.performJobs({tasks: ['invalid']});
    assert.equal((await (await unstable.job(id)).info()).result, 'Job result could not be stored');
  });

  await t.test('Queue is no longer in use', async () => {
    const ended = new Minion(process.env.TEST_ONLINE);
    ended.app.log.level = 'fatal';
    ended.backend.pg.searchPath = ['minion_worker_test'];
    const worker = await ended.worker({status: {commandInterval: 100}}).start();
    while (worker.id === null) await setTimeout(50);
    await ended.end();
    while (worker.isRunning === true) await setTimeout(50);
  });

  assert.equal(worker.isRunning, true);
  await worker.stop();
  assert.equal(worker.isRunning, false);

  // Clean up once we are done
  await pg.query`DROP SCHEMA minion_worker_test CASCADE`;

  await pg.end();
});
