
# Changelog

This package strictly follows [Semantic Versioning](https://semver.org).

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

### Features

  * Added running tasks and longest running jobs to the admin ui dashboard, replacing the worker rack.
  * Improved the admin ui dashboard with a glass design and a digital clock for the next schedule countdown.
  * Added recently finished jobs and an activity glint to the running tasks and longest running jobs on the admin ui
    dashboard.
  * Added `--tasks` and `--unlock` options to the `minion-job` command.
  * Added lock ids to the output of `minion-job --locks`.

### Bug Fixes

  * Fixed jobs that ended just as another one started staying in the running tasks and longest running jobs on the
    admin ui dashboard.

  * Fixed `dispatchSchedules` in `PgBackend` to scope its advisory lock to the current schema, so Minion instances in
    different schemas of the same database no longer block each other.

  * Fixed the `minion-worker` command to also stop gracefully when it receives a `TERM` signal.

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
