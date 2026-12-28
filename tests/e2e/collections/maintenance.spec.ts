import { MongoClient } from 'mongodb';
import { expect, test, type MongoGTestContext } from '../fixtures/mongog-test.js';

async function explorer(mongog: MongoGTestContext) {
  const { page } = await mongog.launch();
  const { databaseName } = mongog;
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.getByLabel('Connection name').fill('Maintenance');
  await page.getByLabel('Connection URI').fill(mongog.mongoUri);
  await page.getByLabel('Default database').fill(databaseName);
  await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
  await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
  const tree = page.getByRole('navigation', { name: 'Connection explorer' });
  await tree.getByRole('treeitem', { name: 'Connection Maintenance' }).press('ArrowRight');
  const database = tree.getByRole('treeitem', { name: `Database ${databaseName}`, exact: true });
  const collection = (name: string) => tree.getByTitle(`Open ${databaseName}.${name}`, { exact: true });
  const menu = (name: string) => page.getByRole('menuitem', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const admin = page.locator('[data-tab-surface][aria-hidden="false"]');
  return { page, database, collection, menu, dialog, admin };
}

test('create expands the database, Properties saves validation and Statistics stays database-scoped', async ({ mongog }) => {
  const { database, collection, menu, dialog, admin } = await explorer(mongog);
  await database.click({ button: 'right' });
  await menu('Create Collection…').click();
  await dialog.getByLabel('New collection name').fill('created');
  await expect(dialog.getByLabel('Options (Extended JSON)')).toHaveValue('');
  await dialog.getByLabel('Options (Extended JSON)').fill('{"validator":{"qty":{"$exists":true}}}');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await collection('created').click({ button: 'right' });
  await menu('Properties…').click();
  const validator = admin.getByLabel('Validator (Extended JSON)');
  await expect(validator).toHaveValue(/qty/);
  await validator.fill('{"sku":{"$exists":true}}');
  await admin.getByRole('button', { name: 'Save validation' }).click();
  await expect(admin.locator('pre')).toContainText('sku');
  const client = await MongoClient.connect(mongog.mongoUri);
  try {
    await client.db().collection('created').createIndex({ sku: 1 });
    await admin.getByRole('button', { name: 'Indexes', exact: true }).click();
    await admin.getByRole('button', { name: 'Hide', exact: true }).click();
    await admin.getByRole('button', { name: 'Unhide', exact: true }).click();
    await expect(admin.getByRole('button', { name: 'Hide', exact: true })).toBeEnabled();
  } finally { await client.close(); }
  await database.click({ button: 'right' });
  await menu('Statistics').click();
  await expect(admin.getByText('Objects', { exact: true })).toBeVisible();
  await admin.getByRole('button', { name: 'Indexes', exact: true }).click();
  await expect(admin.getByText('_id_', { exact: true })).toBeVisible();
});

test('duplicate and empty with typed confirmation reloads the open Documents tab', async ({ mongog }) => {
  const { page, database, collection, menu, dialog } = await explorer(mongog);
  await database.press('ArrowRight');
  await collection('inventory').click({ button: 'right' });
  await menu('Duplicate Collection…').click();
  await expect(dialog.getByLabel('Copy documents')).toBeChecked();
  await dialog.getByLabel('New collection name').fill('copy');
  await dialog.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await collection('copy').click();
  await expect(page.getByTestId('collection-documents-table').locator('tbody tr')).toHaveCount(2);
  await collection('copy').click({ button: 'right' });
  await menu('Empty Collection…').click();
  const empty = dialog.getByRole('button', { name: 'Empty permanently' });
  await expect(empty).toBeDisabled();
  await dialog.getByRole('textbox').fill('copy');
  await empty.click();
  await expect(page.getByText('Deleted 2 documents from copy.')).toBeVisible();
  await expect(page.getByText('No documents found')).toBeVisible();
  await database.click({ button: 'right' });
  await menu('Empty Database…').click();
  await dialog.getByRole('textbox').fill(mongog.databaseName);
  await empty.click();
  await expect(dialog).toBeHidden();
  const client = await MongoClient.connect(mongog.mongoUri);
  try {
    expect(await client.db().collection('inventory').countDocuments()).toBe(0);
    expect(await client.db().listCollections({ name: 'copy' }).next()).toBeTruthy();
  } finally { await client.close(); }
});

test('Empty Database reports a failed collection and continues without a success toast', async ({ mongog }) => {
  const { page, database, menu, dialog } = await explorer(mongog);
  const client = await MongoClient.connect(mongog.mongoUri);
  const server = client.db('admin');
  try {
    await client.db().collection('another').insertOne({ sku: 'one' });
    await database.click({ button: 'right' });
    await menu('Empty Database…').click();
    await dialog.getByRole('textbox').fill(mongog.databaseName);
    await server.command({
      configureFailPoint: 'failCommand', mode: { times: 1 },
      data: { appName: 'MongoG', failCommands: ['delete'], errorCode: 13 },
    });
    await dialog.getByRole('button', { name: 'Empty permanently' }).click();
    await expect(dialog.getByRole('alert')).toContainText(/another: .+failCommand/i);
    await expect(page.getByText(`Deleted 2 documents from ${mongog.databaseName}.`, { exact: true })).toHaveCount(0);
    expect(await client.db().collection('another').countDocuments()).toBe(1);
    expect(await client.db().collection('inventory').countDocuments()).toBe(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
  } finally {
    await server.command({ configureFailPoint: 'failCommand', mode: 'off' });
    await client.close();
  }
});

test('view menu omits collection-only actions and Properties edits its pipeline', async ({ mongog }) => {
  const { database, collection, menu, dialog, admin } = await explorer(mongog);
  await database.press('ArrowRight');
  await collection('inventory').click({ button: 'right' });
  await menu('Create View…').click();
  await dialog.getByLabel('View name').fill('report');
  await dialog.getByLabel('Pipeline (Extended JSON)').fill('[{"$out":"bad"}]');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog.getByRole('alert')).toContainText('$out');
  await dialog.getByLabel('Pipeline (Extended JSON)').fill('[]');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await collection('report').click({ button: 'right' });
  await expect(menu('Drop View…')).toBeVisible();
  for (const item of ['Indexes', 'Watch Changes', 'Empty Collection…', 'Duplicate Collection…', 'Rename Collection…']) {
    await expect(menu(item)).toHaveCount(0);
  }
  await menu('Properties…').click();
  await expect(admin.getByLabel('Source collection')).toHaveValue('inventory');
  await admin.getByLabel('Pipeline (Extended JSON)').fill('[{"$limit":1}]');
  await admin.getByRole('button', { name: 'Save view' }).click();
  await expect(admin.locator('pre')).toContainText('$limit');
  await collection('report').click({ button: 'right' });
  await menu('Drop View…').click();
  await expect(dialog).toHaveAccessibleName('Drop view');
});
