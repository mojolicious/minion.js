import type Minion from './minion.ts';
import type {JobInfo, MinionArgs, MinionJob, MinionJobId, RetryOptions} from './types.ts';
import type {MojoApp} from '@mojojs/core';
import {setTimeout as sleep} from 'node:timers/promises';

const MAX_STORE_DELAY = 30000;

/**
 * Minion job class.
 */
export class Job {
  /**
   * Arguments passed to task.
   */
  args: MinionArgs;
  /**
   * Job id.
   */
  id: MinionJobId;
  /**
   * Number of times job has been retried.
   */
  retries: number;
  /**
   * Task name.
   */
  task: string;

  _isFinished = false;
  _minion: Minion;

  constructor(minion: Minion, id: MinionJobId, args: MinionArgs, retries: number, task: string) {
    this._minion = minion;
    this.id = id;
    this.args = args;
    this.retries = retries;
    this.task = task;
  }

  /**
   * `@mojojs/core` app this job queue belongs to.
   */
  get app(): MojoApp {
    return this.minion.app;
  }

  /**
   * Execute the appropriate task for job in this process. Note that this method should only be used to implement
   * custom workers.
   */
  async execute(): Promise<void> {
    try {
      const minion = this.minion;
      await minion.hooks.runHook('job:before', minion, this);
      const task = this.minion.tasks[this.task];
      await task(this, ...this.args);
    } finally {
      this._isFinished = true;
    }
  }

  /**
   * Transition from `active` to `failed` state with or without a result, and if there are attempts remaining,
   * transition back to `inactive` with a delay based on `minion.backoff()`.
   */
  async fail(result: any = 'Unknown error'): Promise<boolean> {
    if (result instanceof Error) result = {name: result.name, message: result.message, stack: result.stack};
    return await this.minion.backend.failJob(this.id, this.retries, result);
  }

  /**
   * Transition from `active` to `finished` state with or without a result.
   */
  async finish(result?: any): Promise<boolean> {
    return await this.minion.backend.finishJob(this.id, this.retries, result);
  }

  /**
   * Get job information.
   */
  async info(): Promise<JobInfo | null> {
    const list = await this.minion.backend.listJobs(0, 1, {ids: [this.id]});
    return list.jobs[0] ?? null;
  }

  /**
   * Check if job has been executed in this process.
   */
  get isFinished(): boolean {
    return this._isFinished;
  }

  /**
   * Change one or more metadata fields for this job. Setting a value to `null` will remove the field. The new values
   * will get serialized as JSON.
   */
  async note(merge: Record<string, any>): Promise<boolean> {
    return await this.minion.backend.note(this.id, merge);
  }

  /**
   * Return all jobs this job depends on.
   */
  async parents(): Promise<MinionJob[]> {
    const results: MinionJob[] = [];

    const info = await this.info();
    if (info === null) return results;

    const minion = this.minion;
    for (const parent of info.parents) {
      const job = await minion.job(parent);
      if (job !== null) results.push(job);
    }

    return results;
  }

  /**
   * Perform job and wait for it to finish. If the database is not available, storing the result is attempted repeatedly
   * until it is again. Note that this method should only be used to implement custom workers.
   */
  async perform(): Promise<void> {
    let store = () => this.finish();
    try {
      await this.execute();
    } catch (error) {
      store = () => this.fail(error);
    }

    try {
      await this._store(store);
    } catch (error: any) {
      this.app.log.error(error);
      await this._store(() => this.fail('Job result could not be stored'));
    }
  }

  /**
   * Remove `failed`, `finished` or `inactive` job from queue.
   */
  async remove(): Promise<boolean> {
    return await this.minion.backend.removeJob(this.id);
  }

  /**
   * Transition job back to `inactive` state, already `inactive` jobs may also be retried to change options.
   */
  async retry(options: RetryOptions = {}) {
    return await this.minion.backend.retryJob(this.id, this.retries, options);
  }

  /**
   * Minion instance this job belongs to.
   */
  get minion(): Minion {
    return this._minion;
  }

  // Results are too important to give up on them just because the database is not available
  async _store(fn: () => Promise<boolean>): Promise<void> {
    for (let delay = 250; ; delay = Math.min(delay * 2, MAX_STORE_DELAY)) {
      try {
        await fn();
        return;
      } catch (error: any) {
        if (isInvalidResult(error) === true || this.minion.backend.isEnded === true) throw error;
        this.app.log.error(error);
        await sleep(delay);
      }
    }
  }
}

// Values that cannot be serialized, or that PostgreSQL does not accept (like null characters)
function isInvalidResult(error: any): boolean {
  return error instanceof TypeError || error instanceof RangeError || /^(22|23|54)/.test(error?.code ?? '');
}
