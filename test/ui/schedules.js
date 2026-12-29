import assert from 'node:assert/strict';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, loaded, skipUnlessOnline, total} from './lib/ui.js';

const rows = page => page.locator('tbody tr:has(input[name=name])');
const row = (page, name) => page.locator(`tbody tr:has(input[name=name][value="${name}"])`);
const names = page => rows(page).evaluateAll(trs => trs.map(tr => tr.cells[2].innerText));
const toast = page => page.getByRole('status').last();

test('Minion admin UI - schedules', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_schedules');

  try {
    await t.test('List', async () => {
      await loaded(page, () => page.goto(`${url}/schedules`));
      assert.equal(await page.title(), 'Minion - Schedules', 'right title');
      assert.equal(await total(page), '3 schedules', 'right total');
      assert.deepEqual(await names(page), ['weekly_report', 'hourly_sync', 'daily_cleanup'], 'newest first');

      assert.match(
        await row(page, 'daily_cleanup').innerText(),
        /test\s+0 4 \* \* \*\s+default/,
        'task, cron and queue'
      );
      assert.match(await row(page, 'hourly_sync').innerText(), /test\s+0 \* \* \* \*\s+important/, 'custom queue');
      assert.match(
        await row(page, 'daily_cleanup').innerText(),
        /a day ago\s+in (\d+ hours|an hour)/,
        'last and next run'
      );
      assert.match(await row(page, 'hourly_sync').innerText(), /never\s+in /, 'never ran');
      assert.match(await row(page, 'daily_cleanup').innerText(), /active/, 'active');
      assert.match(await row(page, 'weekly_report').innerText(), /paused/, 'paused');
    });

    await t.test('Details', async () => {
      const details = page.locator('pre', {hasText: 'name: daily_cleanup'});
      assert.equal(await details.isVisible(), false, 'details are collapsed');
      await row(page, 'daily_cleanup').getByRole('button', {name: 'Show details'}).click();
      await details.waitFor();
      assert.match(await details.innerText(), /^cron: 0 4 \* \* \*$/m, 'right cron');
      assert.match(await details.innerText(), /^last_job: 1$/m, 'right last job');
    });

    await t.test('Links', async () => {
      await loaded(page, () => row(page, 'daily_cleanup').getByRole('link', {name: 'daily_cleanup'}).click());
      assert.match(page.url(), /name=daily_cleanup/, 'name filter');
      assert.deepEqual(await names(page), ['daily_cleanup'], 'only one schedule');

      await loaded(page, () => row(page, 'daily_cleanup').getByRole('link', {name: 'a day ago'}).click());
      assert.equal(await page.title(), 'Minion - Jobs', 'jobs page');
      assert.match(page.url(), /jobs\?id=1$/, 'last job');

      await loaded(page, () => page.goto(`${url}/schedules`));
      await loaded(page, () => row(page, 'hourly_sync').getByRole('link', {name: 'important'}).click());
      assert.match(page.url(), /jobs\?queue=important$/, 'queue filter');

      await loaded(page, () => page.goto(`${url}/schedules?name=nope`));
      assert.equal(await rows(page).count(), 0, 'no schedules');
      assert.ok(await page.getByText('No schedules found').isVisible(), 'empty state');
    });

    await t.test('Pause and resume', async () => {
      await loaded(page, () => page.goto(`${url}/schedules`));
      await row(page, 'daily_cleanup').locator('input').check();
      await loaded(page, () => page.getByRole('button', {name: 'Pause'}).click());
      assert.equal(await toast(page).innerText(), 'All selected schedules paused.', 'success notification');
      assert.match(page.url(), /\?name=daily_cleanup$/, 'paused schedule is shown');
      assert.match(await row(page, 'daily_cleanup').innerText(), /paused/, 'paused');
      await page.getByRole('navigation').getByRole('link', {name: 'Schedules 1'}).waitFor();

      await row(page, 'daily_cleanup').locator('input').check();
      await loaded(page, () => page.getByRole('button', {name: 'Resume'}).click());
      assert.equal(await toast(page).innerText(), 'All selected schedules resumed.', 'success notification');
      assert.match(await row(page, 'daily_cleanup').innerText(), /active/, 'active again');
    });

    await t.test('Remove', async () => {
      await loaded(page, () => page.goto(`${url}/schedules`));
      await page.locator('thead input[type=checkbox]').check();
      assert.equal(await page.locator('input[name=name]:checked').count(), 3, 'all schedules selected');
      await loaded(page, () => page.getByRole('button', {name: 'Remove'}).click());
      assert.equal(await toast(page).innerText(), 'All selected schedules removed.', 'success notification');
      await loaded(page, () => page.goto(`${url}/schedules`));
      assert.ok(await page.getByText('No schedules found').isVisible(), 'all gone');
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
