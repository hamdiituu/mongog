import { expect, test } from '../fixtures/mongog-test.js';
import { createE2EHarness } from '../helpers/harness.js';
import { expectQueryErrorOnLine, setQueryEditorValue, visibleTestId } from '../helpers/ui.js';

test('runs only the statement at the cursor and marks errors on its line', async ({ mongog }) => {
  const { launch, mongoUri, databaseName } = createE2EHarness(mongog);
  const page = await launch();
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Statement E2E');
  await page.getByLabel('Connection URI').fill(mongoUri);
  await page.getByLabel('Default database').fill(databaseName);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open global search' }).click();
  await page.getByLabel('Search databases and collections').fill('inventory');
  await page.getByRole('option', { name: /inventory Statement E2E/ }).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();

  const results = visibleTestId(page, 'query-results-region');
  const shortcut = process.platform === 'darwin' ? 'Meta+Shift+Enter' : 'Control+Shift+Enter';
  await setQueryEditorValue(page, 'print("FIRST; MARKER");\nprint("SECOND");\nmissingName.call();');
  await page.keyboard.press(shortcut);
  await expect(results).toContainText('missingName', { timeout: 30_000 });
  await expect(results).not.toContainText('SECOND');
  await expectQueryErrorOnLine(page, 'missingName.call()');

  await page.keyboard.press('ArrowUp');
  await page.keyboard.press(shortcut);
  await expect(results).toContainText('SECOND');
  await expect(results).not.toContainText('FIRST');
  await expect(results).not.toContainText('missingName');
});
