
# Changelog

This package strictly follows [Semantic Versioning](https://semver.org).

## v4.0.1 (unreleased)

## v4.0.0 (2026-12-29)

### Breaking Changes

  * Removed support for Node.js versions older than 22.19.
  * Now requires version 6 of `@mojojs/core` and version 3 of `@mojojs/pg`. To upgrade, use those versions in your
    application as well, especially if you pass a `Pg` object to `Minion` or use `minion.backend.pg`.
  * The ids in `parents` and `children` of jobs, and `jobs` of workers, are now numbers instead of strings. The same goes
    for `uptime` in stats and `epoch` in the history. This also affects the JSON API of the admin ui.
  * `job.info()` and `worker.info()` now return `null` instead of `undefined` if the job or worker does not exist.
  * The TypeScript types of `expires`, `finished`, `retried`, `started` and `worker` in job information now include
    `null`, for jobs without these values.
  * The `minion-worker` command now performs jobs in child processes, one for every job and spare slot in use. Use the
    new `--no-fork` option to perform all jobs in the worker process again, especially if you rely on high concurrency
    or on state shared between jobs.

### Features

  * Added running tasks and longest running jobs to the admin ui dashboard, replacing the worker rack.
  * Improved the admin ui dashboard with a glass design and a digital clock for the next schedule countdown.
  * Added recently finished jobs and an activity glint to the running tasks and longest running jobs on the admin ui
    dashboard.
  * Added `--tasks` and `--unlock` options to the `minion-job` command.
  * Added lock ids to the output of `minion-job --locks`.
  * Added child processes to the `minion-worker` command, so jobs that block the event loop or crash no longer affect
    the worker and other jobs.
  * Added `fork` option to `minion.worker()`, to use child processes in your own scripts.
  * Added `signal` option to `worker.dequeue()`, to interrupt waiting for a job.
  * Added `jobsPerChild` status option to workers and `--jobs-per-child` option to the `minion-worker` command, to
    replace child processes after a number of jobs.
  * Added `stop` and `kill` remote control commands for jobs performed in child processes, which are also used by the
    admin ui.
  * Added support for the `QUIT` signal to the `minion-worker` command, to stop immediately.

### Bug Fixes

  * Fixed jobs that ended just as another one started staying in the running tasks and longest running jobs on the
    admin ui dashboard.
  * Fixed `dispatchSchedules` in `PgBackend` to scope its advisory lock to the current schema, so Minion instances in
    different schemas of the same database no longer block each other.
  * Fixed the `minion-worker` command to also stop gracefully when it receives a `TERM` signal.
  * Fixed the `minion-worker` command to wait for the worker to stop before `app:stop` hooks run.
  * Fixed workers blocking the event loop while waiting for the last jobs to finish before stopping.
  * Fixed workers waiting for up to `dequeueTimeout` milliseconds before using free job slots again, after all of them
    have been in use or a task limit has been reached.
  * Fixed workers taking up to `dequeueTimeout` milliseconds to stop.
  * Fixed workers not sending heartbeats while all job slots are in use, which could result in jobs being performed more
    than once.
  * Fixed workers that have been paused with the `jobs` and `spare` remote control commands not resuming.
  * Fixed workers no longer performing jobs after a database error.
  * Fixed workers stopping before the results of the last jobs have been stored.
  * Fixed database errors while storing job results crashing the process, storing them is now attempted repeatedly until
    the database is available again.
  * Fixed jobs staying active forever if the database connection was lost while a worker was dequeuing them.
  * Fixed remaining attempts getting lost if a worker was interrupted while a job transitioned to the `failed` state.
  * Fixed worker ids starting over after a PostgreSQL 15+ server crash, which could result in multiple workers sharing
    the same id. Requires `minion.update()` to be called once, which `minionPlugin` does automatically by default.
  * Fixed `minion.reset()` assigning the ids of workers that are still running again.
  * Fixed workers blocking the event loop after being stopped and started again.
  * Fixed workers not sending heartbeats for a while after the system clock has been adjusted.
  * Fixed failed repairs preventing workers from performing jobs.
  * Fixed failed remote control commands preventing the ones after them from being processed.
  * Fixed jobs enqueued right before a worker started waiting for notifications not being performed right away.

## v3.0.0 (2026-11-04)

### Breaking Changes

  * The admin ui is now a single page app built with Vue.js, all old views and bundled static files have been removed.
  * Moved the `stats` and `history` endpoints of the admin ui to `/minion/api/stats` and `/minion/api/history`.
  * Actions in the admin ui now require a CSRF token, which is stored in the session.

### Features

  * Redesigned the admin ui, with dark mode, a job slot utilization gauge, a worker rack and a next schedule countdown
    on the dashboard.
  * Added JSON API for jobs, locks, schedules and workers to the admin ui.
  * Improved the admin ui to allow filtering jobs by tasks not registered in the current process.
  * Improved `history`, `listJobs`, `listWorkers`, `lock`, `repair` and `stats` performance of `PgBackend`.
  * Improved `repair` to also remove expired locks.
  * Added task name argument to `minion.backoff()`, allowing for different retry delays per task.

## v2.0.1 (2026-10-24)

### Bug Fixes

  * Fixed a race condition in tests where jobs enqueued by other tests running in parallel could wake up a waiting
    `dequeue` early.

## v2.0.0 (2026-10-24)

### Breaking Changes

  * Removed support for Node.js versions older than 22.18.
  * Updated `@mojojs/core` to version 2.0.
  * Updated `@mojojs/pg` to version 2.0.
  * Replaced `nopt` with `util.parseArgs` for the `minion-job` and `minion-worker` commands, option abbreviations like
    `--worker` for `--workers` are no longer supported, and unknown options as well as invalid numbers are now an error.
  * Updated `js-yaml` to version 5.0.
  * Removed `nopt` dependency.
  * PostgreSQL 13 or later is now required.
  * The interval options of the `minion-worker` command now use seconds as documented, instead of milliseconds.
  * `minion.backoff()` now returns milliseconds instead of seconds.
  * Third party backends need to implement the new `dispatchSchedules`, `listSchedules`, `pauseSchedule`,
    `resumeSchedule`, `schedule` and `unschedule` methods, and support the `tasks` option of `dequeue`.

### Features

  * Added support for cron style recurring jobs with `dispatchSchedules`, `listSchedules`, `pauseSchedule`,
    `resumeSchedule`, `schedule` and `unschedule` methods to `Minion` and `PgBackend`.
  * Added schedules page to the admin ui.
  * Added `schedules` and `inactive_schedules` fields to stats.
  * Added `dispatchInterval` status option to `Worker`.
  * Added `minion-schedule` command for managing schedules from the command line.
  * Added `--dispatch-interval` option to the `minion-worker` command.
  * Added support for task limits with the `limits` status option to `Worker` and the `tasks` option to `dequeue`.
  * Added `-L` option to the `minion-worker` command.
  * Added `spare` remote control command, this allows workers to be paused again by combining `jobs` and `spare`.
  * Added `util` export with `desiredTasks`, `nextCronTime` and `parseCron` functions.
  * Added `id` field to `listLocks` method in `PgBackend`.
  * Improved admin ui to allow filtering jobs by tasks not registered in the current process.
  * Improved admin ui to log whenever a job gets removed.

### Bug Fixes

  * Fixed a bug where finished jobs were removed by `minion.repair()` 1000 times later than configured with
    `removeAfter`.
  * Fixed a bug where jobs were automatically retried after a few milliseconds instead of seconds.
  * Fixed a problem where remote control commands would not immediately update the worker status.
  * Fixed a bug where the `repairInterval` of workers was not randomized when customized.
  * Fixed a bug where the `jobs` remote control command accepted invalid values like negative numbers.

## v1.0.0 (2024-08-23)

First major release.
