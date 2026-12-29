import type Minion from './minion.ts';
import {type ChildProcess, fork} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {Job} from './job.ts';

const IS_WINDOWS = process.platform === 'win32';
const START_TIMEOUT = 60000;
const STOP_TIMEOUT = 5000;

let isPerforming = false;

/**
 * Child process performing jobs for a worker, one at a time. It runs the same script with the same arguments as the
 * current process, so all tasks are available.
 */
export class Child {
  /**
   * Fulfilled with the reason once the process has exited.
   */
  exited: Promise<string>;
  /**
   * Process is ready to perform jobs.
   */
  isReady = false;
  /**
   * Job currently being performed.
   */
  job: Job | null = null;
  /**
   * Number of jobs that have been performed.
   */
  performed = 0;
  /**
   * Fulfilled once the process is ready to perform jobs or has exited.
   */
  started: Promise<unknown>;

  _isKilled = false;
  _process: ChildProcess;

  constructor() {
    // Signals from the terminal are only for the worker (Windows would open a new console window), and background
    // processes would get suspended for reading from it
    const child = (this._process = fork(process.argv[1], process.argv.slice(2), {
      detached: IS_WINDOWS === false,
      env: {...process.env, MINION_CHILD: '1'},
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    }));

    // All messages have been received once the channel is closed, it is not enough to wait for the process to exit
    const disconnected = new Promise(resolve => child.on('disconnect', resolve));
    this.exited = new Promise(resolve => {
      child.on('exit', async (code, signal) => {
        await Promise.race([disconnected, sleep(1000, undefined, {ref: false})]);
        resolve(signal === null ? `exit code: ${code}` : `signal: ${signal}`);
      });
      // Failing to send a message to a dying process is not a problem, there will be an "exit" event
      child.on('error', error => {
        if (child.pid === undefined) resolve(error.message);
      });
    });

    const timer = setTimeout(() => this.kill('SIGKILL'), START_TIMEOUT);
    const ready = this._message('ready').then(() => (this.isReady = true));
    this.started = Promise.race([ready, this.exited]).then(() => clearTimeout(timer));
  }

  /**
   * Stop process that is not performing a job and wait for it to exit.
   */
  async end(): Promise<void> {
    if (this.isReady === true && this._process.connected === true) {
      this._process.disconnect();
    } else {
      this.kill('SIGKILL');
    }
    const timer = setTimeout(() => this.kill('SIGKILL'), STOP_TIMEOUT);
    await this.exited;
    clearTimeout(timer);
  }

  /**
   * Send signal to process.
   */
  kill(signal: NodeJS.Signals): void {
    if (this.job !== null) this._isKilled = true;
    this._process.kill(signal);
  }

  /**
   * Perform job and wait for it to finish, the job fails if the process exits first.
   */
  async perform(job: Job): Promise<void> {
    this.job = job;
    let isStarted = false;
    this._message('started').then(() => (isStarted = true));
    const done = this._message('done');
    const {id, args, retries, task} = job;
    this._process.send({minion: 'job', id, args, retries, task});
    const reason = await Promise.race([done, this.exited]);
    this.job = null;
    this.performed++;
    if (typeof reason !== 'string') return;

    // The process was already gone, so this does not count as an attempt
    if (isStarted === false && this._isKilled === false) {
      await job._store(() => job.retry());
    }

    // Has no effect if the process already stored a result
    else {
      await job._store(() => job.fail(`Job terminated unexpectedly (${reason})`));
    }
  }

  // Tasks might be sending messages of their own
  async _message(type: string): Promise<void> {
    const child = this._process;
    return new Promise(resolve => {
      const listener = (message: any) => {
        if (message?.minion !== type) return;
        child.off('message', listener);
        resolve();
      };
      child.on('message', listener);
    });
  }
}

/**
 * Check if the current process has been started by a worker to perform jobs.
 */
export function isChild(): boolean {
  return isPerforming === true || (process.env.MINION_CHILD === '1' && process.send !== undefined);
}

/**
 * Perform jobs for the worker that started this process, until it goes away.
 */
export async function performForWorker(minion: Minion): Promise<never> {
  // Scripts can start more than one worker
  if (isPerforming === true) return new Promise(() => {});
  isPerforming = true;

  // Not meant for processes started by tasks
  delete process.env.MINION_CHILD;

  // Ignored by default, just like in Perl ("SIGUSR1" would start the debugger)
  if (IS_WINDOWS === false) {
    process.on('SIGUSR1', () => {});
    process.on('SIGUSR2', () => {});
  }

  // Worker might already be gone
  process.on('disconnect', () => process.exit());
  if (process.connected === false) process.exit();

  process.on('message', async (message: any) => {
    if (message?.minion !== 'job') return;
    process.send!({minion: 'started'});
    try {
      await new Job(minion, message.id, message.args, message.retries, message.task).perform();
      process.send!({minion: 'done'});
    } catch (error: any) {
      minion.app.log.error(error);
      process.exit(1);
    }
  });
  process.send!({minion: 'ready'});

  return new Promise(() => {});
}
