import { Binary, Decimal128, Double, Int32, Long, MongoClient, ObjectId } from 'mongodb';
import { expect, test } from '../fixtures/mongog-test.js';
import { visibleTestId } from '../helpers/ui.js';

test('copy rows and confirm document paste across collections', async ({ mongog }) => {
  test.setTimeout(120_000);
  const client = new MongoClient(mongog.mongoUri, { promoteValues: false });
  await client.connect();
  const db = client.db(mongog.databaseName);
  const source = db.collection('paste_source');
  const target = db.collection('paste_target');
  const original = {
    _id: new ObjectId(), name: 'private marker', stock: new Int32(3), price: new Double(4),
    serial: Long.fromString('9223372036854775807'), amount: Decimal128.fromString('100.50'),
    nested: { when: new Date('2026-01-02T03:04:05.006Z'), data: new Binary(Buffer.from([1, 2, 3]), 128) },
  };
  try {
    await source.insertMany([original, { _id: new ObjectId(), name: 'second' }]);
    await db.createCollection(target.collectionName);
    const { page } = await mongog.launch();
    await page.getByRole('button', { name: 'New Connection', exact: true }).click();
    await page.getByLabel('Connection name').fill('Paste E2E');
    await page.getByLabel('Connection URI').fill(mongog.mongoUri);
    await page.getByLabel('Default database').fill(mongog.databaseName);
    await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
    await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
    const open = async (name: string) => {
      await page.getByRole('button', { name: 'Open global search' }).click();
      await page.getByLabel('Search databases and collections').fill(name);
      await page.getByRole('option', { name: new RegExp(`${name} Paste E2E`) }).click();
    };
    const table = visibleTestId(page, 'collection-documents-table');
    const area = page.getByRole('region', { name: 'Documents table' });
    const paste = page.getByRole('button', { name: 'Paste documents…' });
    const dialog = page.getByRole('dialog', { name: 'Paste documents' });
    const confirm = dialog.getByRole('button', { name: 'Paste', exact: true });
    const shortcut = (key: string) => page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+${key}`);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    const write = (text: string) => page.evaluate((value) => navigator.clipboard.writeText(value), text);

    await test.step('copy selected rows from the source table', async () => {
      await open(source.collectionName);
      await expect(table.locator('tbody tr')).toHaveCount(2);
      await write('unchanged');
      await table.locator('[data-field-path="name"]').first().focus();
      await shortcut('C');
      await expect.poll(clipboard).toBe(original.name);
      await table.getByLabel('Select all documents on this page').check();
      await table.locator('[data-field-path="name"]').first().evaluate((cell) => {
        cell.focus();
        window.getSelection()?.selectAllChildren(cell);
      });
      await shortcut('C');
      await expect.poll(clipboard).toContain(original.name);
      expect(await clipboard()).not.toContain('$numberLong');
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await shortcut('C');
      await expect.poll(clipboard).toContain('$numberLong');
      expect(JSON.parse(await clipboard())).toHaveLength(2);
    });

    await test.step('cancel on an empty target, then paste by keyboard', async () => {
      await open(target.collectionName);
      await expect(table.getByText('No documents found')).toBeVisible();
      await paste.click();
      for (const text of ['Paste 2 documents?', 'Paste E2E', mongog.databaseName, target.collectionName]) {
        await expect(dialog).toContainText(text);
      }
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
      expect(await target.findOne({})).toBeNull();
      await table.getByText('No documents found').click();
      await shortcut('V');
      await expect(dialog.getByLabel('Skip them')).toBeChecked();
      await confirm.click();
      await expect(page.getByText('2 inserted, 0 skipped, 0 failed.')).toBeVisible();
      await expect(table.locator('tbody tr')).toHaveCount(2);
      expect(await target.findOne({ _id: original._id })).toEqual(original);
    });

    await test.step('skip conflicts by default and retry with fresh IDs by choice', async () => {
      await target.updateOne({ _id: original._id }, { $set: { name: 'changed' } });
      await table.locator('[data-field-path="name"]').first().focus();
      await shortcut('V');
      await expect(dialog.getByLabel('Skip them')).toBeChecked();
      await confirm.click();
      await expect(page.getByText('0 inserted, 2 skipped, 0 failed.')).toBeVisible();
      await paste.click();
      await dialog.getByLabel('Insert copies with a new _id').check();
      await confirm.click();
      await expect(table.locator('tbody tr')).toHaveCount(4);
      expect(await target.findOne({ _id: original._id })).toEqual({ ...original, name: 'changed' });
      const copy = await target.findOne({ name: original.name });
      expect(copy?._id).toBeInstanceOf(ObjectId);
      expect(copy?._id.equals(original._id)).toBe(false);
      expect(copy).toEqual({ ...original, _id: copy?._id });
    });

    await test.step('reject a bad line and keep document contents out of the activity log', async () => {
      await write('{name:"good"}\ninvalid');
      await area.focus();
      await shortcut('V');
      await expect(page.getByRole('alert').filter({ hasText: 'Paste a document' })).toBeVisible();
      await expect(dialog).toBeHidden();
      expect(await target.findOne({ name: 'good' })).toBeNull();
      const audit = await page.evaluate(() => window.mongog.audit.list({ action: 'documents.paste' }));
      expect(audit.total).toBe(3);
      expect(audit.entries.map((entry) => entry.affectedCount)).toEqual([2, 0, 2]);
      expect(JSON.stringify(audit.entries)).not.toContain(original.name);
    });

    await test.step('paste stays local to inputs, and a partial failure preserves successful inserts', async () => {
      const input = table.getByLabel('Filter name column');
      await write('local');
      await input.focus();
      await shortcut('V');
      await expect(input).toHaveValue('local');
      await input.clear();
      await expect(dialog).toBeHidden();
      await target.createIndex({ tag: 1 }, { unique: true, sparse: true });
      await write('{tag: "private tag"}\n{tag: "private tag"}\n{tag: "ok"}');
      await paste.click();
      await expect(dialog.getByRole('radio')).toHaveCount(0);
      await expect(dialog).toContainText('Paste 3 documents?');
      await write('{tag: "different"}');
      await confirm.click();
      const summary = page.getByRole('alert').filter({ hasText: '2 inserted, 0 skipped, 1 failed.' });
      await expect(summary).toContainText('Document 2: Duplicate key');
      await expect(table.locator('tbody tr')).toHaveCount(6);
      expect(await target.findOne({ tag: 'different' })).toBeNull();
      const errors = await page.evaluate(() => window.mongog.audit.list({ action: 'documents.paste', status: 'error' }));
      expect(errors.entries).toHaveLength(1);
      expect(errors.entries[0]?.affectedCount).toBe(2);
      expect(JSON.stringify(errors.entries)).not.toContain('private tag');
    });
  } finally {
    await client.close();
  }
});
