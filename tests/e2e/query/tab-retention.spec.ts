import { expect, test } from '../fixtures/mongog-test.js';
import { createE2EHarness } from '../helpers/harness.js';
import { setQueryEditorValue, visibleTestId } from '../helpers/ui.js';

test('a query editor keeps its text, results and undo history across tab switches', async ({ mongog }) => {
  const { launch, mongoUri, databaseName } = createE2EHarness(mongog);
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  const page = await launch();

  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Tab Retention E2E');
  await page.getByLabel('Connection URI').fill(mongoUri);
  await page.getByLabel('Default database').fill(databaseName);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Open global search' }).click();
  await page.getByLabel('Search databases and collections').fill('inventory');
  await page.getByRole('option', { name: /inventory Tab Retention E2E/ }).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();

  const editorText = visibleTestId(page, 'query-editor-surface').locator('.view-lines');
  const results = visibleTestId(page, 'query-results-region');
  await setQueryEditorValue(page, 'print("RETAINED_MARKER");');
  await page.getByRole('button', { name: /^Run / }).click();
  await expect(results).toContainText('RETAINED_MARKER');

  // Leave for another tab, then the Documents view, and come back each time.
  await page.locator('[data-tab-kind="welcome"]').click();
  await expect(visibleTestId(page, 'query-editor-surface')).toBeHidden();
  await page.locator('[data-tab-kind="collection"]').click();
  await page.getByRole('button', { name: 'Documents', exact: true }).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();

  await expect(editorText).toContainText('RETAINED_MARKER');
  await expect(results).toContainText('RETAINED_MARKER');

  // Undo only works when the original editor model survived the switches.
  await visibleTestId(page, 'query-editor-surface').click();
  await page.keyboard.press(`${modifier}+Z`);
  await expect(editorText).not.toContainText('RETAINED_MARKER');
});
