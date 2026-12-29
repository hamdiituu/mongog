import { MongoClient } from 'mongodb';

import { expect, test } from '../fixtures/mongog-test.js';
import { visibleTestId } from '../helpers/ui.js';

const COUNT = 40;

test('Select All stays in the text or table being used', async ({ mongog }) => {
  test.setTimeout(120_000);
  const client = new MongoClient(mongog.mongoUri);
  await client.connect();
  try {
    await client.db(mongog.databaseName).collection<{ _id: number; name: string }>('select_all')
      .insertMany(Array.from({ length: COUNT }, (_, index) => ({ _id: index + 1, name: `name ${index + 1}` })));
    const { page } = await mongog.launch();
    const selectAll = () => page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+A`);
    // The Edit menu of macOS selects without a key press, as this command does.
    const selectAllFromMenu = () => page.evaluate(() => { document.execCommand('selectAll'); });
    const selected = () => page.evaluate(() => window.getSelection()!.toString());

    await test.step('nothing is selected in the interface', async () => {
      await expect(page.getByRole('button', { name: 'New Connection', exact: true })).toBeVisible();
      await selectAll();
      expect(await selected()).toBe('');
      await selectAllFromMenu();
      expect(await selected()).toBe('');
      await page.getByRole('button', { name: 'New Connection', exact: true }).focus();
      await selectAll();
      expect(await selected()).toBe('');
    });

    await test.step('a text field selects its own text', async () => {
      await page.getByRole('button', { name: 'New Connection', exact: true }).click();
      const name = page.getByLabel('Connection name');
      await name.fill('Old name');
      await selectAll();
      await page.keyboard.type('Select E2E');
      await expect(name).toHaveValue('Select E2E');
      await selectAllFromMenu();
      await page.keyboard.type('Select E2E');
      await expect(name).toHaveValue('Select E2E');
    });

    await page.getByLabel('Connection URI').fill(mongog.mongoUri);
    await page.getByLabel('Default database').fill(mongog.databaseName);
    await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
    await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Open global search' }).click();
    await page.getByLabel('Search databases and collections').fill('select_all');
    await page.getByRole('option', { name: /select_all Select E2E/ }).click();
    const table = visibleTestId(page, 'collection-documents-table');
    const everyRow = table.getByLabel('Select all documents on this page');

    await test.step('a table selects its rows and keeps them on a second press', async () => {
      await table.locator('[data-field-path="name"]').first().click();
      await selectAll();
      await expect(everyRow).toBeChecked();
      await selectAll();
      await expect(everyRow).toBeChecked();
      expect(await selected()).toBe('');
      await everyRow.uncheck();
      await table.locator('[data-field-path="name"]').first().click();
      await selectAllFromMenu();
      await expect(everyRow).toBeChecked();
    });

    await test.step('the JSON view selects itself and copies the whole page', async () => {
      await page.getByRole('button', { name: 'JSON', exact: true }).click();
      const json = visibleTestId(page, 'documents-json');
      await json.getByText('name 1', { exact: false }).first().click();
      await selectAll();
      const text = await selected();
      expect(text).toContain('name 1');
      expect(text).not.toContain('Copy page');
      await page.evaluate(() => navigator.clipboard.writeText('unchanged'));
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+C`);
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(`name ${COUNT}`);
    });
  } finally {
    await client.close();
  }
});
