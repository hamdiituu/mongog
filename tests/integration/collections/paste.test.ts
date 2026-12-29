import { Double, Int32, Long, ObjectId } from 'mongodb';
import { expect, it } from 'vitest';
import { pasteCollectionDocuments } from '../../../src/query-runtime/collection/paste.js';
import { parsePaste } from '../../../src/renderer/components/Results/parse-paste.js';
import { useMongoIntegrationSuite } from '../fixtures/mongo.js';

const suite = useMongoIntegrationSuite('paste');

async function target(collection: string) {
  const client = await suite.newClient();
  const database = suite.databaseName;
  const db = client.db(database);
  const rows = db.collection<{ _id: number | null | ObjectId; name: string }>(collection);
  const paste = (documentsEjson: string[], onDuplicateId: 'skip' | 'newId' = 'skip') =>
    pasteCollectionDocuments(client, { database, collection, documentsEjson, onDuplicateId });
  return { db, rows, paste };
}

it('checks every document before the first insert', async () => {
  const { rows, paste } = await target('invalid');
  for (const bad of ['[]', 'null', 'bad', '{"$where":"true"}', '{"$numberLong":"1"}']) {
    await expect(paste(['{}', bad])).rejects.toMatchObject({ category: 'Validation' });
  }
  expect(await rows.countDocuments()).toBe(0);
});

it('preserves BSON, skips existing and repeated IDs, and continues after a unique-index failure', async () => {
  const { rows, paste } = await target('skip');
  await rows.createIndex({ name: 1 }, { unique: true });
  await rows.insertOne({ _id: 1, name: 'original' });
  const { documentsEjson } = parsePaste(`[
    { _id: 1, name: 'changed' },
    { _id: null, name: 'first', i: Int32(1), l: Long("7"), d: Double(2) },
    { _id: null, name: 'second' },
    { _id: 3, name: 'original' },
    { name: 'last' }
  ]`);
  expect(await paste(documentsEjson)).toEqual({
    requestedCount: 5, insertedCount: 2, skippedCount: 2, failedCount: 1,
    firstError: 'Document 4: Duplicate key on a unique index (11000).',
  });
  expect(await rows.countDocuments()).toBe(3);
  expect(await rows.findOne({ _id: 1 })).toMatchObject({ name: 'original' });
  expect(await rows.findOne({ name: 'last' })).toMatchObject({ _id: expect.any(ObjectId) });
  expect(await rows.findOne({ name: 'first' }, { promoteValues: false })).toMatchObject({
    _id: null, i: new Int32(1), l: Long.fromNumber(7), d: new Double(2),
  });
});

it('retries only duplicate IDs and reports a failed retry and a validator error', async () => {
  const { db, rows, paste } = await target('retry');
  await db.createCollection('retry', { validator: { name: { $exists: true } } });
  await rows.createIndex({ name: 1 }, { unique: true });
  await rows.insertOne({ _id: 1, name: 'original' });
  const { documentsEjson } = parsePaste(`[
    { _id: 1, name: 'copy' },
    { _id: 1, name: 'original' },
    { _id: 2, name: 'next' },
    { _id: Long("2"), name: 'again' },
    { _id: 3 }
  ]`);
  expect(await paste(documentsEjson, 'newId')).toEqual({
    requestedCount: 5, insertedCount: 3, skippedCount: 0, failedCount: 2,
    firstError: 'Document 2: Duplicate key on a unique index (11000).',
  });
  expect(await rows.findOne({ _id: 1 })).toMatchObject({ name: 'original' });
  expect(await rows.findOne({ _id: 2 })).toMatchObject({ name: 'next' });
  for (const name of ['copy', 'again']) {
    expect(await rows.findOne({ name })).toMatchObject({ _id: expect.any(ObjectId) });
  }
  expect(await paste(['{}'])).toMatchObject({
    insertedCount: 0, skippedCount: 0, failedCount: 1, firstError: 'Document 1: Document failed validation (121).',
  });
});
