import assert from 'node:assert/strict';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, loaded, skipUnlessOnline, total} from './lib/ui.js';

const rows = page => page.locator('tbody tr:has(input[name=name])');
const row = (page, name) => page.locator(`tbody tr:has(input[name=name][value="${name}"])`);
const names = page => rows(page).evaluateAll(trs => trs.map(tr => tr.cells[2].innerText));
const toast = page => page.getByRole('status').last();

test('Minion admin UI - locks', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_locks');

  try {
    await t.test('List', async () => {
      await loaded(page, () => page.goto(`${url}/locks`));
      assert.equal(await page.title(), 'Minion - Locks', 'right title');
      assert.equal(await total(page), '2 locks', 'right total');
      assert.deepEqual(await names(page), ['cache_rebuild', 'nightly_import'], 'newest first');
      assert.match(
        await row(page, 'nightly_import').innerText(),
        /^\s*1\s+nightly_import\s+in an hour\s*$/,
        'id and expiry'
      );
    });

    await t.test('Filter', async () => {
      await loaded(page, () => row(page, 'nightly_import').getByRole('link', {name: 'nightly_import'}).click());
      assert.match(page.url(), /locks\?name=nightly_import$/, 'name filter');
      assert.deepEqual(await names(page), ['nightly_import'], 'only one lock');

      await loaded(page, () => page.goto(`${url}/locks?name=nope`));
      assert.equal(await rows(page).count(), 0, 'no locks');
      assert.ok(await page.getByText('No locks found').isVisible(), 'empty state');

      const filter = page.getByLabel('Filter locks');
      assert.equal(await filter.inputValue(), 'name=nope', 'current filter is shown');
      await loaded(page, () => filter.fill('cache_rebuild nightly_import').then(() => filter.press('Enter')));
      assert.match(page.url(), /locks\?name=cache_rebuild&name=nightly_import$/, 'bare words are names');
      assert.deepEqual(await names(page), ['cache_rebuild', 'nightly_import'], 'both locks');
    });

    await t.test('Unlock', async () => {
      await loaded(page, () => page.goto(`${url}/locks`));
      await row(page, 'cache_rebuild').locator('input').check();
      await loaded(page, () => page.getByRole('button', {name: 'Unlock'}).click());
      assert.equal(await toast(page).innerText(), 'All selected named locks released.', 'success notification');
      assert.deepEqual(await names(page), ['nightly_import'], 'one lock left');
      await page.getByRole('navigation').getByRole('link', {name: 'Locks 1'}).waitFor();

      await page.locator('thead input[type=checkbox]').check();
      await loaded(page, () => page.getByRole('button', {name: 'Unlock'}).click());
      assert.equal(await toast(page).innerText(), 'All selected named locks released.', 'success notification');
      assert.ok(await page.getByText('No locks found').isVisible(), 'all gone');
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
