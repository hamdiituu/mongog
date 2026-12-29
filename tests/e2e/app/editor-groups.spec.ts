import { expect, test } from '../fixtures/mongog-test.js';
import { setQueryEditorValue } from '../helpers/ui.js';

test('pointer insertion, escape, split, resize, restore and collapse keep one editor', async ({ mongog }) => {
  let { page } = await mongog.launch();
  await page.getByTitle('New query tab').click();
  const query = page.locator('[data-tab-kind=query]');
  const surface = page.locator('[data-group-surface]');
  const welcome = page.locator('[data-tab-kind=welcome]');
  const strip = page.getByTestId('workspace-tab-scroll');
  // Keys typed before Monaco has loaded go nowhere.
  await expect(page.getByTestId('query-editor').locator('.view-lines')).toContainText('mycollection');
  await setQueryEditorValue(page, 'const unsaved = 123');
  await expect(page.getByTestId('query-editor')).toContainText('unsaved');
  const editor = await page.getByTestId('query-editor').elementHandle();
  const first = (await welcome.boundingBox())!;
  await query.locator('[data-tab-select]').hover();
  await page.mouse.down();
  await page.mouse.move(first.x + 3, first.y + 15, { steps: 6 });
  await expect(page.locator('[data-preview=insert]')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('[data-tab-id]').first()).toHaveAttribute('data-tab-kind', 'welcome');
  await query.locator('[data-tab-select]').dragTo(welcome, { targetPosition: { x: 4, y: 12 } });
  await expect(page.locator('[data-tab-id]').first()).toHaveAttribute('data-tab-kind', 'query');
  const box = (await surface.boundingBox())!;
  await query.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 15, box.y + 120, { steps: 5 });
  await expect(page.locator('[data-preview=right]')).toBeVisible();
  await page.mouse.up();
  await expect(strip).toHaveCount(2);
  await expect(surface).toHaveCount(2);
  expect(await editor!.evaluate(el => el.isConnected)).toBe(true);
  await expect(page.getByTestId('query-editor')).toContainText('unsaved');
  const divider = page.getByRole('separator', { name: 'Resize editor groups' });
  const x = (await divider.boundingBox())!.x;
  await divider.press('ArrowRight');
  await expect.poll(async () => (await divider.boundingBox())!.x).toBeGreaterThan(x);
  await welcome.locator('[data-tab-select]').click();
  await page.getByTitle('New query tab').click();
  await expect(strip.first().locator('[data-tab-id]')).toHaveCount(2);
  await expect.poll(() => page.evaluate(async () => (await window.mongog.workspace.load())?.groups?.[0]?.ids.length)).toBe(2);
  page = (await mongog.relaunch()).page;
  await expect(page.locator('[data-group-surface]')).toHaveCount(2);
  await expect(page.locator('[data-strip="1"] [data-tab-kind=query]')).toHaveCount(1);
  const right = page.locator('[data-strip="1"] [data-tab-select]');
  await right.dragTo(page.locator('[data-strip="0"]'), { targetPosition: { x: 4, y: 12 } });
  await expect(page.locator('[data-strip]')).toHaveCount(1);
  await page.keyboard.press('Control+Backslash');
  await expect(page.locator('[data-strip]')).toHaveCount(2);
  await page.locator('[data-strip="1"] [data-tab-close]').click();
  await expect(page.locator('[data-strip]')).toHaveCount(1);
});

test('colours follow the selected profile and disconnect keeps the query offline', async ({ mongog }) => {
  let { page } = await mongog.launch();
  await page.getByTitle('New query tab').waitFor();
  const id = await page.evaluate(async uri => {
    const p = await window.mongog.connections.createProfile({ name: 'Colour test', uri, color: '#294fa8' });
    return p.id;
  }, mongog.mongoUri);
  page = (await mongog.relaunch()).page;
  const row = page.getByRole('treeitem', { name: 'Connection Colour test', exact: true });
  await row.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(row).toHaveAttribute('title', /^Connected/);
  await page.getByTitle('New query tab').click();
  const tab = page.locator('[data-tab-kind=query]');
  const picker = page.getByLabel('Connection', { exact: true });
  const dot = tab.locator('[data-tab-color]');
  await picker.selectOption(id);
  await expect(dot).toHaveCSS('background-color', 'rgb(41, 79, 168)');
  await expect(tab).toHaveAttribute('title', /Colour test/);
  await picker.selectOption('');
  await expect(dot).toHaveCount(0);
  await picker.selectOption(id);
  await row.getByRole('button', { name: 'Connection settings for Colour test' }).click();
  await page.getByLabel('Profile color').fill('#aa6633');
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(dot).toHaveCSS('background-color', 'rgb(170, 102, 51)');
  await tab.locator('[data-tab-select]').click();
  await setQueryEditorValue(page, 'const retained = 42; while (true) {}');
  await page.getByTitle('Runs the current selection, or the full editor when there is no selection').click();
  await expect(page.getByText('Cancel (Esc)', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Disconnect' }).click();
  await expect(row).toHaveAttribute('title', /^Disconnected/);
  await expect(page.getByText('Cancel (Esc)', { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(async id => (await window.mongog.connections.getState(id)).status, id)).toBe('disconnected');
  await page.locator('[data-tab-kind=welcome] [data-tab-select]').click();
  await tab.locator('[data-tab-select]').click();
  await expect(page.getByTestId('query-editor')).toContainText('retained');
  await expect(dot).toBeVisible();
  expect(await page.evaluate(() => window.mongog.connections.listConnected())).toEqual([]);
});

test('holding at strip edges moves a tab from last to first and back across overflow', async ({ mongog }) => {
  const { page } = await mongog.launch();
  for (let i = 0; i < 8; ++i) await page.getByTitle('New query tab').click();
  const strip = page.getByTestId('workspace-tab-scroll');
  const tabs = strip.locator('[data-tab-id]');
  const id = await tabs.last().getAttribute('data-tab-id');
  const box = (await strip.boundingBox())!;
  for (const left of [true, false]) {
    await (left ? tabs.last() : tabs.first()).locator('[data-tab-select]').hover();
    await page.mouse.down();
    await page.mouse.move(box.x + (left ? 2 : box.width - 2), box.y + 14, { steps: 5 });
    await expect.poll(() => strip.evaluate((el, left) => left ? el.scrollLeft :
      el.scrollWidth - el.clientWidth - el.scrollLeft, left)).toBeLessThan(1);
    await page.mouse.up();
    await expect(left ? tabs.first() : tabs.last()).toHaveAttribute('data-tab-id', id!);
  }
  await tabs.last().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split Right' }).click();
  await expect(strip).toHaveCount(2);
  await page.locator('[data-strip="1"] [data-tab-select]').dragTo(page.locator('[data-group-surface="0"]'));
  await expect(strip).toHaveCount(1);
  await expect(tabs).toHaveCount(9);
});

test('a tab reads icon, title, close and swaps close for its unsaved mark or pin', async ({ mongog }) => {
  const { page } = await mongog.launch();
  await page.getByTitle('New query tab').click();
  await page.locator('[data-tab-kind=welcome] [data-tab-select]').click();
  await page.getByTitle(/^New SQL tab/).click();
  await expect(page.locator('[data-tab-id]')).toHaveCount(3);
  expect(await page.locator('[data-tab-id]').evaluateAll(all => all.map(el => el.getAttribute('data-tab-kind'))))
    .toEqual(['welcome', 'sql', 'query']);
  const tab = page.locator('[data-tab-kind=sql]');
  const x = async (selector: string) => (await tab.locator(selector).boundingBox())!.x;
  expect(await x('[data-tab-select] > svg')).toBeLessThan(await x('[data-tab-select] > span'));
  expect(await x('[data-tab-select] > span')).toBeLessThan(await x('[data-tab-close]'));
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin Tab' }).click();
  await expect(tab.locator('[data-tab-close]')).toHaveCount(0);
  await tab.getByRole('button', { name: /^Unpin/ }).click();
  await expect(tab).toHaveAttribute('data-tab-pinned', 'false');
  await tab.click({ button: 'middle' });
  await expect(tab).toHaveCount(0);
});
