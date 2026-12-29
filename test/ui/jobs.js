import assert from 'node:assert/strict';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, loaded, skipUnlessOnline, total} from './lib/ui.js';

const rows = page => page.locator('tbody tr:has(input[name=id])');
const row = (page, id) => rows(page).filter({has: page.getByRole('link', {name: String(id), exact: true})});
const ids = page => rows(page).evaluateAll(trs => trs.map(tr => Number(tr.cells[1].innerText)));
const position = async page => `${await total(page)}, page ${await page.locator('.page-item.active').innerText()}`;

test('Minion admin UI - jobs', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_jobs');

  try {
    await t.test('Newest jobs first, ten per page', async () => {
      await loaded(page, () => page.goto(`${url}/jobs`));
      assert.equal(await page.title(), 'Minion - Jobs', 'right title');
      assert.equal(await position(page), '30 jobs, page 1', 'right position');
      assert.deepEqual(await ids(page), [30, 29, 28, 27, 26, 25, 24, 23, 22, 21], 'right jobs');
    });

    await t.test('Pagination', async () => {
      await loaded(page, () => page.getByRole('link', {name: 'Next'}).click());
      assert.equal(await position(page), '30 jobs, page 2', 'second page');
      assert.deepEqual(await ids(page), [20, 19, 18, 17, 16, 15, 14, 13, 12, 11], 'right jobs');

      await loaded(page, () => page.getByRole('link', {name: 'Last'}).click());
      assert.equal(await position(page), '30 jobs, page 3', 'last page');
      assert.deepEqual(await ids(page), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], 'right jobs');

      await loaded(page, () => page.getByRole('link', {name: 'Previous'}).click());
      assert.equal(await position(page), '30 jobs, page 2', 'back to the second page');

      await loaded(page, () => page.getByRole('link', {name: 'First'}).click());
      assert.equal(await position(page), '30 jobs, page 1', 'back to the first page');
    });

    await t.test('Jobs per page', async () => {
      await loaded(page, () => page.getByLabel('Per page').selectOption('20'));
      assert.equal(await position(page), '30 jobs, page 1', 'twenty jobs');
      assert.equal(await rows(page).count(), 20, 'twenty rows');
      await loaded(page, () => page.getByLabel('Per page').selectOption('10'));
      assert.equal(await rows(page).count(), 10, 'back to ten rows');
    });

    await t.test('State, runtime and creation time', async () => {
      await loaded(page, () => page.goto(`${url}/jobs?limit=50`));
      assert.match(
        await row(page, 1).innerText(),
        /test\s+default\s+a few seconds ago.+finished\s+a few seconds/s,
        'finished'
      );
      assert.match(await row(page, 3).innerText(), /fail\s+default.+failed\s+a few seconds/s, 'failed');
      assert.match(await row(page, 4).innerText(), /test\s+important.+active\s+a few seconds/s, 'active');
      assert.match(await row(page, 5).innerText(), /inactive\s+an hour\s+delay/, 'delayed');
      assert.match(await row(page, 6).innerText(), /bulk\s+default.+inactive\s+waiting/s, 'waiting');
    });

    await t.test('Job details', async () => {
      const details = page.locator('pre', {hasText: 'Something went wrong'});
      assert.equal(await details.isVisible(), false, 'details are collapsed');
      const widths = () =>
        row(page, 3)
          .locator('td')
          .evaluateAll(tds => tds.map(td => td.offsetWidth));
      const before = await widths();
      await row(page, 3).getByRole('button', {name: 'Show details'}).click();
      await details.waitFor();
      assert.deepEqual(await widths(), before, 'the row does not move');
      const text = await details.innerText();
      assert.match(text, /^id: 3$/m, 'right id');
      assert.match(text, /^state: failed$/m, 'right state');
      assert.match(text, /^task: fail$/m, 'right task');
      assert.match(text, /^result:\n {2}message: Something went wrong$/m, 'right result');

      await row(page, 3).getByRole('button', {name: 'Hide details'}).click();
      await details.waitFor({state: 'detached'});
    });

    await t.test('Filters from table links', async () => {
      await loaded(page, () => row(page, 3).getByRole('link', {name: 'fail'}).click());
      assert.match(page.url(), /task=fail/, 'task filter');
      assert.deepEqual(await ids(page), [3], 'only the failed job');

      await loaded(page, () => page.goto(`${url}/jobs?limit=50`));
      await loaded(page, () => row(page, 4).getByRole('link', {name: 'important'}).click());
      assert.match(page.url(), /queue=important/, 'queue filter');
      assert.deepEqual(await ids(page), [4], 'only the job in the important queue');

      await loaded(page, () => row(page, 4).getByRole('link', {name: '4', exact: true}).click());
      assert.match(page.url(), /id=4/, 'id filter');
      assert.deepEqual(await ids(page), [4], 'only the job itself');
    });

    await t.test('Filters from the query', async () => {
      await loaded(page, () => page.goto(`${url}/jobs?note=stage`));
      assert.deepEqual(await ids(page), [1], 'note filter');
      await loaded(page, () => page.goto(`${url}/jobs?state=inactive&task=test`));
      assert.deepEqual(await ids(page), [5], 'combined filters');
      await loaded(page, () => page.goto(`${url}/jobs?id=1&id=3`));
      assert.deepEqual(await ids(page), [3, 1], 'multiple ids');
      await loaded(page, () => page.goto(`${url}/jobs?task=nope`));
      assert.equal(await rows(page).count(), 0, 'no jobs');
      assert.ok(await page.getByText('No jobs found').isVisible(), 'empty state');
    });

    await t.test('Filter bar', async () => {
      const filter = page.getByLabel('Filter jobs');
      const search = text => loaded(page, () => filter.fill(text).then(() => filter.press('Enter')));
      await loaded(page, () => page.goto(`${url}/jobs?state=failed&limit=20`));
      assert.equal(await filter.inputValue(), 'state=failed', 'current filter is shown');
      assert.equal(
        await page.locator('datalist option').evaluateAll(options => options.map(o => o.value).join(',')),
        'fail,test',
        'registered tasks are suggested'
      );

      await search('fail');
      assert.equal(new URL(page.url()).search, '?task=fail&limit=20', 'bare words are tasks, page size is kept');
      assert.deepEqual(await ids(page), [3], 'task filter');
      await search('test queue=important');
      assert.deepEqual(await ids(page), [4], 'task and queue');
      await search('note=stage state=finished');
      assert.deepEqual(await ids(page), [1], 'note and state');
      await search('id=1 id=3');
      assert.deepEqual(await ids(page), [3, 1], 'multiple ids');
      await search('id=abc');
      assert.ok(await page.getByText('No jobs found').isVisible(), 'invalid ids match nothing');
      await search('');
      assert.equal(await position(page), '30 jobs, page 1', 'all jobs again');
    });

    await t.test('Copy job details', async () => {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await loaded(page, () => page.goto(`${url}/jobs?id=3`));
      await row(page, 3).getByRole('button', {name: 'Show details'}).click();
      await page.getByRole('button', {name: 'Copy'}).click();
      await page.getByRole('button', {name: 'Copied'}).waitFor();
      const clipboard = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(clipboard, await page.locator('pre').innerText(), 'YAML is on the clipboard');
      assert.match(clipboard, /^task: fail$/m, 'right job');
    });

    await t.test('Related jobs and worker', async () => {
      await loaded(page, () => page.goto(`${url}/jobs?id=1`));
      assert.equal(await row(page, 3).count(), 0, 'filtered');
      await row(page, 1).getByRole('button', {name: 'Related'}).click();
      const children = page.getByRole('link', {name: 'Children'});
      await children.waitFor();
      const hit = await children.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      });
      assert.ok(hit, 'menu is not clipped by the table');
      await children.hover();
      assert.equal(await children.evaluate(el => getComputedStyle(el).textDecorationLine), 'none', 'no underline');
      await loaded(page, () => children.click());
      assert.deepEqual(await ids(page), [2], 'child job');

      await row(page, 2).getByRole('button', {name: 'Related'}).click();
      await loaded(page, () => page.getByRole('link', {name: 'Parents'}).click());
      assert.deepEqual(await ids(page), [1], 'parent job');

      await loaded(page, () => page.goto(`${url}/jobs?id=4`));
      await row(page, 4).getByRole('button', {name: 'Related'}).click();
      await loaded(page, () => page.getByRole('link', {name: 'Worker', exact: true}).click());
      assert.equal(await page.title(), 'Minion - Workers', 'workers page');
      assert.match(page.url(), /workers\?id=\d+/, 'filtered by worker');
      assert.match(await page.locator('tbody tr').first().innerText(), /busy/, 'the busy worker');

      await loaded(page, () => page.goto(`${url}/jobs?id=6`));
      assert.equal(await row(page, 6).getByRole('button', {name: 'Related'}).count(), 0, 'nothing related');
    });

    await t.test('Outdated requests are cancelled', async () => {
      const slow = /\/api\/jobs\?task=fail/;
      await page.route(slow, async route => {
        await new Promise(resolve => setTimeout(resolve, 1000));
        await route.continue().catch(() => {});
      });
      const filter = page.getByLabel('Filter jobs');
      await loaded(page, () => page.goto(`${url}/jobs`));
      await filter.fill('fail');
      await filter.press('Enter');
      const cancelled = page.waitForEvent('requestfailed', req => slow.test(req.url()));
      await loaded(page, () => filter.fill('test queue=important').then(() => filter.press('Enter')));
      assert.match((await cancelled).failure().errorText, /ABORTED/, 'outdated request is aborted');
      assert.deepEqual(await ids(page), [4], 'latest filter wins');
      await page.unroute(slow);
    });

    await t.test('Times update and show the exact time', async () => {
      const other = await page.context().newPage();
      await other.clock.install();
      await loaded(other, () => other.goto(`${url}/jobs?id=1`));
      const created = row(other, 1).locator('time');
      assert.equal(await created.innerText(), 'a few seconds ago', 'relative time');
      assert.match(await created.getAttribute('title'), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, 'exact time on hover');
      assert.match(await created.getAttribute('datetime'), /^\d{4}-\d\d-\d\dT/, 'machine readable');

      await other.clock.fastForward('05:00');
      assert.equal(await created.innerText(), '5 minutes ago', 'updates as time passes');
      await other.close();
    });

    await t.test('Failed requests', async () => {
      const broken = /\/api\/jobs\?task=broken/;
      await page.route(broken, route => route.fulfill({status: 500, body: 'Internal Server Error'}));
      await loaded(page, () => page.goto(`${url}/jobs?task=broken`));
      assert.equal(await page.getByRole('status').last().innerText(), "Couldn't load jobs.", 'danger toast');
      assert.equal(await page.locator('table[aria-busy=true]').count(), 0, 'not stuck loading');
      await page.unroute(broken);

      // The browser logs the failed request
      errorLogs.splice(0, errorLogs.length, ...errorLogs.filter(message => !/status of 500/.test(message)));
    });

    await t.test('No copy button without clipboard', async () => {
      const other = await page.context().newPage();
      await other.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {value: undefined}));
      await loaded(other, () => other.goto(`${url}/jobs?id=3`));
      await other.getByRole('button', {name: 'Show details'}).click();
      await other.locator('pre').waitFor();
      assert.equal(await other.getByRole('button', {name: 'Copy'}).count(), 0, 'copy button is hidden');
      await other.close();
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
