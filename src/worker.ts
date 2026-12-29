import type Minion from './minion.ts';
import type {DequeueOptions, MinionCommand, MinionStatus, WorkerInfo, WorkerOptions} from './types.ts';
import {setTimeout as sleep} from 'node:timers/promises';
import {Child, isChild, performForWorker} from './child.ts';
import {Job} from './job.ts';
import {desiredTasks} from './util.ts';

interface JobStatus {
  isDone: boolean;
  job: Job;
  promise: Promise<void>;
}

const CHILD_RETRY_INTERVAL = 1000;
const REPAIR_RETRY_INTERVAL = 60000;
const KILL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGUSR1', 'SIGUSR2'];

/**
 * Minion worker class.
 */
export class Worker {
  /**
   * Registered commands.
   */
  commands: Record<string, MinionCommand>;
  /**
   * Perform jobs in child processes that run the same script with the same arguments as the current process, defaults to
   * `false`. In those processes `worker.start()` performs jobs for this worker and never returns.
   */
  fork: boolean;
  /**
   * Worker status.
   */
  status: MinionStatus;

  _active: JobStatus[] = [];
  _children: Child[] = [];
  _id: number | undefined = undefined;
  _lastCommand = -Infinity;
  _lastDispatch = -Infinity;
  _lastHeartbeat = -Infinity;
  _lastRepair = -Infinity;
  _minion: Minion;
  _nextChild = -Infinity;
  _running = false;
  _stop: Array<() => void> = [];
  _wakeUp = new AbortController();

  constructor(minion: Minion, options: WorkerOptions = {}) {
    this.commands = {
      jobs: jobsCommand,
      kill: killCommand,
      spare: spareCommand,
      stop: stopCommand,
      ...options.commands
    };
    this.fork = options.fork ?? false;
    this.status = {
      commandInterval: 10000,
      dequeueTimeout: 5000,
      dispatchInterval: 30000,
      heartbeatInterval: 300000,
      jobs: 4,
      jobsPerChild: 0,
      limits: {},
      performed: 0,
      queues: ['default'],
      repairInterval: 21600000,
      spare: 1,
      spareMinPriority: 1,
      type: 'Node.js',
      ...options.status
    };

    this._minion = minion;
  }

  /**
   * Register a worker remote control command.
   */
  addCommand(name: string, fn: MinionCommand): void {
    this.commands[name] = fn;
  }

  /**
   * Wait a given amount of time in milliseconds for a job, dequeue job object and transition from `inactive` to
   * `active` state, or return `null` if queues were empty.
   */
  async dequeue(wait = 0, options: DequeueOptions = {}): Promise<Job | null> {
    const id = this._id;
    if (id === undefined) return null;

    const job = await this.minion.backend.dequeue(id, wait, options);
    return job === null ? null : new Job(this.minion, job.id, job.args, job.retries, job.task);
  }

  /**
   * Worker id.
   */
  get id(): number | null {
    return this._id ?? null;
  }

  /**
   * Get worker information.
   */
  async info(): Promise<WorkerInfo | null> {
    const id = this._id;
    if (id === undefined) return null;
    const list = await this.minion.backend.listWorkers(0, 1, {ids: [id]});
    return list.workers[0] ?? null;
  }

  /**
   * Check if worker is currently running.
   */
  get isRunning(): boolean {
    return this._running;
  }

  /**
   * Minion instance this worker belongs to.
   */
  get minion(): Minion {
    return this._minion;
  }

  /**
   * Process worker remote control commands.
   */
  async processCommands(): Promise<void> {
    const id = this._id;
    if (id === undefined) return;

    const commands = await this.minion.backend.receive(id);
    let called = 0;
    for (const [command, ...args] of commands) {
      const fn = this.commands[command];
      if (fn === undefined) continue;
      called++;

      // Commands have already been removed from the inbox, so the remaining ones would get lost
      try {
        await fn(this, ...args);
      } catch (error: any) {
        this.minion.app.log.error(error);
      }
    }

    // Make status changes visible right away
    if (called > 0) await this.register();
  }

  /**
   * Register worker or send heartbeat to show that this worker is still alive.
   */
  async register(): Promise<this> {
    const id = await this.minion.backend.registerWorker(this._id, {status: this.status});
    if (this._id === undefined) this._id = id;
    return this;
  }

  /**
   * Start worker.
   */
  async start(): Promise<this> {
    if (this.isRunning === true) return this;
    if (this.fork === true && isChild() === true) return await performForWorker(this.minion);

    // Randomize to avoid congestion (after status has been customized)
    const status = this.status;
    status.repairInterval -= Math.ceil(Math.random() * (status.repairInterval / 2));

    this._mainLoop().catch(error => this.minion.app.log.error(error));
    this._running = true;

    return this;
  }

  /**
   * Stop worker.
   */
  async stop(): Promise<void> {
    if (this.isRunning === false) return;
    return new Promise(resolve => {
      this._stop.push(resolve);
      this._wakeUp.abort();
    });
  }

  /**
   * Unregister worker.
   */
  async unregister(): Promise<this> {
    if (this._id === undefined) return this;
    await this.minion.backend.unregisterWorker(this._id);
    this._id = undefined;
    return this;
  }

  // Wait for a job to finish or process to start, but not for too long, because there is still maintenance to be done
  async _busy(): Promise<void> {
    let timer;
    await Promise.race([
      ...this._active.map(jobStatus => jobStatus.promise),
      ...this._children.filter(child => child.isReady === false).map(child => child.started),
      new Promise(resolve => (timer = setTimeout(resolve, 1000)))
    ]);
    clearTimeout(timer);
  }

  // Returns "null" while a new process is starting, the worker has other things to do in the meantime
  _idleChild(): Child | null {
    const children = this._children;
    const idle = children.find(child => child.isReady && child.job === null && this._isUsedUp(child) === false);
    if (idle !== undefined) return idle;
    if (performance.now() < this._nextChild || children.some(child => child.isReady === false)) return null;

    const child = new Child();
    children.push(child);
    child.exited.then(reason => {
      this._children = this._children.filter(other => other !== child);
      if (child.isReady === true) return;
      this._nextChild = performance.now() + CHILD_RETRY_INTERVAL;
      this.minion.app.log.error(`Child process terminated before it was ready to perform jobs (${reason})`);
    });
    return null;
  }

  _isUsedUp(child: Child): boolean {
    const {jobsPerChild} = this.status;
    return jobsPerChild > 0 && child.performed >= jobsPerChild;
  }

  async _mainLoop(): Promise<void> {
    const stop = this._stop;
    const log = this.minion.app.log;

    while (stop.length === 0 || this._active.length > 0) {
      try {
        await this._work();
      } catch (error: any) {
        log.error(error);
        if (this.minion.backend.isEnded === true) break;

        // The database might have lost the worker registry
        this._lastHeartbeat = -Infinity;
        await sleep(1000);
      }
    }

    await Promise.all(this._children.map(child => child.end()));
    await this.unregister().catch(error => log.error(error));
    this._stop = [];
    stop.forEach(resolve => resolve());
    this._running = false;
  }

  async _maintenance(status: MinionStatus): Promise<void> {
    // Send heartbeats in regular intervals (with a clock that never gets adjusted)
    if (this._id === undefined || this._lastHeartbeat + status.heartbeatInterval < performance.now()) {
      await this.register();
      await this._recoverJobs();
      this._lastHeartbeat = performance.now();
    }

    // Process worker remote control commands in regular intervals
    if (this._lastCommand + status.commandInterval < performance.now()) {
      await this.processCommands();
      this._lastCommand = performance.now();
    }

    // Repair in regular intervals (randomize to avoid congestion)
    if (this._lastRepair + status.repairInterval < performance.now()) {
      // Failed repairs are attempted again later, so they cannot prevent jobs from being performed
      this._lastRepair = performance.now() - status.repairInterval + REPAIR_RETRY_INTERVAL;
      await this.minion.repair();
      this._lastRepair = performance.now();
    }

    // Dispatch schedules in regular intervals (database advisory lock prevents duplicates)
    if (status.dispatchInterval > 0 && this._lastDispatch + status.dispatchInterval < performance.now()) {
      this._lastDispatch = performance.now();
      await this.minion.dispatchSchedules();
    }
  }

  async _perform(job: Job, child: Child | null): Promise<void> {
    try {
      if (child === null) return await job.perform();
      await child.perform(job);

      // The job slot is only available again once the process is gone, so there are never too many
      if (this._isUsedUp(child) === true) await child.end();
    } catch (error: any) {
      this.minion.app.log.error(error);
    }
  }

  // If the connection is lost at the wrong time, the database might have assigned jobs to us that we never received
  async _recoverJobs(): Promise<void> {
    const active = this._active.map(jobStatus => jobStatus.job.id);
    const lost = ((await this.info())?.jobs ?? []).filter(id => active.includes(id) === false);
    if (lost.length === 0) return;

    // Only if they are still assigned to us, "retries" makes sure of that until the update
    const backend = this.minion.backend;
    for (const {id, retries, state, worker} of (await backend.listJobs(0, lost.length, {ids: lost})).jobs) {
      if (state === 'active' && worker === this._id) await backend.retryJob(id, retries, {});
    }
  }

  async _work(): Promise<void> {
    const status = this.status;
    await this._maintenance(status);

    // Finished jobs and stopping the worker interrupt waiting for new jobs, because the limits might have changed
    this._wakeUp = new AbortController();

    // Check if jobs are finished
    const before = this._active.length;
    const active = (this._active = this._active.filter(jobStatus => jobStatus.isDone === false));
    status.performed += before - active.length;

    // Worker is stopped
    if (this._stop.length > 0) {
      if (active.length > 0) await this._busy();
      return;
    }

    // Job limit or all task limits have been reached
    const {jobs, spare} = status;
    const tasks = desiredTasks(
      status.limits,
      Object.keys(this.minion.tasks),
      active.map(jobStatus => jobStatus.job.task)
    );
    if (active.length >= jobs + spare || tasks.length === 0) return await this._busy();

    const options: DequeueOptions = {queues: status.queues, signal: this._wakeUp.signal, tasks};
    if (active.length >= jobs) options.minPriority = status.spareMinPriority;

    // Try to get more jobs (but only once there is a process that can perform them)
    const child = this.fork === true ? this._idleChild() : null;
    if (this.fork === true && child === null) return await this._busy();
    const job = await this.dequeue(status.dequeueTimeout, options);
    if (job === null) return;
    const jobStatus: JobStatus = {isDone: false, job, promise: this._perform(job, child)};
    jobStatus.promise = jobStatus.promise.then(() => {
      jobStatus.isDone = true;
      this._wakeUp.abort();
    });
    active.push(jobStatus);
  }
}

// Remote control commands need to validate arguments carefully
async function jobsCommand(worker: Worker, num: any) {
  if (/^\d+$/.test(String(num)) === true) worker.status.jobs = parseInt(num);
}

async function killCommand(worker: Worker, signal: any, id: any) {
  const name = `SIG${signal}`;
  if (KILL_SIGNALS.includes(name) === false) return;
  for (const child of worker._children) {
    if (child.job !== null && String(child.job.id) === String(id)) child.kill(name as NodeJS.Signals);
  }
}

async function spareCommand(worker: Worker, num: any) {
  if (/^\d+$/.test(String(num)) === true) worker.status.spare = parseInt(num);
}

async function stopCommand(worker: Worker, id: any) {
  await killCommand(worker, 'KILL', id);
}
