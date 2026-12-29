import assert from 'node:assert/strict';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, loaded, skipUnlessOnline} from './lib/ui.js';

test('Minion admin UI - navigation', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_navigation');

  try {
    await t.test('Navbar shows live counts', async () => {
      await page.goto(url);
      assert.equal(await page.title(), 'Minion - Dashboard', 'dashboard is the start page');
      const nav = page.getByRole('navigation');
      await nav.getByRole('link', {name: 'Inactive 26'}).waitFor();
      assert.ok(await nav.getByRole('link', {name: 'Active 1'}).isVisible(), 'one active job');
      assert.ok(await nav.getByRole('link', {name: 'Finished 2'}).isVisible(), 'two finished jobs');
      assert.ok(await nav.getByRole('link', {name: 'Failed 1'}).isVisible(), 'one failed job');
      assert.ok(await nav.getByRole('link', {name: 'Locks 2'}).isVisible(), 'two named locks');
      assert.ok(
        await nav.getByRole('link', {name: 'Schedules 2'}).isVisible(),
        'two active schedules, paused ones excluded'
      );
      assert.ok(await nav.getByRole('link', {name: 'Workers 2'}).isVisible(), 'two workers');
    });

    await t.test('Navbar links lead to filtered pages', async () => {
      const nav = page.getByRole('navigation');
      await loaded(page, () => nav.getByRole('link', {name: /^Failed/}).click());
      assert.equal(await page.title(), 'Minion - Jobs', 'jobs page');
      assert.match(page.url(), /\/minion\/jobs\?state=failed$/, 'filtered by state');
      assert.equal(await page.locator('tbody tr:has(input[name=id])').count(), 1, 'one failed job');
      assert.equal(
        await nav.locator('.navbar-nav [aria-current=page]').innerText(),
        'Failed 1',
        'only the current state is active'
      );

      await loaded(page, () => nav.getByRole('link', {name: /^Locks/}).click());
      assert.equal(await page.title(), 'Minion - Locks', 'locks page');
      assert.equal(await nav.locator('.navbar-nav [aria-current=page]').innerText(), 'Locks 2', 'locks are active');
      await loaded(page, () => nav.getByRole('link', {name: /^Schedules/}).click());
      assert.equal(await page.title(), 'Minion - Schedules', 'schedules page');
      await loaded(page, () => nav.getByRole('link', {name: /^Workers/}).click());
      assert.equal(await page.title(), 'Minion - Workers', 'workers page');

      await page.locator('.navbar-brand').click();
      await page.waitForURL(/\/minion\/?$/);
      assert.equal(await page.title(), 'Minion - Dashboard', 'logo leads back to the dashboard');
      assert.equal(await nav.locator('.navbar-nav [aria-current=page]').count(), 0, 'nothing active on the dashboard');
    });

    await t.test('Footer', async () => {
      assert.match(
        await page.locator('footer').innerText(),
        /Minion \d+\.\d+\.\d+ with Pg backend/,
        'version and backend'
      );
    });

    await t.test('Stats polling pauses in hidden tabs', async () => {
      const polls = [];
      const poll = req => /\/api\/stats/.test(req.url()) && polls.push(req.url());
      const visibility = hidden =>
        page.evaluate(hidden => {
          Object.defineProperty(document, 'hidden', {configurable: true, value: hidden});
          document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);

      page.on('request', poll);
      await visibility(true);
      await page.waitForTimeout(500);
      polls.length = 0;
      await page.waitForTimeout(4000);
      assert.equal(polls.length, 0, 'no polling while hidden');

      await Promise.all([page.waitForRequest(/\/api\/stats/, {timeout: 1000}), visibility(false)]);
      page.off('request', poll);
    });

    await t.test('Back to site', async () => {
      const items = await page
        .locator('.navbar-nav')
        .last()
        .locator('> li')
        .evaluateAll(lis =>
          lis.map(li => li.innerText || li.querySelector('[role=switch]')?.getAttribute('aria-label'))
        );
      assert.deepEqual(items, ['Dark mode', 'Back to Site'], 'theme switch is left of the link');
      await page.getByRole('link', {name: 'Back to Site'}).click();
      assert.match(page.url(), /\/home$/, 'return_to route');
      assert.equal(await page.innerText('body'), 'Home', 'left the admin UI');
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
