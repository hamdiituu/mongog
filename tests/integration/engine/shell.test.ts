import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EJSON } from 'bson';
import type { MongoClient } from 'mongodb';
import { translateSql } from '../../../src/features/sql-translator/index.js';
import { ExecutionEngine } from '../../../src/query-runtime/engine/execute.js';
import { CursorRegistry } from '../../../src/query-runtime/registry/cursors.js';
import { useMongoIntegrationSuite } from '../fixtures/mongo.js';
import { executeAndCollect } from './helpers/execution.js';

const suite = useMongoIntegrationSuite('shell');
const database = suite.databaseName;
const registry = new CursorRegistry();
const engine = new ExecutionEngine(registry);
let client: MongoClient;
const run = (source: string, readOnly = false) =>
  executeAndCollect(engine, client, registry, database, source, { pageSize: 1, readOnly });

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
  await client.db(database).collection('ai_uses').insertMany([
    { label: 'a', n: 1 }, { label: 'b', n: 2 }, { label: 'c', n: 3 },
  ]);
});
afterAll(() => registry.dispose());

describe('shell queries', () => {
  it.each([
    'db.ai_uses.find()',
    'db.getCollection("ai_uses").find({}).sort({n:1}).pretty()',
    'db["ai_uses"].find({}).projection({label:1}).limit(3)',
    'db.getSiblingDB(db.getName()).ai_uses.aggregate({$match:{}}, {$sort:{n:1}}).pretty()',
    translateSql('SELECT * FROM ai_uses ORDER BY n').mongosh,
    translateSql('SELECT label FROM ai_uses ORDER BY label').mongosh,
  ])('captures and pages %s', async source => {
    const output = await run('const x = 1;\n' + source, true);
    expect(output.errors).toEqual([]);
    expect(output.results).toHaveLength(1);
    expect(output.results[0]?.index).toBe(1);
    const page = output.results[0]!.result;
    if (page.kind !== 'documents') return expect.unreachable(page.kind);
    expect(page.hasMore).toBe(true);
    expect(page.documents).toHaveLength(1);
    expect(EJSON.parse(page.documents[0]!.ejson)).toMatchObject({ label: 'a' });
    const next = await registry.fetchNext(page.cursorId, 1);
    expect(EJSON.parse(next.documents[0]!.ejson)).toMatchObject({ label: 'b' });
  });

  it('uses shell projections, driver options and automatic await side by side', async () => {
    expect(await scalars(`
      const c = db.ai_uses;
      const last = c.findOne({}, {label:1,_id:0}, {sort:{n:-1}});
      last;
      c.find({}, {label:1,_id:0}, {skip:1}).next();
      db.collection("ai_uses").findOne({}, {projection:{label:1,_id:0}, sort:{n:-1}});
      c.find().projection({n:1,_id:0}).sort({n:1}).next();
      c.find().skip(1).limit(1).count(false);
      c.find().skip(1).size();
      const cursor = c.find();
      const first = cursor.next();
      cursor.itcount();
      cursor.hasNext();
      c.count({n:{$gt:1}});
      c.distinct("label", {n:2});
    `, true)).toEqual([{ label: 'c' }, { label: 'b' }, { label: 'c' }, { n: 1 }, 1, 2, 2, false, 2, ['b']]);
  });

  it.each([true, false])('keeps an undefined filter value narrow (read-only: %s)', async readOnly => {
    expect(await scalars(`
      db.ai_uses.aggregate([{$match:{label:undefined}}]).itcount();
      db.runCommand({count:"ai_uses", query:{label:undefined}}).n;
    `, readOnly)).toEqual([0, 0]);
  });

  it('resolves names, introspection and commands on a read-only database', async () => {
    expect(await scalars(`
      const d = await db;
      const printed = print(d);
      d.getName();
      d.app.logs.collectionName;
      d["name with-dots"].collectionName;
      d.getCollection("command").collectionName;
      typeof d.command;
      [d.then, d._hidden, d[Symbol("test")]].every(x => x === undefined);
      d.getCollectionNames().includes("ai_uses");
      d.getCollectionInfos({name:"ai_uses"}, {nameOnly:true})[0].name;
      d.ai_uses.getIndexes()[0].name;
      d.ai_uses.stats().count;
      d.runCommand({count:"ai_uses"}).n;
      d.adminCommand("ping").ok;
    `, true)).toEqual([database, 'app.logs', 'name with-dots', 'command', 'function', true, true, 'ai_uses', '_id_', 3, 3, 1]);
  });

  it('returns driver write results for audit and applies shell write options', async () => {
    const out = await run(`
      const c = db.app.logs;
      c.insert([{_id:1}, {_id:2}]);
      c.update({}, {$set:{n:1}}, {multi:true});
      c.update({_id:1}, {n:3});
      c.save({_id:3, n:4});
      c.save({n:5});
      c.remove({n:1}, true);
      c.remove({n:5}, {justOne:true});
    `);
    expect(out.errors).toEqual([]);
    expect(out.results.map(r => r.result)).toMatchObject([
      { kind:'write', op:'insert', insertedCount:2 },
      { kind:'write', op:'update', modifiedCount:2 },
      { kind:'write', op:'update', modifiedCount:1 },
      { kind:'write', op:'update', upsertedCount:1 },
      { kind:'write', op:'insert', insertedCount:1 },
      { kind:'write', op:'delete', deletedCount:1 },
      { kind:'write', op:'delete', deletedCount:1 },
    ]);
    expect(await scalars(`
      db.app.logs.findAndModify({query:{_id:1}, update:{$inc:{n:1}}, new:true, fields:{n:1,_id:0}});
      db.app.logs.findAndModify({query:{_id:3}, remove:true}).n;
      db.app.logs.renameCollection("name with-dots").ok;
      db["name with-dots"].count();
      db["name with-dots"].drop();
    `)).toEqual([{ n:4 }, 4, 1, 1, true]);
  });

  it.each([
    'const f = db.ai_uses["ins"+"ert"]; f({n:4})',
    'const {update} = db.getCollection("ai_uses"); update({}, {$set:{n:4}}, {multi:true})',
    'const del = db["ai_uses"]["remove"]; del({})',
    'const d = db.getSiblingDB(db.getName()); d.ai_uses["save"]({_id:1})',
    'use(db.getName()).app.logs["insertOne"]({})',
    'db.ai_uses["findAndModify"]({query:{}, remove:true})',
    'db.ai_uses["renameCollection"]("renamed")',
    'db.ai_uses["drop"]()',
    'const f = db.runCommand; f({["ins"+"ert"]:"ai_uses",documents:[{}]})',
    'const f = db.adminCommand; f({["bulk"+"Write"]:1})',
    'const cmd = "dropDatabase"; db.runCommand(cmd)',
    'const p = [{["$"+"out"]:"copy"}]; db.runCommand({aggregate:"ai_uses",pipeline:p,cursor:{}})',
    'const stage = {["$"+"merge"]:"copy"}; db.ai_uses.aggregate({$match:{}},stage)',
    'const f = db.ai_uses.aggregate; f([{["$"+"out"]:"copy"}])',
    'db.ai_uses.aggregate([], {out:"copy"})',
    'db.ai_uses.aggregate([]).match({})["out"]("copy")',
    'db.ai_uses.aggregate([]).addStage({["$"+"merge"]:"copy"})',
    'const c = db.ai_uses.aggregate([]); c.pipeline.push({$out:"copy"}); c',
  ])('guards dynamic operations at execution time: %s', async source => {
    const out = await run(source, true);
    expect(out.errors[0]).toMatchObject({ category:'ReadOnlyProtection', index: expect.any(Number) });
    expect(out.errors[0]!.index).toBeGreaterThanOrEqual(0);
    expect(await client.db(database).collection('ai_uses').countDocuments()).toBe(3);
    expect(await client.db(database).collection('copy').countDocuments()).toBe(0);
  });
});
