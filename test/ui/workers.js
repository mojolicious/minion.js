import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, loaded, skipUnlessOnline, total} from './lib/ui.js';

const rows = page => page.locator('tbody tr:has(td a)');

test('Minion admin UI - workers', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_workers');

  try {
    await t.test('List', async () => {
      await loaded(page, () => page.goto(`${url}/workers`));
      assert.equal(await page.title(), 'Minion - Workers', 'right title');
      assert.equal(await total(page), '2 workers', 'right total');
      assert.equal(await rows(page).count(), 2, 'two workers');

      const [idle, busy] = await rows(page).allInnerTexts();
      assert.match(
        idle,
        new RegExp(`^\\s*3\\s+${os.hostname()}\\s+\\d+\\s+a few seconds ago\\s+idle\\s*$`),
        'idle worker'
      );
      assert.match(busy, /^\s*2\s+\S+\s+\d+\s+a few seconds ago\s+Related\s+busy\s*$/, 'busy worker');
    });

    await t.test('Details', async () => {
      const details = page.locator('pre', {hasText: 'id: 2'});
      assert.equal(await details.isVisible(), false, 'details are collapsed');
      await rows(page).nth(1).getByRole('button', {name: 'Show details'}).click();
      await details.waitFor();
      assert.match(await details.innerText(), /^jobs:\n {2}- '4'$/m, 'right jobs');
      assert.match(await details.innerText(), /^host: /m, 'has host');
    });

    await t.test('Links', async () => {
      await loaded(page, () => rows(page).nth(1).getByRole('link', {name: '2', exact: true}).click());
      assert.match(page.url(), /workers\?id=2$/, 'id filter');
      assert.equal(await rows(page).count(), 1, 'one worker');

      await rows(page).getByRole('button', {name: 'Related'}).click();
      await loaded(page, () => page.getByRole('link', {name: 'Jobs'}).click());
      assert.equal(await page.title(), 'Minion - Jobs', 'jobs page');
      assert.match(page.url(), /jobs\?id=4$/, 'job of the worker');

      await loaded(page, () => page.goto(`${url}/workers?id=99`));
      assert.equal(await rows(page).count(), 0, 'no workers');
      assert.ok(await page.getByText('No workers found').isVisible(), 'empty state');
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
