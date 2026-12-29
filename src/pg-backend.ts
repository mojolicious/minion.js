import type Minion from './minion.ts';
import type {
  DailyHistory,
  DequeueOptions,
  DequeuedJob,
  DispatchedSchedule,
  EnqueueOptions,
  JobInfo,
  JobList,
  ListJobsOptions,
  ListLocksOptions,
  ListSchedulesOptions,
  ListWorkersOptions,
  LockInfo,
  LockOptions,
  LockList,
  MinionArgs,
  MinionBackend,
  MinionHistory,
  MinionJobId,
  MinionScheduleId,
  MinionStats,
  MinionWorkerId,
  RegisterWorkerOptions,
  ResetOptions,
  RetryOptions,
  ScheduleInfo,
  ScheduleList,
  ScheduleOptions,
  WorkerInfo,
  WorkerList
} from './types.ts';
import os from 'node:os';
import {nextCronTime} from './util.ts';
import Path from '@mojojs/path';
import Pg, {type Database, type PgConfig} from '@mojojs/pg';

interface AdvisoryLockResult {
  locked: boolean;
}

interface DequeueResult {
  id: MinionJobId;
  args: MinionArgs;
  retries: number;
  task: string;
}

interface DueScheduleResult {
  args: MinionArgs;
  attempts: number;
  cron: string;
  expire: number | null;
  id: MinionScheduleId;
  lax: boolean;
  name: string;
  next_run: Date;
  notes: Record<string, any>;
  now: Date;
  priority: number;
  queue: string;
  task: string;
}

interface EnqueueResult {
  id: MinionJobId;
}

interface JobWithMissingWorkerResult {
  id: MinionJobId;
  retries: number;
}

interface ListLockResult extends LockInfo {
  total: number;
}

interface ListSchedulesResult extends ScheduleInfo {
  total: number;
}

interface ListWorkersResult extends WorkerInfo {
  total: number;
}

interface LockResult {
  minion_lock: boolean;
}

interface NowResult {
  now: Date;
}

interface ReceiveResult {
  inbox: Array<[string, ...any[]]>;
}

interface RegisterWorkerResult {
  id: MinionWorkerId;
}

interface ScheduleResult {
  id: MinionScheduleId;
}

interface ServerVersionResult {
  server_version_num: string;
}

interface UpdateResult {
  attempts: number;
  task: string;
}

/**
 * Minion PostgreSQL backend class.
 */
export class PgBackend implements MinionBackend {
  /**
   * Backend name.
   */
  name = 'Pg';
  /**
   * Minion instance this backend belongs to.
   */
  minion: Minion;
  /**
   * `@mojojs/pg` object used to store all data.
   */
  pg: Pg;

  _hostname = os.hostname();

  constructor(minion: Minion, config: PgConfig) {
    this.minion = minion;
    this.pg = new Pg(config);
  }

  /**
   * Broadcast remote control command to one or more workers.
   */
  async broadcast(command: string, args: any[] = [], ids: MinionWorkerId[] = []): Promise<boolean> {
    const results = await this.pg.rawQuery(
      `
        UPDATE minion_workers SET inbox = inbox || $1::JSONB
        WHERE (id = ANY ($2) OR $2 = '{}')
      `,
      JSON.stringify([[command, ...args]]),
      ids
    );
    return (results.count ?? 0) > 0;
  }

  /**
   * Wait a given amount of time in milliseconds for a job, dequeue it and transition from `inactive` to `active`
   * state, or return `null` if queues were empty. Waiting can be interrupted with an `AbortSignal`.
   */
  async dequeue(id: MinionWorkerId, wait = 0, options: DequeueOptions = {}): Promise<DequeuedJob | null> {
    const job = await this._try(id, options);
    if (job !== null) return job;

    const {signal} = options;
    const db = await this.pg.db();
    try {
      await db.listen('minion.job');

      // Jobs might have been enqueued before we started listening
      const job = await this._try(id, options);
      if (job !== null) return job;

      let timer;
      await Promise.race([
        new Promise(resolve => db.on('notification', resolve)),
        new Promise(resolve => (timer = setTimeout(resolve, wait))),
        new Promise<void>(resolve => {
          if (signal?.aborted === true) resolve();
          signal?.addEventListener('abort', () => resolve(), {once: true});
        })
      ]);
      clearTimeout(timer);
    } finally {
      await db.release();
    }

    return signal?.aborted === true ? null : await this._try(id, options);
  }

  /**
   * Enqueue jobs for all schedules whose firing time has been reached, and advance their firing times to the next
   * match. A PostgreSQL advisory lock is held for the duration of the dispatch cycle, so that multiple workers
   * dispatching at the same time will not enqueue the same schedule twice.
   */
  async dispatchSchedules(): Promise<DispatchedSchedule[]> {
    const db = await this.pg.db();
    try {
      const tx = await db.begin();
      try {
        const lock = await db.query<AdvisoryLockResult>`
          SELECT pg_try_advisory_xact_lock(hashtext(CONCAT('minion.schedules.', CURRENT_SCHEMA()))) AS locked
        `;
        if (lock.first!.locked === false) return [];

        const due = await db.query<DueScheduleResult>`
          SELECT id, args, attempts, cron, expire::BIGINT * 1000 AS expire, lax, name, next_run, NOW() AS now, notes, priority,
            queue, task
          FROM minion_schedules WHERE next_run <= NOW() AND NOT paused FOR UPDATE
        `;

        const dispatched = [];
        for (const schedule of due) {
          const {attempts, lax, notes, priority, queue} = schedule;
          const expire = schedule.expire ?? undefined;
          const job = await this._enqueue(db, schedule.task, schedule.args, {
            attempts,
            expire,
            lax,
            notes,
            priority,
            queue
          });
          const basis = schedule.next_run > schedule.now ? schedule.next_run : schedule.now;
          const next = nextCronTime(schedule.cron, basis);
          await db.query`
            UPDATE minion_schedules SET last_job = ${job}, last_run = NOW(), next_run = ${next} WHERE id = ${schedule.id}
          `;
          dispatched.push({id: schedule.id, name: schedule.name, job});
        }
        await tx.commit();

        return dispatched;
      } finally {
        await tx.rollback();
      }
    } finally {
      await db.release();
    }
  }

  /**
   * Stop using the queue.
   */
  async end(): Promise<void> {
    await this.pg.end();
  }

  /**
   * Enqueue a new job with `inactive` state.
   */
  async enqueue(task: string, args: MinionArgs = [], options: EnqueueOptions = {}): Promise<MinionJobId> {
    return await this._enqueue(this.pg, task, args, options);
  }

  /**
   * Transition from `active` to `failed` state with or without a result, and if there are attempts remaining,
   * transition back to `inactive` with a delay. Both happen in one transaction, so attempts cannot get lost.
   */
  async failJob(id: MinionJobId, retries: number, result?: any): Promise<boolean> {
    const db = await this.pg.db();
    try {
      const tx = await db.begin();
      try {
        const updated = await this._update(db, 'failed', id, retries, result);
        if (updated === null) return false;
        const success = await this._autoRetryJob(db, id, retries, updated.attempts, updated.task);
        await tx.commit();
        return success;
      } finally {
        await tx.rollback();
      }
    } finally {
      await db.release();
    }
  }

  /**
   * Transition from C<active> to `finished` state with or without a result.
   */
  async finishJob(id: MinionJobId, retries: number, result?: any): Promise<boolean> {
    return (await this._update(this.pg, 'finished', id, retries, result)) !== null;
  }

  /**
   * Get history information for job queue.
   */
  async history(): Promise<MinionHistory> {
    // One index range scan per hour, instead of computing and grouping EXTRACT() for millions of rows
    const results = await this.pg.query<DailyHistory>`
      SELECT EXTRACT(EPOCH FROM ts)::FLOAT8 AS epoch, j.failed_jobs, j.finished_jobs
      FROM GENERATE_SERIES(NOW() - INTERVAL '23 hour', NOW(), '1 hour') AS ts, LATERAL (
        SELECT COUNT(*) FILTER (WHERE state = 'failed') AS failed_jobs,
          COUNT(*) FILTER (WHERE state = 'finished') AS finished_jobs
        FROM minion_jobs
        WHERE finished > GREATEST(DATE_TRUNC('hour', ts), NOW() - INTERVAL '23 hours')
          AND finished < DATE_TRUNC('hour', ts) + INTERVAL '1 hour'
      ) AS j
      ORDER BY epoch ASC
    `;
    return {daily: results};
  }

  /**
   * Check if the queue is no longer in use.
   */
  get isEnded(): boolean {
    return this.pg.pool.ending;
  }

  /**
   * Returns the information about jobs in batches.
   */
  async listJobs(offset: number, limit: number, options: ListJobsOptions = {}): Promise<JobList> {
    // Counting in a separate query, a window function over the whole table would have to materialize every matching row
    // with all its columns before the limit applies
    const where = `(id < $1 OR $1 IS NULL) AND (id = ANY ($2) OR $2 IS NULL) AND (notes ? ANY ($3) OR $3 IS NULL)
      AND (queue = ANY ($4) OR $4 IS null) AND (state = ANY ($5) OR $5 IS NULL) AND (task = ANY ($6) OR $6 IS NULL)
      AND (state != 'inactive' OR expires IS null OR expires > NOW())`;
    const values = [options.before, options.ids, options.notes, options.queues, options.states, options.tasks];

    // Arrays of ids are returned as JSON, because BIGINT[] would be an array of strings
    const jobs = await this.pg.rawQuery<JobInfo>(
      `
        SELECT id, args, attempts,
          TO_JSON(ARRAY(SELECT id FROM minion_jobs WHERE parents @> ARRAY[j.id])) AS children, created, delayed, expires,
          finished, lax, notes, TO_JSON(parents) AS parents, priority, queue, result, retried, retries, started, state,
          task, now() AS time, worker
        FROM minion_jobs AS j WHERE ${where} ORDER BY id DESC LIMIT $7 OFFSET $8
      `,
      ...values,
      limit,
      offset
    );
    const count = await this.pg.rawQuery<{count: number}>(
      `SELECT COUNT(*) FROM minion_jobs AS j WHERE ${where}`,
      ...values
    );

    return {total: count.first!.count, jobs};
  }

  /**
   * Returns information about locks in batches.
   */
  async listLocks(offset: number, limit: number, options: ListLocksOptions = {}): Promise<LockList> {
    const results = await this.pg.rawQuery<ListLockResult>(
      `
        SELECT id, name, expires, COUNT(*) OVER() AS total FROM minion_locks
        WHERE expires > NOW() AND (name = ANY ($1) OR $1 IS NULL)
        ORDER BY id DESC LIMIT $2 OFFSET $3
      `,
      options.names,
      limit,
      offset
    );

    return {total: removeTotal(results), locks: results};
  }

  /**
   * Returns information about schedules in batches.
   */
  async listSchedules(offset: number, limit: number, options: ListSchedulesOptions = {}): Promise<ScheduleList> {
    const results = await this.pg.rawQuery<ListSchedulesResult>(
      `
        SELECT id, args, attempts, created, cron, expire::BIGINT * 1000 AS expire, last_job, last_run, lax, name, next_run,
          notes, paused, priority, queue, task, COUNT(*) OVER() AS total
        FROM minion_schedules
        WHERE (id < $1 OR $1 IS NULL) AND (id = ANY ($2) OR $2 IS NULL) AND (name = ANY ($3) OR $3 IS NULL)
        ORDER BY id DESC LIMIT $4 OFFSET $5
      `,
      options.before,
      options.ids,
      options.names,
      limit,
      offset
    );

    return {total: removeTotal(results), schedules: results};
  }

  /**
   * Returns information about workers in batches.
   */
  async listWorkers(offset: number, limit: number, options: ListWorkersOptions = {}): Promise<WorkerList> {
    // Active jobs are collected in one pass, a subquery per worker would scan all active jobs again for every worker
    const results = await this.pg.rawQuery<ListWorkersResult>(
      `
        SELECT w.id, w.notified, TO_JSON(COALESCE(j.jobs, '{}')) AS jobs, w.host, w.pid, w.status, w.started,
          COUNT(*) OVER() AS total
        FROM minion_workers w LEFT JOIN (
          SELECT worker, ARRAY_AGG(id ORDER BY id) AS jobs FROM minion_jobs WHERE state = 'active' GROUP BY worker
        ) j ON j.worker = w.id
        WHERE (w.id < $1 OR $1 IS NULL) AND (w.id = ANY ($2) OR $2 IS NULL)
        ORDER BY w.id DESC LIMIT $3 OFFSET $4
      `,
      options.before,
      options.ids,
      limit,
      offset
    );

    return {total: removeTotal(results), workers: results};
  }

  /**
   * Try to acquire a named lock that will expire automatically after the given amount of time in milliseconds. An
   * expiration time of `0` can be used to check if a named lock already exists without creating one.
   */
  async lock(name: string, duration: number, options: LockOptions = {}): Promise<boolean> {
    const limit = options.limit ?? 1;
    const results = await this.pg.query<LockResult>`SELECT * FROM minion_lock(${name}, ${duration / 1000}, ${limit})`;
    return results.first!.minion_lock;
  }

  /**
   * Change one or more metadata fields for a job. Setting a value to `null` will remove the field.
   */
  async note(id: MinionJobId, merge: Record<string, any>): Promise<boolean> {
    const results = await this.pg
      .query`UPDATE minion_jobs SET notes = JSONB_STRIP_NULLS(notes || ${merge}) WHERE id = ${id}`;
    return (results.count ?? 0) > 0;
  }

  /**
   * Pause a schedule by name, so it stops firing until resumed.
   */
  async pauseSchedule(name: string): Promise<boolean> {
    return await this._setPaused(name, true);
  }

  /**
   * Receive remote control commands for worker.
   */
  async receive(id: MinionWorkerId): Promise<Array<[string, ...any[]]>> {
    const results = await this.pg.query<ReceiveResult>`
      UPDATE minion_workers AS new SET inbox = '[]'
      FROM (SELECT id, inbox FROM minion_workers WHERE id = ${id} FOR UPDATE) AS old
      WHERE new.id = old.id AND old.inbox != '[]'
      RETURNING old.inbox AS inbox
    `;
    return results.first?.inbox ?? [];
  }

  /**
   * Register worker or send heartbeat to show that this worker is still alive.
   */
  async registerWorker(id?: MinionWorkerId, options: RegisterWorkerOptions = {}): Promise<MinionWorkerId> {
    const status = options.status ?? {};
    const results = await this.pg.query<RegisterWorkerResult>`
      INSERT INTO minion_workers (id, host, pid, status)
        VALUES (COALESCE(${id}, NEXTVAL('minion_workers_id_seq')), ${this._hostname}, ${process.pid}, ${status})
        ON CONFLICT(id) DO UPDATE SET notified = now(), status = ${status}
        RETURNING id
    `;
    return results.first!.id;
  }

  /**
   * Remove `failed`, `finished` or `inactive` job from queue.
   */
  async removeJob(id: MinionJobId): Promise<boolean> {
    const results = await this.pg
      .query`DELETE FROM minion_jobs WHERE id = ${id} AND state IN ('inactive', 'failed', 'finished')`;
    return (results.count ?? 0) > 0;
  }

  /**
   * Repair worker registry, job queue and locks if necessary.
   */
  async repair(): Promise<void> {
    const pg = this.pg;
    const minion = this.minion;

    // Workers without heartbeat
    await pg.query`
      DELETE FROM minion_workers WHERE notified < NOW() - INTERVAL '1 millisecond' * ${minion.missingAfter}
    `;

    // Old jobs
    await pg.query`
      DELETE FROM minion_jobs AS j
      WHERE state = 'finished' AND finished <= NOW() - INTERVAL '1 millisecond' * ${minion.removeAfter} AND NOT EXISTS (
        SELECT 1 FROM (SELECT unnest(parents) AS id FROM minion_jobs WHERE state != 'finished' AND parents <> '{}') AS p
        WHERE p.id = j.id
      )
    `;

    // Expired jobs
    await pg.query`DELETE FROM minion_jobs WHERE state = 'inactive' AND expires <= NOW()`;

    // Expired locks (lock() only cleans up names that get locked again)
    await pg.query`DELETE FROM minion_locks WHERE expires <= NOW()`;

    // Jobs with missing worker (can be retried)
    const jobs = await pg.query<JobWithMissingWorkerResult>`
      SELECT id, retries FROM minion_jobs AS j
      WHERE state = 'active' AND queue != 'minion_foreground'
        AND NOT EXISTS (SELECT 1 FROM minion_workers WHERE id = j.worker)
    `;
    for (const job of jobs) {
      await this.failJob(job.id, job.retries, 'Worker went away');
    }

    // Jobs in queue without workers or not enough workers (cannot be retried and requires admin attention)
    await pg.query`
      UPDATE minion_jobs SET state = 'failed', result = '"Job appears stuck in queue"'
          WHERE state = 'inactive' AND delayed + ${minion.stuckAfter} * INTERVAL '1 millisecond' < NOW()
    `;
  }

  /**
   * Reset job queue.
   */
  async reset(options: ResetOptions): Promise<void> {
    if (options.all === true) {
      const db = await this.pg.db();
      try {
        const tx = await db.begin();
        try {
          await db.query`TRUNCATE minion_jobs, minion_locks, minion_schedules RESTART IDENTITY`;

          // Workers that are still running will register again with the same id, so it cannot be assigned twice
          await db.query`TRUNCATE minion_workers`;
          await tx.commit();
        } finally {
          await tx.rollback();
        }
      } finally {
        await db.release();
      }
    }
    if (options.locks === true) await this.pg.query`TRUNCATE minion_locks`;
  }

  /**
   * Resume a previously paused schedule.
   */
  async resumeSchedule(name: string): Promise<boolean> {
    return await this._setPaused(name, false);
  }

  /**
   * Transition job back to `inactive` state, already `inactive` jobs may also be retried to change options.
   */
  async retryJob(id: MinionJobId, retries: number, options: RetryOptions = {}): Promise<boolean> {
    return await this._retryJob(this.pg, id, retries, options);
  }

  /**
   * Create or update a schedule by unique name. Updating a schedule with the same cron expression preserves its
   * current firing time, changing the expression recomputes it.
   */
  async schedule(
    name: string,
    cron: string,
    task: string,
    args: MinionArgs = [],
    options: ScheduleOptions = {}
  ): Promise<MinionScheduleId> {
    const now = (await this.pg.query<NowResult>`SELECT NOW() AS now`).first!.now;
    const next = nextCronTime(cron, now);

    // Stored in seconds to stay compatible with Perl Minion
    const expire = options.expire === undefined ? null : Math.ceil(options.expire / 1000);

    const results = await this.pg.rawQuery<ScheduleResult>(
      `
        INSERT INTO minion_schedules (args, attempts, cron, expire, lax, name, next_run, notes, priority, queue, task)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (name) DO UPDATE SET
          args = EXCLUDED.args, attempts = EXCLUDED.attempts, cron = EXCLUDED.cron, expire = EXCLUDED.expire,
          lax = EXCLUDED.lax, notes = EXCLUDED.notes, priority = EXCLUDED.priority, queue = EXCLUDED.queue,
          task = EXCLUDED.task,
          next_run =
            CASE WHEN minion_schedules.cron = EXCLUDED.cron THEN minion_schedules.next_run ELSE EXCLUDED.next_run END
        RETURNING id
      `,
      JSON.stringify(args),
      options.attempts ?? 1,
      cron,
      expire,
      options.lax ?? false,
      name,
      next,
      options.notes ?? {},
      options.priority ?? 0,
      options.queue ?? 'default',
      task
    );

    return results.first!.id;
  }

  /**
   * Get statistics for the job queue.
   */
  async stats(): Promise<MinionStats> {
    const results = await this.pg.query<MinionStats>`
      SELECT j.*,
        (SELECT COUNT(*) FROM minion_locks WHERE expires > NOW()) AS active_locks,
        (SELECT COUNT(*) FROM minion_schedules WHERE NOT paused) AS schedules,
        (SELECT COUNT(*) FROM minion_schedules WHERE paused) AS inactive_schedules,
        (SELECT COUNT(DISTINCT worker) FROM minion_jobs WHERE state = 'active') AS active_workers,
        (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM minion_jobs_id_seq) AS enqueued_jobs,
        (SELECT COUNT(*) FROM minion_workers) AS workers,
        EXTRACT(EPOCH FROM NOW() - PG_POSTMASTER_START_TIME())::FLOAT8 AS uptime
      FROM (
        -- One pass over all jobs, COUNT(DISTINCT) stays outside because it would prevent a parallel scan
        SELECT COUNT(*) FILTER (WHERE state = 'inactive' AND (expires IS NULL OR expires > NOW())) AS inactive_jobs,
          COUNT(*) FILTER (WHERE state = 'active') AS active_jobs,
          COUNT(*) FILTER (WHERE state = 'failed') AS failed_jobs,
          COUNT(*) FILTER (WHERE state = 'finished') AS finished_jobs,
          COUNT(*) FILTER (WHERE state = 'inactive' AND delayed > NOW()) AS delayed_jobs
        FROM minion_jobs
      ) AS j
    `;

    const stats = results.first!;
    stats.inactive_workers = stats.workers - stats.active_workers;
    return stats;
  }

  /**
   * Release a named lock.
   */
  async unlock(name: string): Promise<boolean> {
    const results = await this.pg.query`
      DELETE FROM minion_locks WHERE id = (
        SELECT id FROM minion_locks WHERE expires > NOW() AND name = ${name} ORDER BY expires LIMIT 1 FOR UPDATE
      )
    `;
    return (results.count ?? 0) > 0;
  }

  /**
   * Unregister worker.
   */
  async unregisterWorker(id: MinionWorkerId): Promise<void> {
    await this.pg.query`DELETE FROM minion_workers WHERE id = ${id}`;
  }

  /**
   * Remove a schedule by name.
   */
  async unschedule(name: string): Promise<boolean> {
    const results = await this.pg.query`DELETE FROM minion_schedules WHERE name = ${name}`;
    return (results.count ?? 0) > 0;
  }

  /**
   * Update database schema to latest version.
   */
  async update(): Promise<void> {
    const pg = this.pg;

    const version = (await pg.query<ServerVersionResult>`SHOW server_version_num`).first!.server_version_num;
    if (parseInt(version) < 130000) throw new Error('PostgreSQL 13 or later is required');

    const migrations = pg.migrations;
    await migrations.fromFile(Path.currentFile().dirname().sibling('migrations', 'minion.sql'), {name: 'minion'});
    await migrations.migrate();

    // With PostgreSQL 15+ the sequence is also unlogged, and would start over after a database crash, assigning ids of
    // workers that are still running again (not a migration, to stay compatible with Perl Minion)
    const unlogged = await pg.query`
      SELECT 1 FROM pg_class WHERE oid = TO_REGCLASS('minion_workers_id_seq') AND relpersistence = 'u'
    `;
    if (unlogged.length > 0) await pg.query`ALTER SEQUENCE minion_workers_id_seq SET LOGGED`;
  }

  async _autoRetryJob(
    db: Pg | Database,
    id: number,
    retries: number,
    attempts: number,
    task?: string
  ): Promise<boolean> {
    if (attempts <= 1) return true;
    const delay = this.minion.backoff(retries, task);
    return await this._retryJob(db, id, retries, {attempts: attempts > 1 ? attempts - 1 : 1, delay});
  }

  async _enqueue(
    db: Pg | Database,
    task: string,
    args: MinionArgs = [],
    options: EnqueueOptions = {}
  ): Promise<MinionJobId> {
    const results = await db.rawQuery<EnqueueResult>(
      `
        INSERT INTO minion_jobs (args, attempts, delayed, expires, lax, notes, parents, priority, queue, task)
        VALUES ($1, $2, (NOW() + (INTERVAL '1 millisecond' * $3)),
          CASE WHEN $4::BIGINT IS NOT NULL THEN NOW() + (INTERVAL '1 millisecond' * $4::BIGINT) END,
          $5, $6, $7, $8, $9, $10
        )
        RETURNING id
      `,
      JSON.stringify(args),
      options.attempts ?? 1,
      options.delay ?? 0,
      options.expire,
      options.lax ?? false,
      options.notes ?? {},
      options.parents ?? [],
      options.priority ?? 0,
      options.queue ?? 'default',
      task
    );

    return results.first!.id;
  }

  async _retryJob(db: Pg | Database, id: MinionJobId, retries: number, options: RetryOptions = {}): Promise<boolean> {
    const results = await db.rawQuery(
      `
        UPDATE minion_jobs SET attempts = COALESCE($1, attempts), delayed = (NOW() + (INTERVAL '1 millisecond' * $2)),
          expires =
            CASE WHEN $3::BIGINT IS NOT NULL THEN
              NOW() + (INTERVAL '1 millisecond' * $3::BIGINT)
            ELSE
              expires
            END,
          lax = COALESCE($4, lax), parents = COALESCE($5, parents), priority = COALESCE($6, priority),
          queue = COALESCE($7, queue), retried = NOW(), retries = retries + 1, state = 'inactive'
        WHERE id = $8 AND retries = $9
      `,
      options.attempts,
      options.delay ?? 0,
      options.expire,
      options.lax,
      options.parents,
      options.priority,
      options.queue,
      id,
      retries
    );

    return (results.count ?? 0) > 0;
  }

  async _setPaused(name: string, paused: boolean): Promise<boolean> {
    const results = await this.pg.query`UPDATE minion_schedules SET paused = ${paused} WHERE name = ${name}`;
    return (results.count ?? 0) > 0;
  }

  async _try(id: MinionWorkerId, options: DequeueOptions): Promise<DequeuedJob | null> {
    const jobId = options.id;
    const minPriority = options.minPriority;
    const queues = options.queues ?? ['default'];
    const tasks = options.tasks ?? Object.keys(this.minion.tasks);

    const results = await this.pg.query<DequeueResult>`
      WITH cte AS (
        SELECT id FROM minion_jobs AS j
        WHERE delayed <= NOW() AND id = COALESCE(${jobId}, id) AND (parents = '{}' OR NOT EXISTS (
          SELECT 1 FROM minion_jobs
          WHERE id = ANY (j.parents) AND (
            state = 'active' OR (state = 'failed' AND NOT j.lax)
            OR (state = 'inactive' AND (expires IS NULL OR expires > NOW()))
          )
        )) AND priority >= COALESCE(${minPriority}, priority) AND queue = ANY (${queues}) AND state = 'inactive'
          AND task = ANY (${tasks}) AND (expires IS NULL OR expires > NOW())
        ORDER BY priority DESC, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE minion_jobs
      SET started = NOW(), state = 'active', worker = ${id}
      WHERE id = (SELECT id FROM cte)
      RETURNING id, args, retries, task
    `;

    return results.first ?? null;
  }

  async _update(
    db: Pg | Database,
    state: 'finished' | 'failed',
    id: MinionJobId,
    retries: number,
    result?: any
  ): Promise<UpdateResult | null> {
    const jsonResult = JSON.stringify(result);
    const results = await db.query<UpdateResult>`
      UPDATE minion_jobs SET finished = NOW(), result = ${jsonResult}, state = ${state}
      WHERE id = ${id} AND retries = ${retries} AND state = 'active'
      RETURNING attempts, task
    `;
    return results.first ?? null;
  }
}

function removeTotal<T extends Array<{total?: number}>>(results: T): number {
  let total = 0;
  for (const result of results) {
    if (result.total !== undefined) total = result.total;
    delete result.total;
  }
  return total;
}
