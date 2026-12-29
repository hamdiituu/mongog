import { expect, it } from 'vitest';
import { CursorRegistry } from '../../../src/query-runtime/registry/cursors.js';
import { pollChangeStream, startChangeStream } from '../../../src/query-runtime/admin/operations.js';
import { useMongoIntegrationSuite } from '../fixtures/mongo.js';

const suite = useMongoIntegrationSuite('disconnect');

it('disposes real cursor and stream handles even while another close is stalled', async () => {
  const client = await suite.newClient(suite.replicaSetUri);
  const database = suite.databaseName;
  const collection = client.db(database).collection('items');
  await collection.insertMany([{ n: 1 }, { n: 2 }]);
  const registry = new CursorRegistry();
  const owner = { connectionId: 'test', tabId: 'tab' };
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  registry.register({ closed: false, hasNext: async () => false, next: async () => null, close: () => stalled }, owner, 'blocked');
  const cursor = collection.find({}, { batchSize: 1 });
  await cursor.next();
  registry.register(cursor, owner, database + '.items');
  const { streamId } = startChangeStream(client, registry, {
    database, collection: 'items', pipelineEjson: '[]', fullDocument: 'updateLookup', owner,
  });
  await pollChangeStream(registry, streamId, 1);
  const closing = registry.dispose();
  try {
    expect(registry.size).toBe(0);
    await expect(pollChangeStream(registry, streamId, 1)).rejects.toMatchObject({ category: 'CursorNotFound' });
  } finally {
    release();
    await closing;
  }
  expect(cursor.closed).toBe(true);
});
