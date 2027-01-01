import type { Page } from '@playwright/test';
import type { MongoGDesktopApi } from '../../../src/shared/ipc/index.js';
import { expect, test } from '../fixtures/mongog-test.js';
import { usesTauri } from '../helpers/tauri-app.js';

test.skip(!usesTauri, 'Electron freezes the API that these specs answer with unusable data.');

/** Answers `method` of `area` once per page load with data that the interface cannot render. */
async function breakAnswer(page: Page, area: 'saved' | 'workspace', method: string, answer: unknown) {
  await page.addInitScript(([area, method, answer]) => {
    let api: MongoGDesktopApi;
    Object.defineProperty(window, 'mongog', {
      get: () => api,
      set: (value: MongoGDesktopApi) => {
        api = value;
        if (sessionStorage.getItem('answered')) return;
        sessionStorage.setItem('answered', 'yes');
        Object.assign(api[area], { [method]: async () => answer });
      },
    });
  }, [area, method, answer] as const);
  await page.reload();
}

test('a render error in one tab leaves the rest usable and Reload brings the tab back', async ({ mongog }) => {
  const { page } = await mongog.launch();
  await page.evaluate(() => {
    const { audit } = window.mongog;
    const { summary } = audit;
    audit.summary = async () => {
      audit.summary = summary;
      return null as never;
    };
  });
  await page.getByRole('button', { name: 'Open application settings' }).click();
  await page.getByRole('button', { name: 'Open Activity Log' }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'Could not display this tab.' });
  await expect(alert).toBeVisible();
  await expect(page.getByTestId('connection-explorer')).toBeVisible();

  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect(page.getByTestId('activity-log-view')).toBeVisible();
});

test('a render error in the sidebar leaves the tabs usable', async ({ mongog }) => {
  const { page } = await mongog.launch();
  await breakAnswer(page, 'saved', 'list', { folders: [null], items: [] });
  await expect(page.getByRole('alert')).toHaveText('Could not display this sidebar.');
  await page.getByTitle('New query tab').click();
  await expect(page.getByTestId('query-editor-surface')).toBeVisible();
});

test('a render error outside the sidebar and tabs shows a way back instead of an empty window', async ({ mongog }) => {
  const { page } = await mongog.launch();
  await breakAnswer(page, 'workspace', 'load', {
    tabs: [{ id: 'broken', kind: 'welcome', title: {}, connectionId: null }], activeTabId: 'broken', sidebarWidth: 260,
  });
  await expect(page.getByRole('alert')).toHaveText('Could not display this window.');
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.getByTestId('connection-explorer')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});
