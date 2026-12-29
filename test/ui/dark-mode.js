import assert from 'node:assert/strict';
import test from 'node:test';
import {assertNoConsoleErrors, launchUi, skipUnlessOnline} from './lib/ui.js';

const themeOf = page => page.getAttribute('html', 'data-bs-theme');
const background = (page, selector) =>
  page.evaluate(s => getComputedStyle(document.querySelector(s)).backgroundColor, selector);
const toggle = page => page.getByRole('switch', {name: 'Dark mode'});
const cookie = async page => (await page.context().cookies()).find(c => c.name === 'minion_theme');

// Color of the first fully opaque pixel, which is part of the lettering
const logoInk = page =>
  page.locator('.minion-brand img').evaluate(async img => {
    await img.decode();
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [img.naturalWidth, img.naturalHeight];
    const context = canvas.getContext('2d');
    context.drawImage(img, 0, 0);
    const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 255) return `rgb(${data[i]}, ${data[i + 1]}, ${data[i + 2]})`;
    }
    return null;
  });
const logoFilter = page => page.locator('.minion-brand img').evaluate(img => getComputedStyle(img).filter);

// Buttons in the list header blend in with the select next to them
const sameBorders = page =>
  page.evaluate(() => {
    const border = selector => getComputedStyle(document.querySelector(selector)).borderTopColor;
    return border('.minion-list-actions .btn') === border('.minion-list-control .form-select');
  });

test('Minion admin UI - dark mode', skipUnlessOnline, async t => {
  const {page, url, errorLogs, teardown} = await launchUi('minion_ui_dark_mode');

  try {
    await t.test('Light by default', async () => {
      await page.goto(url);
      assert.equal(await themeOf(page), 'light', 'the server renders light');
      assert.equal(await background(page, 'body'), 'rgb(255, 255, 255)', 'white page');
      assert.equal(await toggle(page).getAttribute('aria-checked'), 'false', 'switch is off');
      assert.equal(await toggle(page).getAttribute('title'), 'Switch to dark mode', 'and says where it goes');
      assert.ok(!(await cookie(page)), 'no cookie until the user picks a theme');
      assert.equal(await logoInk(page), 'rgb(0, 0, 0)', 'black logo');
    });

    await t.test('Switch to dark', async () => {
      await toggle(page).click();
      assert.equal(await themeOf(page), 'dark', 'attribute flips');
      assert.equal(await background(page, 'body'), 'rgb(13, 17, 23)', 'page repaints dark');
      assert.equal(await background(page, 'nav.navbar'), 'rgb(1, 4, 9)', 'navbar recedes below the page');
      assert.equal(await toggle(page).getAttribute('aria-checked'), 'true', 'switch is on');
      assert.equal(await toggle(page).getAttribute('title'), 'Switch to light mode', 'with the way back');
      assert.equal(await logoInk(page), 'rgb(255, 255, 255)', 'white logo');
      assert.equal(await logoFilter(page), 'none', 'a real image, not a filter');

      const {value, path} = await cookie(page);
      assert.equal(value, 'dark', 'choice is stored');
      assert.equal(path, '/', 'for the whole site');
    });

    await t.test('Choice survives a reload', async () => {
      await page.goto(`${url}/jobs`);
      assert.equal(await themeOf(page), 'dark', 'the server renders dark, no flash of light');
      assert.equal(await background(page, 'body'), 'rgb(13, 17, 23)', 'still dark');
      assert.equal(await toggle(page).getAttribute('aria-checked'), 'true', 'switch is still on');
      assert.equal(await logoInk(page), 'rgb(255, 255, 255)', 'white logo right away');
      await page.locator('.minion-list-actions .btn').first().waitFor();
      assert.ok(await sameBorders(page), 'buttons match the controls next to them');
    });

    await t.test('Switch back to light', async () => {
      await toggle(page).click();
      assert.equal(await themeOf(page), 'light', 'back to light');
      assert.equal(await background(page, 'body'), 'rgb(255, 255, 255)', 'white again');
      assert.equal(await logoInk(page), 'rgb(0, 0, 0)', 'black logo again');
      await page.reload();
      assert.equal(await themeOf(page), 'light', 'and it sticks');
      await page.locator('.minion-list-actions .btn').first().waitFor();
      assert.ok(await sameBorders(page), 'buttons match the controls next to them');
      assert.equal((await cookie(page)).value, 'light', 'cookie updated');
    });

    assertNoConsoleErrors(t, errorLogs);
  } finally {
    await teardown();
  }
});
