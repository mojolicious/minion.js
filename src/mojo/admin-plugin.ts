import type {
  ListJobsOptions,
  ListLocksOptions,
  ListSchedulesOptions,
  ListWorkersOptions,
  MinionStates
} from '../types.ts';
import type {MojoApp, MojoContext, MojoRoute} from '@mojojs/core';
import crypto from 'node:crypto';
import {version} from '../minion.ts';
import Path from '@mojojs/path';

type Params = Awaited<ReturnType<MojoContext['params']>>;

const JOB_ACTIONS = ['remove', 'retry', 'sig_int', 'sig_term', 'sig_usr1', 'sig_usr2', 'stop'];
const SCHEDULE_ACTIONS = ['pause', 'resume', 'remove'];
const STATES = ['active', 'failed', 'finished', 'inactive'];

export function minionAdminPlugin(app: MojoApp, options: {returnTo?: string; route?: MojoRoute}): void {
  // Config
  const prefix = options.route ?? app.router.any('/minion');
  prefix.to({minionReturnTo: options.returnTo ?? '/'});

  // Static files
  app.static.publicPaths.push(Path.currentFile().dirname().dirname().sibling('vendor', 'public').toString());

  // Templates
  app.renderer.viewPaths.push(Path.currentFile().dirname().dirname().sibling('vendor', 'views').toString());

  // Single page app
  const dashboard = prefix.get('/', spa).name('minion_dashboard');
  prefix.get('/jobs', spa).name('minion_jobs');
  prefix.get('/locks', spa).name('minion_locks');
  prefix.get('/schedules', spa).name('minion_schedules');
  prefix.get('/workers', spa).name('minion_workers');

  // Base path for this instance (route names are not unique if the plugin is used more than once)
  prefix.to({minionDashboard: dashboard});

  // API
  const api = prefix.any('/api');
  api.get('/history', history).name('minion_history');
  api.get('/jobs', listJobs).name('minion_list_jobs');
  api.patch('/jobs', manageJobs).name('minion_manage_jobs');
  api.get('/locks', listLocks).name('minion_list_locks');
  api.delete('/locks', unlock).name('minion_unlock');
  api.get('/schedules', listSchedules).name('minion_list_schedules');
  api.patch('/schedules', manageSchedules).name('minion_manage_schedules');
  api.get('/stats', stats).name('minion_stats');
  api.get('/workers', listWorkers).name('minion_list_workers');
}

async function spa(ctx: MojoContext): Promise<void> {
  const minion = ctx.models.minion;
  const config = {
    backend: minion.backend.name,
    base: ctx.urlFor(ctx.stash.minionDashboard.render()),
    csrfToken: await csrfToken(ctx),
    missingAfter: minion.missingAfter / 1000,
    returnTo: ctx.urlFor(ctx.stash.minionReturnTo),
    tasks: Object.keys(minion.tasks).sort(),
    version
  };
  const theme = ctx.req.getCookie('minion_theme') === 'dark' ? 'dark' : 'light';
  await ctx.render({view: 'minion/app'}, {config, theme});
}

async function csrfToken(ctx: MojoContext): Promise<string> {
  const session = await ctx.session();
  if (typeof session.minionCsrfToken !== 'string') session.minionCsrfToken = crypto.randomBytes(20).toString('hex');
  return session.minionCsrfToken;
}

async function csrfValid(ctx: MojoContext, params: Params): Promise<boolean> {
  const session = await ctx.session();
  const expected = Buffer.from(String(session.minionCsrfToken ?? ''));
  const got = Buffer.from(params.get('csrf_token') ?? '');
  return expected.length > 0 && expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

async function history(ctx: MojoContext): Promise<void> {
  await ctx.render({json: await ctx.models.minion.history()});
}

async function listJobs(ctx: MojoContext): Promise<any> {
  const params = await ctx.params({notEmpty: true});
  const {limit, offset} = page(params);

  // Invalid ids cannot match any jobs
  const ids = numbers(params.getAll('id'));
  if (ids === null) return await ctx.render({json: {jobs: [], total: 0, limit, offset}});

  const options: ListJobsOptions = {};
  if (ids.length > 0) options.ids = ids;
  if (params.has('note') === true) options.notes = params.getAll('note');
  if (params.has('queue') === true) options.queues = params.getAll('queue');
  const states = params.getAll('state');
  if (states.length > 0 && states.every(state => STATES.includes(state))) options.states = states as MinionStates[];
  if (params.has('task') === true) options.tasks = params.getAll('task');

  const results = await ctx.models.minion.backend.listJobs(offset, limit, options);
  await ctx.render({json: {...results, limit, offset}});
}

async function listLocks(ctx: MojoContext): Promise<void> {
  const params = await ctx.params({notEmpty: true});
  const {limit, offset} = page(params);

  const options: ListLocksOptions = {};
  if (params.has('name') === true) options.names = params.getAll('name');

  const results = await ctx.models.minion.backend.listLocks(offset, limit, options);
  await ctx.render({json: {...results, limit, offset}});
}

async function listSchedules(ctx: MojoContext): Promise<void> {
  const params = await ctx.params({notEmpty: true});
  const {limit, offset} = page(params);

  const options: ListSchedulesOptions = {};
  if (params.has('name') === true) options.names = params.getAll('name');

  const results = await ctx.models.minion.backend.listSchedules(offset, limit, options);
  await ctx.render({json: {...results, limit, offset}});
}

async function listWorkers(ctx: MojoContext): Promise<any> {
  const params = await ctx.params({notEmpty: true});
  const {limit, offset} = page(params);

  // Invalid ids cannot match any workers
  const ids = numbers(params.getAll('id'));
  if (ids === null) return await ctx.render({json: {workers: [], total: 0, limit, offset}});

  const options: ListWorkersOptions = {};
  if (ids.length > 0) options.ids = ids;

  const results = await ctx.models.minion.backend.listWorkers(offset, limit, options);
  await ctx.render({json: {...results, limit, offset}});
}

async function manageJobs(ctx: MojoContext): Promise<void> {
  const params = await ctx.params({notEmpty: true});
  const ids = numbers(params.getAll('id'));
  const action = params.get('do') ?? '';
  if ((await csrfValid(ctx, params)) === false || ids === null || ids.length === 0 || !JOB_ACTIONS.includes(action)) {
    return await notify(ctx, 'danger', 'Invalid request.', 400);
  }

  const minion = ctx.models.minion;
  if (action === 'retry') {
    let fail = 0;
    for (const id of ids) {
      const job = await minion.job(id);
      if (job === null || (await job.retry()) === false) fail++;
    }
    return fail > 0
      ? await notify(ctx, 'danger', "Couldn't retry all jobs.")
      : await notify(ctx, 'success', 'All selected jobs retried.');
  }

  if (action === 'remove') {
    let fail = 0;
    for (const id of ids) {
      const job = await minion.job(id);
      if (job === null || (await job.remove()) === false) fail++;
    }
    if (fail > 0) return await notify(ctx, 'danger', "Couldn't remove all jobs.");
    ctx.log.debug(`Jobs removed by user "${ctx.req.remoteAddress}": ${ids.join(', ')}`);
    return await notify(ctx, 'success', 'All selected jobs removed.');
  }

  if (action === 'stop') {
    for (const id of ids) {
      await minion.broadcast('stop', [id]);
    }
    return await notify(ctx, 'info', 'Trying to stop all selected jobs.');
  }

  const signal = action.replace(/^sig_/, '').toUpperCase();
  for (const id of ids) {
    await minion.broadcast('kill', [signal, id]);
  }
  await notify(ctx, 'info', `Trying to send ${signal} signal to all selected jobs.`);
}

async function manageSchedules(ctx: MojoContext): Promise<void> {
  const params = await ctx.params({notEmpty: true});
  const names = params.getAll('name');
  const action = params.get('do') ?? '';
  if ((await csrfValid(ctx, params)) === false || names.length === 0 || !SCHEDULE_ACTIONS.includes(action)) {
    return await notify(ctx, 'danger', 'Invalid request.', 400);
  }

  const minion = ctx.models.minion;
  let fail = 0;
  for (const name of names) {
    const ok =
      action === 'pause'
        ? await minion.pauseSchedule(name)
        : action === 'resume'
          ? await minion.resumeSchedule(name)
          : await minion.unschedule(name);
    if (ok === false) fail++;
  }

  const verb = action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'removed';
  return fail > 0
    ? await notify(ctx, 'danger', `Couldn't ${action} all schedules.`)
    : await notify(ctx, 'success', `All selected schedules ${verb}.`);
}

async function notify(ctx: MojoContext, type: string, message: string, status = 200): Promise<void> {
  await ctx.render({json: {type, message}, status});
}

// Integers only, null if any value is invalid
function numbers(values: string[]): number[] | null {
  if (values.some(value => /^-?\d+$/.test(value) === false)) return null;
  return values.map(value => parseInt(value));
}

// Invalid values fall back to the defaults
function page(params: Params): {limit: number; offset: number} {
  const [limit] = numbers([params.get('limit') ?? '']) ?? [10];
  const [offset] = numbers([params.get('offset') ?? '']) ?? [0];
  return {limit: limit >= 1 ? limit : 10, offset: offset >= 0 ? offset : 0};
}

async function stats(ctx: MojoContext): Promise<void> {
  await ctx.render({json: await ctx.models.minion.stats()});
}

async function unlock(ctx: MojoContext): Promise<void> {
  const params = await ctx.params({notEmpty: true});
  const names = params.getAll('name');
  if ((await csrfValid(ctx, params)) === false || names.length === 0) {
    return await notify(ctx, 'danger', 'Invalid request.', 400);
  }

  for (const name of names) {
    await ctx.models.minion.unlock(name);
  }
  await notify(ctx, 'success', 'All selected named locks released.');
}
