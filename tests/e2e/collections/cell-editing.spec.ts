import { Double, Int32, Long, MongoClient } from 'mongodb';

import { expect, test } from '../fixtures/mongog-test.js';
import { collectionColumnNames } from '../helpers/ui.js';

test('cells can be edited, and arrays open as tables', async ({ mongog }) => {
  test.setTimeout(120_000);
  const client = new MongoClient(mongog.mongoUri, { promoteValues: false });
  await client.connect();
  const collection = client.db(mongog.databaseName).collection<{ _id: number; [field: string]: unknown }>('cells_e2e');
  await collection.insertMany([
    { _id: 1, name: 'one', price: new Double(5), stock: Long.fromNumber(7), items: [{ sku: 'a', tags: ['x', 'y'] }, { sku: 'b' }] },
    { _id: 2, name: 'two', price: new Double(9), address: { city: 'Ankara' } },
  ]);
  const stored = async (id: number) => (await collection.findOne({ _id: id }))!;

  try {
    const { page } = await mongog.launch();
    await page.getByRole('button', { name: 'New Connection', exact: true }).click();
    await page.getByLabel('Connection name').fill('Cells E2E');
    await page.getByLabel('Connection URI').fill(mongog.mongoUri);
    await page.getByLabel('Default database').fill(mongog.databaseName);
    await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
    await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Open global search' }).click();
    await page.getByLabel('Search databases and collections').fill('cells_e2e');
    await page.getByRole('option', { name: /cells_e2e Cells E2E/ }).click();

    const rows = page.getByTestId('collection-documents-table').locator('tbody tr');
    const cell = (row: number, field: string) => rows.nth(row).locator(`[data-field-path="${field}"]`);
    const choose = (name: string) => page.getByRole('menuitem', { name }).click();
    const editor = page.getByRole('dialog', { name: /^(Edit|Add|Rename)/ });
    await expect(rows).toHaveCount(2);

    await test.step('double-click edits and keeps the type', async () => {
      await cell(0, 'price').dblclick();
      await expect(editor.getByLabel('Type')).toHaveValue('Double');
      await editor.getByLabel('Value').fill('6');
      await page.keyboard.press('Enter');
      await expect(editor).toBeHidden();
      await expect(cell(0, 'price')).toHaveText('6');
      expect((await stored(1)).price).toEqual(new Double(6));
      await expect(page.getByTestId('document-panel')).toBeHidden();
    });

    await test.step('keyboard, type change, invalid text and cancel', async () => {
      await expect(cell(0, 'price')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await editor.getByLabel('Type').selectOption('Int32');
      await editor.getByLabel('Value').fill('1.5');
      await editor.getByRole('button', { name: 'Save' }).click();
      await expect(editor.getByRole('alert')).toContainText('whole number');
      await editor.getByLabel('Value').fill('10');
      await page.keyboard.press('Enter');
      await expect(cell(1, 'price')).toHaveText('10');
      expect((await stored(2)).price).toEqual(new Int32(10));
      await cell(1, 'name').dblclick();
      await editor.getByLabel('Value').fill('dropped');
      await page.keyboard.press('Escape');
      await expect(cell(1, 'name')).toHaveText('"two"');
    });

    await test.step('a change by someone else is never overwritten', async () => {
      await collection.updateOne({ _id: 1 }, { $set: { name: 'theirs' } });
      await cell(0, 'price').dblclick();
      await editor.getByLabel('Value').fill('99');
      await page.keyboard.press('Enter');
      await expect(editor.getByRole('alert')).toContainText('changed after it was loaded');
      expect((await stored(1)).price).toEqual(new Double(6));
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Refresh' }).click();
      await expect(cell(0, 'name')).toHaveText('"theirs"');
    });

    await test.step('add and rename fields', async () => {
      await cell(1, 'name').click({ button: 'right' });
      await choose('Add field…');
      await editor.getByLabel('Field name').fill('note');
      await editor.getByLabel('Value').fill('hello');
      await page.keyboard.press('Enter');
      await expect(cell(1, 'note')).toHaveText('"hello"');
      await cell(1, 'name').click({ button: 'right' });
      await choose('Rename field…');
      await editor.getByLabel('Field name').fill('title');
      await page.keyboard.press('Enter');
      await expect(cell(1, 'title')).toHaveText('"two"');
      expect(Object.keys(await stored(2))).toEqual(['_id', 'title', 'price', 'address', 'note']);
    });

    await test.step('open arrays as tables and go back', async () => {
      await cell(0, 'items').click({ button: 'right' });
      await choose('Open array as table');
      const crumbs = page.getByRole('navigation', { name: 'Opened array' });
      const elements = page.getByTestId('query-documents-table').locator('tbody tr');
      await expect(crumbs).toContainText('items');
      await expect(elements).toHaveCount(2);
      await elements.nth(0).locator('[data-field-path="tags"]').click({ button: 'right' });
      await choose('Open array as table');
      await expect(crumbs).toHaveCount(2);
      await expect(elements.nth(1)).toContainText('"y"');
      await crumbs.last().getByRole('button', { name: 'Back' }).click();
      await crumbs.getByRole('button', { name: 'Back' }).click();
      await expect(rows).toHaveCount(2);
    });

    await test.step('pin a column', async () => {
      await page.getByTestId('collection-documents-table').locator('[data-sort-column="price"]').click({ button: 'right' });
      await choose('Pin column');
      await expect.poll(async () => (await collectionColumnNames(page))[0]).toBe('price');
    });
  } finally {
    await collection.drop();
    await client.close();
  }
});
