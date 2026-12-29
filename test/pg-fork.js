import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import test from 'node:test';
import {setTimeout} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import Minion from '../src/minion.ts';
import Pg from '@mojojs/pg';

const APP = fileURLToPath(new URL('support/worker-app.js', import.meta.url));
const SCHEMA = 'minion_fork_test';

// Windows has no signals
const skip =
  process.env.TEST_ONLINE === undefined
    ? {skip: 'set TEST_ONLINE to enable this test'}
    : process.platform === 'win32'
      ? {skip: 'not supported on Windows'}
      : {};

test('Worker with child processes', skip, async t => {
  // Isolate tests
  const pg = new Pg(process.env.TEST_ONLINE, {searchPath: [SCHEMA]});
  await pg.query`DROP SCHEMA IF EXISTS minion_fork_test CASCADE`;
  await pg.query`CREATE SCHEMA minion_fork_test`;

  const minion = new Minion(pg);
  await minion.update();

  const SCRIPT = fileURLToPath(new URL('support/worker-script.js', import.meta.url));
  const startWorker = (args = [], env = {}) => {
    const worker = spawn(
      process.execPath,
      [APP, 'minion-worker', '--dequeue-timeout', '0.1', '--command-interval', '0', ...args],
      {env: {...process.env, TEST_SCHEMA: SCHEMA, ...env}, stdio: ['ignore', 'pipe', 'ignore']}
    );
    t.after(() => worker.kill('SIGKILL'));
    worker.output = '';
    worker.stdout.on('data', chunk => (worker.output += chunk));
    return worker;
  };
  const info = async id => (await minion.job(id)).info();
  const settled = async id =>
    await minion.result(id, {interval: 50, signal: AbortSignal.timeout(20000)}).catch(error => error);
  const waitFor = async (name, fn) => {
    for (const end = Date.now() + 20000; Date.now() < end; await setTimeout(50)) {
      const value = await fn();
      if (value) return value;
    }
    assert.fail(`Timeout while waiting for ${name}`);
  };
  const startedPid = async id => await waitFor(`job ${id} to start`, async () => (await info(id)).notes.pid);
  const registered = async () => await waitFor('worker', async () => await minion.workers().next());
  const isAlive = pid => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  await t.test('Jobs', async t => {
    const worker = startWorker(['--heartbeat-interval', '0']);

    await t.test('Reuse child processes', async () => {
      const pids = new Set();
      for (let i = 0; i < 6; i++) {
        const {result, state} = await settled(await minion.enqueue('pid'));
        assert.equal(state, 'finished');
        pids.add(result);
      }

      // There can be more than one process, while one is still reporting back another one can start the next job
      assert.ok(pids.size < 6);
      assert.equal(pids.has(worker.pid), false);
    });

    await t.test('Task failed', async () => {
      const result = await settled(await minion.enqueue('fail'));
      assert.equal(result.state, 'failed');
      assert.equal(result.result.message, 'Intentional');
    });

    await t.test('Result that cannot be stored', async () => {
      const result = await settled(await minion.enqueue('invalid'));
      assert.equal(result.state, 'failed');
      assert.equal(result.result, 'Job result could not be stored');
    });

    await t.test('Crashes only affect one job', async () => {
      const survivor = await minion.enqueue('sleep', [1500]);
      await startedPid(survivor);
      const exit = await settled(await minion.enqueue('exit', [3]));
      assert.equal(exit.state, 'failed');
      assert.equal(exit.result, 'Job terminated unexpectedly (exit code: 3)');
      const clean = await settled(await minion.enqueue('exit', [0]));
      assert.equal(clean.state, 'failed');
      assert.equal(clean.result, 'Job terminated unexpectedly (exit code: 0)');
      const stray = await settled(await minion.enqueue('stray'));
      assert.equal(stray.state, 'failed');
      assert.equal(stray.result, 'Job terminated unexpectedly (exit code: 1)');
      assert.equal((await settled(survivor)).state, 'finished');
    });

    await t.test('Process dies between jobs', async () => {
      for (let i = 0; i < 3; i++) await settled(await minion.enqueue('dieLater'));
      await setTimeout(500);
      assert.equal((await settled(await minion.enqueue('pid'))).state, 'finished');
    });

    await t.test('Blocked event loop', async () => {
      const id = await minion.enqueue('block', [1000]);
      await startedPid(id);
      const before = (await minion.workers().next()).notified;
      await setTimeout(500);
      assert.equal((await info(id)).state, 'active');
      assert.ok((await minion.workers().next()).notified > before);
      assert.equal((await settled(id)).state, 'finished');
    });

    await t.test('Remote control commands', async () => {
      const id = await minion.enqueue('block', [60000]);
      const id2 = await minion.enqueue('sleep', [60000]);
      const id3 = await minion.enqueue('sleep', [1000]);
      for (const job of [id, id2, id3]) await startedPid(job);

      // Ignored
      await minion.broadcast('kill', ['TERM']);
      await minion.broadcast('kill', ['STOP', id3]);
      await minion.broadcast('kill', ['USR1', id3]);
      await minion.broadcast('stop', []);

      await minion.broadcast('stop', [id]);
      await minion.broadcast('kill', ['TERM', id2]);
      assert.equal((await settled(id)).result, 'Job terminated unexpectedly (signal: SIGKILL)');
      assert.equal((await settled(id2)).result, 'Job terminated unexpectedly (signal: SIGTERM)');
      assert.equal((await settled(id3)).state, 'finished');
    });

    await t.test('Stop gracefully', async () => {
      const id = await minion.enqueue('sleep', [500]);
      const pid = await startedPid(id);
      worker.kill('SIGTERM');
      const [code] = await once(worker, 'close');
      assert.equal(code, 0);
      assert.equal(worker.output, 'app stopped\n');
      assert.equal((await info(id)).state, 'finished');
      assert.equal(await minion.workers().total(), 0);
      assert.equal(isAlive(pid), false);
    });
  });

  await t.test('Stop immediately', async () => {
    const worker = startWorker();
    const id = await minion.enqueue('block', [60000]);
    const pid = await startedPid(id);
    worker.kill('SIGQUIT');
    const [code] = await once(worker, 'close');
    assert.equal(code, 0);
    assert.equal((await info(id)).result, 'Job terminated unexpectedly (signal: SIGKILL)');
    assert.equal(isAlive(pid), false);
  });

  await t.test('Replace child processes', async () => {
    for (const limit of [1, 2]) {
      const worker = startWorker(['--jobs-per-child', limit, '-j', '1', '-s', '0']);
      const pids = [];
      for (let i = 0; i < 4; i++) {
        const {result, state} = await settled(await minion.enqueue('pid'));
        assert.equal(state, 'finished');
        pids.push(result);
      }
      assert.equal(new Set(pids).size, 4 / limit);
      assert.equal(isAlive(pids[0]), false);

      // Failed jobs count too
      const failed = [];
      for (let i = 0; i < limit; i++) failed.push(await settled(await minion.enqueue('fail')));
      assert.ok(failed.every(({result}) => result.message === 'Intentional'));
      assert.equal(pids.includes((await settled(await minion.enqueue('pid'))).result), false);

      worker.kill('SIGTERM');
      const [code] = await once(worker, 'close');
      assert.equal(code, 0);
    }
  });

  await t.test('Process dies before it can start the job', async () => {
    const worker = startWorker(['-j', '1', '-s', '0', '--heartbeat-interval', '0']);
    const {result: pid} = await settled(await minion.enqueue('pid'));

    // The result is stored before the process reports back to the worker and is ready for the next job
    await waitFor('process to be idle', async () => (await registered()).status.performed === 1);
    process.kill(pid, 'SIGSTOP');
    const id = await minion.enqueue('pid');
    await waitFor('job to be assigned', async () => (await info(id)).state === 'active');
    process.kill(pid, 'SIGKILL');

    // Does not count as an attempt
    const {attempts, result, retries, state} = await settled(id);
    assert.equal(state, 'finished');
    assert.equal(attempts, 1);
    assert.equal(retries, 1);
    assert.notEqual(result, pid);
    worker.kill('SIGTERM');
    await once(worker, 'close');
  });

  await t.test('Worker went away', async () => {
    const worker = startWorker();
    const pid = await startedPid(await minion.enqueue('sleep', [60000]));
    worker.kill('SIGKILL');
    await waitFor('child process to exit', () => isAlive(pid) === false);
    await minion.reset({all: true});
  });

  await t.test('Child processes cannot be started', async () => {
    const worker = startWorker([], {TEST_BROKEN_CHILD: '1'});
    const id = await minion.enqueue('pid');
    await registered();
    await setTimeout(1000);
    const {retries, state} = await info(id);
    assert.equal(state, 'inactive');
    assert.equal(retries, 0);
    worker.kill('SIGTERM');
    await once(worker, 'close');
  });

  await t.test('Child processes that are slow to start', async () => {
    const worker = startWorker(['--heartbeat-interval', '0'], {TEST_SLOW_CHILD: '1'});
    await registered();
    const before = (await minion.workers().next()).notified;
    await setTimeout(1200);
    assert.ok((await minion.workers().next()).notified > before);
    const stopping = Date.now();
    worker.kill('SIGTERM');
    const [code] = await once(worker, 'close');
    assert.equal(code, 0);
    assert.ok(Date.now() - stopping < 4000);
  });

  await t.test('Custom script with multiple workers', async () => {
    const script = spawn(process.execPath, [SCRIPT], {
      env: {...process.env, TEST_SCHEMA: SCHEMA},
      stdio: ['ignore', 'pipe', 'ignore']
    });
    t.after(() => script.kill('SIGKILL'));
    let output = '';
    script.stdout.on('data', chunk => (output += chunk));

    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await minion.enqueue('once', [], {queue: i % 2 === 0 ? 'one' : 'two'}));
    for (const id of ids) {
      const {result, state} = await settled(id);
      assert.equal(state, 'finished');
      assert.notEqual(result, script.pid);
    }
    await setTimeout(500);
    script.kill('SIGTERM');
    const [code] = await once(script, 'close');
    assert.equal(code, 0);

    // One process for every worker and no more, jobs are only performed once
    const lines = output.trim().split('\n');
    assert.equal(lines.filter(line => line === 'loaded').length, 3);
    assert.equal(lines.filter(line => line === 'performed').length, 6);
    assert.equal(lines.filter(line => line === 'started').length, 1);
  });

  await t.test('Without child processes', async () => {
    const worker = startWorker(['--no-fork']);
    const id = await minion.enqueue('pid');
    assert.equal((await settled(id)).result, worker.pid);
    worker.kill('SIGTERM');
    const [code] = await once(worker, 'close');
    assert.equal(code, 0);
    assert.equal(worker.output, 'app stopped\n');
  });

  // Clean up once we are done
  await pg.query`DROP SCHEMA minion_fork_test CASCADE`;

  await pg.end();
});
