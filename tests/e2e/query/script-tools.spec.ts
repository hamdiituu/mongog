import { expect, test } from '../fixtures/mongog-test.js';
import { createE2EHarness } from '../helpers/harness.js';
import { setQueryEditorValue, visibleTestId } from '../helpers/ui.js';

test('explains a statement, keeps pinned results and reopens scripts', async ({ mongog }) => {
  test.setTimeout(120_000);
  const { launch, mongoUri, databaseName } = createE2EHarness(mongog);
  const page = await launch();
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Tools E2E');
  await page.getByLabel('Connection URI').fill(mongoUri);
  await page.getByLabel('Default database').fill(databaseName);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open global search' }).click();
  await page.getByLabel('Search databases and collections').fill('inventory');
  await page.getByRole('option', { name: /inventory Tools E2E/ }).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();

  const results = visibleTestId(page, 'query-results-region');
  const run = page.getByRole('button', { name: /^Run / }).filter({ visible: true });
  const pinned = results.getByText(/^Pinned /);

  await test.step('shell commands run without editor errors', async () => {
    await setQueryEditorValue(page, `use ${databaseName}\nshow collections`);
    await run.click();
    await expect(results).toContainText(`switched to db ${databaseName}`, { timeout: 30_000 });
    await expect(results).toContainText('inventory');
    await expect(results).not.toContainText('Error');
    await page.waitForTimeout(1_500);
    await expect(visibleTestId(page, 'query-editor').locator('.squiggly-error')).toHaveCount(0);
  });

  await test.step('explain shows what the query cost', async () => {
    await setQueryEditorValue(page, 'print("not run");\ndb.inventory.find({}).limit(1).toArray();');
    await page.getByRole('button', { name: 'Explain', exact: true }).filter({ visible: true }).click();
    await expect(results.getByTestId('explain-summary')).toContainText('1 returned', { timeout: 30_000 });
    await expect(results).not.toContainText('not run');
  });

  await test.step('a pinned result survives the next run', async () => {
    await setQueryEditorValue(page, '"kept value";');
    await run.click();
    await expect(results).toContainText('kept value');
    await results.getByRole('button', { name: 'Pin', exact: true }).click();
    await setQueryEditorValue(page, 'db.inventory.find().limit(1);');
    await run.click();
    await expect(results.getByText('1 document(s)')).toBeVisible({ timeout: 30_000 });
    await expect(pinned).toHaveCount(1);
    await expect(results).toContainText('kept value');
    await results.getByRole('button', { name: 'Unpin', exact: true }).click();
    await expect(pinned).toHaveCount(0);
    await expect(results).not.toContainText('kept value');
  });

  await test.step('history opens an earlier script in a new tab', async () => {
    await page.getByRole('button', { name: 'History', exact: true }).filter({ visible: true }).click();
    const history = page.getByRole('dialog', { name: 'Query history' });
    await history.getByLabel('Search query history').fill('KEPT');
    await expect(history.getByRole('listitem')).toHaveCount(1);
    await history.getByRole('listitem').getByRole('button').click();
    await expect(history).toBeHidden();
    await expect(visibleTestId(page, 'query-editor').locator('.view-lines')).toContainText('kept value');
  });
});
