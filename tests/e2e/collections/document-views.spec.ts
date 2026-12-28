import type { ElectronApplication, Page } from '@playwright/test';
import { MongoClient } from 'mongodb';

import { expect, test } from '../fixtures/mongog-test.js';
import { collectionColumnNames, queryColumnNames, visibleTestId } from '../helpers/ui.js';

const LONG = 'long '.repeat(60).trim();

async function openCollection(page: Page, uri: string, database: string, collection: string) {
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Views E2E');
  await page.getByLabel('Connection URI').fill(uri);
  await page.getByLabel('Default database').fill(database);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open global search' }).click();
  await page.getByLabel('Search databases and collections').fill(collection);
  await page.getByRole('option', { name: new RegExp(`${collection} Views E2E`) }).click();
}

test('documents can be viewed, copied, filtered and laid out from the table', async ({ mongog }) => {
  test.setTimeout(120_000);
  const client = new MongoClient(mongog.mongoUri);
  await client.connect();
  const collection = client.db(mongog.databaseName).collection<{ _id: number; [field: string]: unknown }>('views_e2e');
  await collection.insertMany([
    { _id: 1, name: LONG, price: 5, address: { city: 'Izmir', geo: { lat: 38 } } },
    { _id: 2, name: '=2+2', price: 9, address: { city: 'Ankara' } },
    { _id: 3, name: 'plain', price: 12 },
  ]);

  try {
    const { application, page } = await mongog.launch();
    const clipboard = () => (application as ElectronApplication).evaluate(({ clipboard }) => clipboard.readText());
    await openCollection(page, mongog.mongoUri, mongog.databaseName, 'views_e2e');
    const table = page.getByTestId('collection-documents-table');
    const rows = table.locator('tbody tr');
    const cell = (row: number, field: string) => rows.nth(row).locator(`[data-field-path="${field}"]`);
    const choose = (name: string) => page.getByRole('menuitem', { name, exact: true }).click();
    await expect(rows).toHaveCount(3);

    await test.step('copy complete values and selected rows', async () => {
      await cell(0, 'name').click({ button: 'right' });
      await choose('Copy value');
      await expect.poll(clipboard).toBe(LONG);
      await cell(2, 'address').click({ button: 'right' });
      await choose('Copy value');
      await expect.poll(clipboard).toBe('Not Set');
      await cell(2, 'price').click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+C');
      await expect.poll(clipboard).toBe('12');
      await page.getByLabel('Select document row 2').check();
      await page.getByRole('button', { name: /^Copy selected/ }).click();
      await choose('CSV with header');
      await expect.poll(clipboard).toMatch(/^_id,address,name,price\r\n2,.*,'=2\+2,9$/);
    });

    await test.step('expand, hide and reset columns', async () => {
      await table.locator('[data-sort-column="address"]').click({ button: 'right' });
      await choose('Expand into columns');
      await expect.poll(() => collectionColumnNames(page))
        .toEqual(['_id', 'address.city', 'address.geo', 'name', 'price']);
      await expect(cell(1, 'address.city')).toHaveText('"Ankara"');
      await page.getByRole('button', { name: /^Columns/ }).click();
      await page.getByRole('dialog', { name: 'Columns' }).getByLabel('name').uncheck();
      await page.keyboard.press('Escape');
      await expect.poll(() => collectionColumnNames(page)).not.toContain('name');
      await expect(page.getByRole('button', { name: 'Columns · 1 hidden' })).toBeVisible();
    });

    await test.step('filter from cells without replacing the filter', async () => {
      await cell(0, 'price').click({ button: 'right' });
      await choose('Greater than this value');
      await expect(rows).toHaveCount(2);
      await cell(0, 'address.city').click({ button: 'right' });
      await choose('Exclude this value');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('12');
    });

    await test.step('open the applied criteria as a query', async () => {
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await choose('Open as Query');
      await page.getByRole('button', { name: /^Run / }).click();
      const results = visibleTestId(page, 'query-documents-table');
      await expect(results.locator('tbody tr')).toHaveCount(1, { timeout: 30_000 });
      await expect(results).toContainText('plain');
      await results.locator('th', { hasText: 'price' }).click({ button: 'right' });
      await choose('Hide column');
      await expect.poll(() => queryColumnNames(page)).toEqual(['#', '_id', 'name']);
    });

    await test.step('tree and JSON views with page search', async () => {
      await page.locator('[data-tab-kind="collection"]').click();
      await page.getByRole('button', { name: 'Clear', exact: true }).click();
      await expect(rows).toHaveCount(3);
      await page.getByRole('button', { name: 'Tree', exact: true }).click();
      const tree = visibleTestId(page, 'documents-tree');
      await expect(tree.getByRole('treeitem')).toHaveCount(3);
      await page.getByLabel('Search this page').fill('izmir');
      await expect(page.getByText('1 of 1 on this page')).toBeVisible();
      await expect(tree.getByRole('treeitem', { name: /city.*Izmir/ })).toBeVisible();
      await tree.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowLeft');
      await expect(tree.getByRole('treeitem')).toHaveCount(3);
      await page.keyboard.press('ArrowRight');
      await expect(tree.getByRole('treeitem')).toHaveCount(9);
      await page.getByRole('button', { name: 'JSON', exact: true }).click();
      await expect(visibleTestId(page, 'documents-json')).toContainText('"Izmir"');
      await expect(page.getByText('1 of 1 on this page')).toBeVisible();
      await page.getByRole('button', { name: 'Copy page' }).click();
      await expect.poll(clipboard).toMatch(/^\[[\s\S]*Ankara[\s\S]*\]$/);
    });
  } finally {
    await collection.drop();
    await client.close();
  }
});
