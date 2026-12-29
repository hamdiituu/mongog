import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EJSON } from 'bson';
import type { MongoClient } from 'mongodb';
import { ExecutionEngine } from '../../../src/query-runtime/engine/execute.js';
import { CursorRegistry } from '../../../src/query-runtime/registry/cursors.js';
import { useMongoIntegrationSuite } from '../fixtures/mongo.js';
import { executeAndCollect } from './helpers/execution.js';

const suite = useMongoIntegrationSuite('shell-helpers');
const database = suite.databaseName;
const registry = new CursorRegistry();
const engine = new ExecutionEngine(registry);
let client: MongoClient;
const run = (source: string, readOnly = false) =>
  executeAndCollect(engine, client, registry, database, source, { pageSize: 5, readOnly });

async function scalars(source: string, readOnly = false) {
  const result = await run(source, readOnly);
  expect(result.errors).toEqual([]);
  return result.results.map(({ result }) => {
    if (result.kind !== 'scalar') return expect.unreachable(result.kind);
    return EJSON.parse(result.value.ejson);
  });
}

beforeAll(async () => {
  client = await suite.newClient(suite.standaloneUri);
  await client.db(database).collection('users').insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
  await client.db(database).collection('users').createIndex({ n: 1 });
  await client.db(`${database}_my-db`).collection('other').insertOne({ here: true });
});
afterAll(() => registry.dispose());

describe('shell commands and helpers', () => {
  it('switches databases and lists names on a read-only connection', async () => {
    const [collections, switched, name, found, databases] = await scalars(`
      show collections
      use ${database}_my-db
      db.getName();
      db.other.findOne().here
      show dbs
    `, true);
    expect(collections).toEqual([{ name: 'users', type: 'collection' }]);
    expect(switched).toBe(`switched to db ${database}_my-db`);
    expect(name).toBe(`${database}_my-db`);
    expect(found).toBe(true);
    expect((databases as Array<{ name: string }>).map((item) => item.name)).toContain(database);
  });

  it('answers the other subjects and server helpers', async () => {
    const [users, roles, profile, ...rest] = await scalars(`
      show users
      show roles
      show profile
      version() === db.version();
      db.hello().ok;
      db.serverStatus().ok;
      db.hostInfo().ok;
      Array.isArray(db.currentOp(true).inprog);
      db.getUsers();
      EJSON.parse(EJSON.stringify({ a: [1] }));
    `, true);
    expect(users).toEqual([]);
    expect((roles as Array<{ role: string }>).some((item) => item.role === 'read')).toBe(true);
    expect(profile).toEqual([]);
    expect(rest).toEqual([true, 1, 1, 1, true, [], { a: [1] }]);
  });

  it('inspects collections and explains commands', async () => {
    expect(await scalars(`
      const c = db.users;
      c.dataSize() > 0 && c.storageSize() >= 0 && c.totalIndexSize() > 0;
      c.totalSize() >= c.totalIndexSize();
      c.validate(true).valid;
      c.find({ n: 2 }).explain("executionStats").executionStats.nReturned;
      c.explain("executionStats").find({ n: 2 }).executionStats.nReturned;
      c.explain("executionStats").count({ n: 2 }).executionStats.totalDocsExamined;
      typeof c.explain().distinct("n").queryPlanner;
      typeof c.explain().aggregate([{ $match: { n: 1 } }]);
      c.explain("executionStats").remove({}).executionStats.executionSuccess;
      typeof c.explain().update({ n: 1 }, { $set: { n: 9 } }, { multi: true }).queryPlanner;
      c.count();
    `)).toEqual([true, true, true, 1, 1, 0, 'object', 'object', true, 'object', 3]);
  });

  it('creates views and hides indexes', async () => {
    expect(await scalars(`
      db.createView("small", "users", { $match: { n: { $lt: 3 } } }).ok;
      db.small.count();
      db.users.hideIndex("n_1").ok;
      db.users.getIndexes().find(index => index.name === "n_1").hidden;
      db.users.unhideIndex({ n: 1 }).ok;
    `)).toEqual([1, 2, 1, true, 1]);
  });

  it.each([
    'db.createView("v", "users")', 'db.users.hideIndex("n_1")', 'db.killOp(1)', 'db.users.validate()',
    'db.users.explain().remove({})',
  ])('blocks %s on a read-only connection', async (source) => {
    const { errors } = await run(source, true);
    expect(errors[0]?.category).toBe('ReadOnlyProtection');
  });

  it('sleeps, and stops sleeping when the time runs out', async () => {
    expect(await scalars('const start = Date.now(); sleep(120); Date.now() - start >= 115;')).toEqual([true]);
    const started = Date.now();
    const out = await executeAndCollect(engine, client, registry, database, 'sleep(20000);', { timeoutMS: 200 });
    expect(out.results).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
