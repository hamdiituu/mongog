import { EJSON } from 'bson';
import { expect, it } from 'vitest';
import * as admin from '../../../src/query-runtime/admin/maintenance.js';
import { useMongoIntegrationSuite, withFailPointLock } from '../fixtures/mongo.js';

const suite = useMongoIntegrationSuite('maintenance');
const database = suite.databaseName;
const ns = (collection: string) => ({ database, collection });
const validation = { validationLevel: 'strict', validationAction: 'error' };
const validator = { valid: { $exists: true } };
const invalid = { category: 'Validation' };

it('creates from strict EJSON, rejects collisions and preserves BSON options', async () => {
  const client = await suite.newClient();
  const target = ns('capped');
  const optionsEjson = '{"capped":true,"size":{"$numberLong":"8192"},"max":5}';
  await admin.createCollection(client, { ...target, optionsEjson });
  const options = await client.db().collection(target.collection).options();
  expect(options).toMatchObject({ capped: true, size: 8192, max: 5 });
  await expect(admin.createCollection(client, { ...target, optionsEjson })).rejects.toMatchObject(invalid);
  for (const text of ['{"create":"other"}', '{ size: 42 }', '[]', '{"viewOn":"capped","pipeline":[{"$out":"x"}]}']) {
    await expect(admin.createCollection(client, { ...ns('bad'), optionsEjson: text })).rejects.toMatchObject(invalid);
  }
});

it('duplicates documents including invalid existing data, unique and TTL indexes, or just structure', async () => {
  const client = await suite.newClient();
  const source = ns('source');
  const collection = client.db().collection('source');
  await collection.insertOne({ email: 'legacy' });
  await collection.createIndex({ email: 1 }, { unique: true });
  await collection.createIndex({ expires: 1 }, { expireAfterSeconds: 300 });
  await admin.setValidation(client, { ...source, ...validation, validatorEjson: JSON.stringify(validator) });
  const before = await client.db().listCollections({ name: 'source' }).next();
  const indexes = await collection.indexes();
  for (const copyDocuments of [true, false]) {
    const newName = copyDocuments ? 'full' : 'structure';
    const input = { ...source, newName, copyDocuments };
    await admin.duplicateCollection(client, input);
    await expect(admin.duplicateCollection(client, input)).rejects.toMatchObject(invalid);
    const copy = client.db().collection(newName);
    expect(await copy.countDocuments()).toBe(copyDocuments ? 1 : 0);
    expect(await copy.indexes()).toEqual(indexes);
    expect(await copy.options()).toMatchObject({ validator });
    await expect(copy.insertOne({ email: 'bad' })).rejects.toMatchObject({ code: 121 });
  }

  const props = await admin.collectionProperties(client, source);
  expect(props.stats).toMatchObject({ documents: 1, indexes: 3 });
  expect(props.stats!.dataSize).toBeGreaterThan(0);
  expect(EJSON.parse(props.optionsEjson)).toMatchObject({ validator });
  for (const hidden of [true, false]) {
    await admin.setIndexHidden(client, { ...source, name: 'email_1', hidden });
    expect((await collection.indexes()).find((item) => item.name === 'email_1')?.hidden ?? false).toBe(hidden);
  }
  await expect(admin.setIndexHidden(client, { ...source, name: '_id_', hidden: true })).rejects.toMatchObject(invalid);
  expect(await admin.emptyCollection(client, source)).toEqual({ deletedCount: 1 });
  expect(await collection.countDocuments()).toBe(0);
  expect(await collection.indexes()).toEqual(indexes);
  expect(await client.db().listCollections({ name: 'source' }).next()).toEqual(before);
  await admin.setValidation(client, { ...source, ...validation, validatorEjson: '' });
  await collection.insertOne({ email: 'allowed' });
});

it('changes a view source and pipeline and rejects writes through views and time-series duplication', async () => {
  const client = await suite.newClient();
  const view = ns('report');
  await admin.createCollection(client, { ...view, viewOn: 'raw', pipelineEjson: '[]' });
  await admin.updateView(client, { ...view, viewOn: 'events', pipelineEjson: '[{"$limit":2}]' });
  const props = await admin.collectionProperties(client, view);
  expect(props.stats).toBeUndefined();
  expect(EJSON.parse(props.optionsEjson)).toMatchObject({ viewOn: 'events', pipeline: [{ $limit: 2 }] });
  await expect(admin.updateView(client, { ...view, viewOn: 'raw', pipelineEjson: '[{"$merge":"x"}]' }))
    .rejects.toMatchObject(invalid);
  await expect(admin.emptyCollection(client, view)).rejects.toMatchObject(invalid);
  await expect(admin.emptyCollection(client, ns('system.views'))).rejects.toMatchObject(invalid);
  await admin.createCollection(client, { ...ns('metrics'), optionsEjson: '{"timeseries":{"timeField":"time"}}' });
  for (const collection of ['report', 'metrics', 'system.views']) {
    await expect(admin.duplicateCollection(client, { ...ns(collection), newName: 'bad', copyDocuments: true }))
      .rejects.toMatchObject(invalid);
  }
});

it('waits past a short client timeout for server-side copies and deletes', async () => {
  const control = await suite.newClient();
  const client = await suite.newClient(suite.standaloneUri, { timeoutMS: 200 });
  const source = ns('slow');
  await control.db().collection('slow').insertOne({ n: 1 });
  await withFailPointLock(suite.standaloneUri, async () => {
    try {
      await control.db('admin').command({
        configureFailPoint: 'failCommand', mode: { times: 2 },
        data: { failCommands: ['aggregate', 'delete'], appName: suite.appName, blockConnection: true, blockTimeMS: 500 },
      });
      await admin.duplicateCollection(client, { ...source, newName: 'slowCopy', copyDocuments: true });
      expect(await admin.emptyCollection(client, ns('slowCopy'))).toEqual({ deletedCount: 1 });
    } finally {
      await control.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
    }
  });
});

it('cleans up only its duplicate after an index failure and continues emptying after a failed delete', async () => {
  const client = await suite.newClient();
  const name = database + '_partial';
  const db = client.db(name);
  const source = { database: name, collection: 'first' };
  await db.collection('first').insertOne({ n: 1 });
  await db.collection('first').createIndex({ n: 1 });
  await db.collection('second').insertOne({ n: 2 });
  await db.createCollection('view', { viewOn: 'first', pipeline: [] });
  const stats = await admin.databaseStats(client, source);
  expect(stats).toMatchObject({ views: 1, objects: expect.any(Number) });
  expect(stats.indexes).toBeGreaterThanOrEqual(3);
  for (const database of ['admin', 'local', 'config']) {
    await expect(admin.emptyDatabase(client, { database })).rejects.toMatchObject(invalid);
  }
  const fail = (command: string) => client.db('admin').command({
    configureFailPoint: 'failCommand', mode: { times: 1 },
    data: { failCommands: [command], appName: suite.appName, errorCode: 13 },
  });
  await withFailPointLock(suite.standaloneUri, async () => {
    try {
      await fail('createIndexes');
      await expect(admin.duplicateCollection(client, { ...source, newName: 'broken', copyDocuments: true }))
        .rejects.toMatchObject({ code: 13 });
      expect(await db.listCollections({ name: /^(broken|mongog_copy_)/ }).next()).toBeNull();
      await fail('delete');
      const result = await admin.emptyDatabase(client, source);
      expect(result).toMatchObject({ deletedCount: 1, failedCount: 1, results: [
        { collection: 'first', error: { category: 'Authorization' } }, { collection: 'second', deletedCount: 1 },
      ] });
      expect(await db.collection('view').countDocuments()).toBe(1);
      expect(await db.collection('second').countDocuments()).toBe(0);
    } finally {
      await client.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
    }
  });
});
