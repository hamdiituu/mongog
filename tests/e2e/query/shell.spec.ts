import { expect, test } from '../fixtures/mongog-test.js';
import { createE2EHarness } from '../helpers/harness.js';
import { queryColumnNames, setQueryEditorValue, visibleTestId } from '../helpers/ui.js';

test('Query completes shell access and shows a projected cursor as a table', async ({ mongog }) => {
  const { launch, mongoUri, databaseName } = createE2EHarness(mongog);
  const page = await launch();
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Shell E2E');
  await page.getByLabel('Connection URI').fill(mongoUri);
  await page.getByLabel('Default database').fill(databaseName);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open global search' }).click();
  await page.getByLabel('Search databases and collections').fill('inventory');
  await page.getByRole('option', { name: /inventory Shell E2E/ }).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();

  for (const [source, completion] of [
    ['db.inv', 'inventory'],
    ['db.inventory.fin', 'findOne'],
    ['db.getCollection("inventory").fin', 'findOne'],
    ['db.inventory.find({ qua', 'quantity'],
  ] as const) {
    await setQueryEditorValue(page, source);
    await page.keyboard.press('Control+Space');
    await expect(page.locator('.suggest-widget.visible')).toContainText(completion, { timeout: 15_000 });
    await page.keyboard.press('Escape');
  }

  await setQueryEditorValue(page, `const item = db.getCollection("inventory").findOne({sku:"beta"});
db.inventory.find({quantity:item.quantity}, {sku:1, _id:0}).pretty();`);
  await page.getByRole('button', { name: /^Run / }).click();
  await expect(visibleTestId(page, 'query-documents-table')).toContainText('beta');
  await expect.poll(() => queryColumnNames(page)).toEqual(['#', '_id', 'sku']);
});
