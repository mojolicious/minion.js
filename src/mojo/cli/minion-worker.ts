import type {MojoApp} from '@mojojs/core';
import {parseArgs} from 'node:util';
import {isChild, performForWorker} from '../../child.ts';

const QUIT_TIMEOUT = 10000;

/**
 * Minion worker command.
 */
export default async function workerCommand(app: MojoApp, args: string[]): Promise<void> {
  const minion = app.models.minion;

  minion.addJobHook('job:before', (minion, job) => {
    minion.app.log.trace(`Performing job "${job.id}" with task "${job.task}"`);
  });

  if (isChild() === true) return await performForWorker(minion);

  const {values} = parseArgs({
    args: args.slice(1),
    options: {
      'command-interval': {type: 'string', short: 'C'},
      'dequeue-timeout': {type: 'string', short: 'D'},
      'dispatch-interval': {type: 'string'},
      fork: {type: 'boolean', default: true},
      'heartbeat-interval': {type: 'string', short: 'I'},
      jobs: {type: 'string', short: 'j'},
      'jobs-per-child': {type: 'string'},
      limit: {type: 'string', short: 'L', multiple: true},
      queue: {type: 'string', short: 'q', multiple: true},
      'repair-interval': {type: 'string', short: 'R'},
      spare: {type: 'string', short: 's'},
      'spare-min-priority': {type: 'string', short: 'S'}
    },
    allowNegative: true
  });

  // Intervals are in seconds on the command line
  const worker = minion.worker({fork: values.fork});
  const status = worker.status;
  if (values['command-interval'] !== undefined) status.commandInterval = toNumber(values['command-interval']) * 1000;
  if (values['dequeue-timeout'] !== undefined) status.dequeueTimeout = toNumber(values['dequeue-timeout']) * 1000;
  if (values['dispatch-interval'] !== undefined) {
    status.dispatchInterval = toNumber(values['dispatch-interval']) * 1000;
  }
  if (values['heartbeat-interval'] !== undefined) {
    status.heartbeatInterval = toNumber(values['heartbeat-interval']) * 1000;
  }
  if (values.jobs !== undefined) status.jobs = toNumber(values.jobs);
  if (values['jobs-per-child'] !== undefined) status.jobsPerChild = toNumber(values['jobs-per-child']);
  for (const limit of values.limit ?? []) {
    const match = limit.match(/^(\S+)=(\d+)$/);
    if (match === null) throw new Error(`Invalid limit "${limit}"`);
    status.limits[match[1]] = parseInt(match[2]);
  }
  if (values.queue !== undefined) status.queues = values.queue;
  if (values['repair-interval'] !== undefined) status.repairInterval = toNumber(values['repair-interval']) * 1000;
  if (values.spare !== undefined) status.spare = toNumber(values.spare);
  if (values['spare-min-priority'] !== undefined) status.spareMinPriority = toNumber(values['spare-min-priority']);

  await worker.start();

  await new Promise<void>(resolve => {
    const stop = () => resolve(worker.stop());
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    // Stop immediately without waiting for jobs to finish
    if (worker.fork === true) {
      process.on('SIGQUIT', () => {
        stop();
        worker._children.forEach(child => child.kill('SIGKILL'));

        // Results cannot be stored if the database is not available
        setTimeout(() => process.exit(1), QUIT_TIMEOUT).unref();
      });
    }
  });
}

workerCommand.description = 'Start Minion worker';
workerCommand.usage = `Usage: APPLICATION minion-worker [OPTIONS]

  node index.js minion-worker
  node index.js minion-worker -I15 -C 5 -R 3600 -j 10
  node index.js minion-worker -q important -q default
  node index.js minion-worker -L foo=2 -L bar=5
  node index.js minion-worker --jobs-per-child 100
  node index.js minion-worker --no-fork -j 100

Options:
  -C, --command-interval <seconds>     Worker remote control command interval,
                                       defaults to 10
  -D, --dequeue-timeout <seconds>      Maximum amount of time to wait for
                                       jobs, defaults to 5
      --dispatch-interval <seconds>    Schedule dispatch interval, defaults to
                                       30, 0 disables dispatching schedules
  -h, --help                           Show this summary of available options
  -I, --heartbeat-interval <seconds>   Heartbeat interval, defaults to 300
  -j, --jobs <number>                  Maximum number of jobs to perform
                                       concurrently (not including spare
                                       slots), defaults to 4
      --jobs-per-child <number>        Replace child processes after this many
                                       jobs, defaults to 0, which means they
                                       are used until the worker stops
  -L, --limit <name>=<number>          Limit number of jobs for a specific
                                       task
      --no-fork                        Perform all jobs concurrently in the
                                       worker process, instead of one child
                                       process for every job slot
  -q, --queue <name>                   One or more queues to get jobs from,
                                       defaults to "default"
  -R, --repair-interval <seconds>      Repair interval, up to half of this
                                       value can be subtracted randomly to
                                       make sure not all workers repair at the
                                       same time, defaults to 21600 (6 hours)
  -s, --spare <number>                 Number of spare slots to reserve for
                                       high priority jobs, defaults to 1
  -S, --spare-min-priority <number>    Minimum priority of jobs to use spare
                                       slots for, defaults to 1
`;

function toNumber(value: string): number {
  const number = Number(value);
  if (value.trim() === '' || Number.isNaN(number)) throw new Error(`Invalid number "${value}"`);
  return number;
}
