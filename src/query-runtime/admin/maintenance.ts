import { randomUUID } from 'node:crypto';
import { EJSON } from 'bson';
import type { Db, Document, MongoClient } from 'mongodb';
import type {
  CollectionProperties, CollectionStats, DatabaseStats, EmptyDatabaseResult,
} from '../../shared/domain/namespaces.js';
import { appError, classifyError } from '../../shared/errors/index.js';
import { parseStrictEjsonDocument } from '../collection/operations.js';
import { assertCollectionNamespace, assertDatabaseName } from '../database/operations.js';
import type { AdminNamespace } from './operations.js';

type ViewDefinition = { viewOn: string; pipelineEjson: string };

function isDocument(value: unknown): value is Document {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function document(text: string, label: string): Document {
  const value = parseStrictEjsonDocument(text, label);
  if (!isDocument(value)) throw appError('Validation', `${label} must be a JSON object.`);
  return value;
}

export function checkPipeline(value: unknown): void {
  if (!Array.isArray(value) || !value.every(isDocument)) {
    throw appError('Validation', 'Pipeline must be an array of documents.');
  }
  for (const stage of value) {
    if ('$out' in stage || '$merge' in stage) {
      throw appError('Validation', 'View pipelines cannot contain $out or $merge.');
    }
    for (const child of [stage.$lookup, stage.$unionWith]) {
      if (isDocument(child) && 'pipeline' in child) checkPipeline(child.pipeline);
    }
    if (isDocument(stage.$facet)) Object.values(stage.$facet).forEach(checkPipeline);
  }
}

function viewOptions(input: ViewDefinition) {
  let pipeline: unknown;
  try { pipeline = EJSON.parse(input.pipelineEjson, { relaxed: false }); }
  catch { throw appError('Validation', 'Pipeline is not valid Extended JSON.'); }
  checkPipeline(pipeline);
  return { viewOn: input.viewOn, pipeline };
}

async function lookup(db: Db, name: string, timeoutMS?: number) {
  const cursor = db.listCollections({ name }, {
    nameOnly: false, promoteValues: false, readPreference: 'primary', timeoutMS,
  });
  try { return await cursor.next(); }
  finally { await cursor.close().catch(() => undefined); }
}

async function sourceInfo(db: Db, name: string, timeoutMS?: number) {
  const info = await lookup(db, name, timeoutMS);
  if (!info) throw appError('NotFound', `Collection "${name}" does not exist.`);
  return info;
}

async function checkTarget(db: Db, name: string, timeoutMS?: number) {
  assertCollectionNamespace(db.databaseName, name);
  if (await lookup(db, name, timeoutMS)) {
    throw appError('Validation', `Collection "${name}" already exists.`);
  }
}

export async function createCollection(client: MongoClient, input: AdminNamespace & ({ optionsEjson?: string } | ViewDefinition)) {
  const db = client.db(input.database);
  const options: Document = 'viewOn' in input ? viewOptions(input)
    : input.optionsEjson?.trim() ? document(input.optionsEjson, 'Options') : {};
  if ('create' in options) throw appError('Validation', 'Options cannot contain a create key.');
  // Integer keys would be enumerated ahead of the command name in JavaScript.
  if (Object.keys(options).some((key) => /^\d+$/.test(key))) {
    throw appError('Validation', 'Options cannot contain numeric keys.');
  }
  if ('pipeline' in options) checkPipeline(options.pipeline);
  await checkTarget(db, input.collection);
  await db.command({ create: input.collection, ...options });
  return { collection: input.collection };
}

async function clear(db: Db, name: string) {
  const { deletedCount } = await db.collection(name).deleteMany({}, { timeoutMS: 0 });
  return { deletedCount };
}

export async function emptyCollection(client: MongoClient, { database, collection }: AdminNamespace) {
  assertCollectionNamespace(database, collection);
  const db = client.db(database);
  const info = await sourceInfo(db, collection, 0);
  if (info.type === 'view') throw appError('Validation', 'Cannot empty a view.');
  return clear(db, collection);
}

export async function emptyDatabase(client: MongoClient, { database }: { database: string }): Promise<EmptyDatabaseResult> {
  assertDatabaseName(database);
  const db = client.db(database);
  const collections: string[] = [];
  for await (const info of db.listCollections({}, { nameOnly: true, timeoutMS: 0, readPreference: 'primary' })) {
    if (info.type === 'collection' && !info.name.startsWith('system.')) collections.push(info.name);
  }
  const result: EmptyDatabaseResult = { deletedCount: 0, failedCount: 0, results: [] };
  for (const collection of collections.sort()) {
    try {
      const { deletedCount } = await clear(db, collection);
      result.deletedCount += deletedCount;
      result.results.push({ collection, deletedCount });
    } catch (error) {
      result.failedCount++;
      result.results.push({ collection, deletedCount: 0, error: classifyError(error) });
    }
  }
  return result;
}

export async function duplicateCollection(client: MongoClient, input: AdminNamespace & { newName: string; copyDocuments: boolean }) {
  const { database, collection, newName } = input;
  const db = client.db(database);
  assertCollectionNamespace(database, collection);
  const info = await sourceInfo(db, collection, 0);
  if (info.type !== 'collection' || info.options?.timeseries) {
    throw appError('Validation', 'Cannot duplicate views or time-series collections.');
  }
  await checkTarget(db, newName, 0);
  const source = db.collection(collection);
  const indexes: Document[] = [];
  for await (const index of source.listIndexes({ timeoutMS: 0, promoteValues: false, readPreference: 'primary' })) {
    if (index.name === '_id_' || index.clustered) continue;
    const spec: Document = { ...index };
    delete spec.v;
    delete spec.ns;
    indexes.push(spec);
  }

  // Publish only when complete. A concurrent creator of newName can neither
  // receive our writes nor lose its collection to failure cleanup.
  const target = `mongog_copy_${randomUUID()}`;
  await db.command({ create: target, ...info.options }, { timeoutMS: 0 });
  try {
    if (input.copyDocuments) {
      await db.command({
        aggregate: collection, cursor: {}, bypassDocumentValidation: true,
        pipeline: [{ $merge: { into: target, whenMatched: 'fail', whenNotMatched: 'insert' } }],
      }, { timeoutMS: 0 });
    }
    if (indexes.length) await db.command({ createIndexes: target, indexes }, { timeoutMS: 0 });
    await client.db('admin').command({
      renameCollection: `${database}.${target}`, to: `${database}.${newName}`, dropTarget: false,
    }, { timeoutMS: 0 });
  } catch (error) {
    await db.command({ drop: target }, { timeoutMS: 0 }).catch(() => undefined);
    throw error;
  }
  return { collection: newName };
}

export function sumStats(rows: Document[]): CollectionStats {
  const stats = { documents: 0, dataSize: 0, avgDocumentSize: 0, storageSize: 0, indexes: 0, totalIndexSize: 0 };
  for (const { storageStats: row } of rows) {
    stats.documents += Number(row.count ?? 0);
    stats.dataSize += Number(row.size ?? 0);
    stats.storageSize += Number(row.storageSize ?? 0);
    stats.indexes += Number(row.nindexes ?? 0);
    stats.totalIndexSize += Number(row.totalIndexSize ?? 0);
  }
  if (stats.documents) stats.avgDocumentSize = stats.dataSize / stats.documents;
  return stats;
}

export async function collectionProperties(client: MongoClient, { database, collection }: AdminNamespace): Promise<CollectionProperties> {
  const db = client.db(database);
  const info = await sourceInfo(db, collection);
  const optionsEjson = EJSON.stringify(info.options ?? {}, { relaxed: false });
  if (info.type === 'view') return { type: info.type, optionsEjson };
  const rows: Document[] = [];
  for await (const row of db.collection(collection).aggregate([{ $collStats: { storageStats: {} } }])) rows.push(row);
  return { type: info.type ?? 'collection', optionsEjson, stats: sumStats(rows) };
}

export async function databaseStats(client: MongoClient, { database }: { database: string }): Promise<DatabaseStats> {
  const { collections, views, objects, dataSize, storageSize, indexes, indexSize } =
    await client.db(database).command({ dbStats: 1 });
  return { collections, views: views ?? 0, objects, dataSize, storageSize, indexes, indexSize };
}

export async function setValidation(client: MongoClient, input: AdminNamespace & {
  validatorEjson: string; validationLevel: string; validationAction: string;
}) {
  const { database, collection, validatorEjson, validationLevel, validationAction } = input;
  const validator = validatorEjson.trim() ? document(validatorEjson, 'Validator') : {};
  await client.db(database).command({ collMod: collection, validator, validationLevel, validationAction });
  return { updated: true };
}

export async function updateView(client: MongoClient, input: AdminNamespace & ViewDefinition) {
  await client.db(input.database).command({ collMod: input.collection, ...viewOptions(input) });
  return { updated: true };
}

export async function setIndexHidden(client: MongoClient, input: AdminNamespace & { name: string; hidden: boolean }) {
  const { database, collection, name, hidden } = input;
  if (name === '_id_') throw appError('Validation', 'The required _id_ index cannot be hidden.');
  await client.db(database).command({ collMod: collection, index: { name, hidden } });
  return { updated: true };
}
