import type { Document } from 'bson';
import {
  assertReplacement, assertUpdate, BulkOperation, deleteEntry, executeBulk, hintField, idOf, modelOperation,
  OrderedBulkOperation, prepareInsert, sendWrites, UnorderedBulkOperation, updateEntry, type BulkWriteResult,
} from './bulk.js';
import { ChangeStream } from './change-stream.js';
import type { ReadConcern, ReadPreference, WriteConcern } from './concerns.js';
import { AggregationCursor, CommandCursor, FindCursor, ListIndexesCursor, namespace, type Namespace } from './cursor.js';
import { MongoAPIError, MongoInvalidArgumentError, MongoServerError } from './errors.js';
import {
  assertWriteReply, contextFor, defined, inherit, isAcknowledged, keySpec, readFields, runCommand, writeFields,
  type CommandContext, type Options, type Scope,
} from './operation.js';
import type { Db } from './db.js';

const NAMESPACE_NOT_FOUND = 26;

const INDEX_OPTIONS = [
  'unique', 'partialFilterExpression', 'sparse', 'hidden', 'expireAfterSeconds', 'storageEngine', 'version',
  'weights', 'default_language', 'language_override', 'textIndexVersion', '2dsphereIndexVersion', 'bits', 'min',
  'max', 'bucketSize', 'wildcardProjection', 'collation', 'background', 'prepareUnique', 'v',
] as const;

const isMissing = (error: unknown): boolean => error instanceof MongoServerError && error.code === NAMESPACE_NOT_FOUND;

function indexSpec(spec: unknown, options: Options): Document {
  const key = keySpec(spec);
  const name = options.name ?? [...key].map(([field, value]) => `${field}_${String(value)}`).join('_');
  return { name, key, ...defined(options, INDEX_OPTIONS) };
}

export class Collection {
  readonly #db: Db;
  readonly #name: string;
  readonly #options: Options;
  readonly scope: Scope;

  constructor(db: Db, name: string, options: Options = {}) {
    if (typeof name !== 'string' || name === '') throw new MongoInvalidArgumentError('Collection names cannot be empty');
    if (name.includes('..')) throw new MongoInvalidArgumentError('Collection names cannot be empty');
    this.#db = db;
    this.#name = name;
    this.#options = options;
    this.scope = inherit(db.scope, options);
    Object.defineProperty(this, 'scope', { enumerable: false });
  }

  get dbName(): string { return this.#db.databaseName; }
  get collectionName(): string { return this.#name; }
  get namespace(): string { return `${this.dbName}.${this.#name}`; }
  get fullNamespace(): Namespace { return namespace(this.dbName, this.#name); }
  get readConcern(): ReadConcern | undefined { return this.scope.readConcern; }
  get readPreference(): ReadPreference | undefined { return this.scope.readPreference; }
  get writeConcern(): WriteConcern | undefined { return this.scope.writeConcern; }
  get bsonOptions(): Options { return this.scope.bson; }
  get timeoutMS(): number | undefined { return this.scope.timeoutMS; }
  get hint(): unknown { return this.#options.hint; }
  set hint(value: unknown) { this.#options.hint = value; }

  #run(command: Document, options: Options): Promise<Document> {
    return runCommand(contextFor(this.scope, options), this.dbName, command);
  }
  /** Schema and index changes always go to the primary. */
  #write(command: Document, options: Options): Promise<Document> {
    const context = { ...contextFor(this.scope, options), readPreference: undefined };
    return runCommand(context, this.dbName, { ...command, ...writeFields(context) });
  }
  async #writes(kind: 'insert' | 'update' | 'delete', entry: Document, options: Options): Promise<[Document, boolean]> {
    const context: CommandContext = { ...contextFor(this.scope, options), readPreference: undefined };
    const reply = await sendWrites(context, this.dbName, this.#name, kind, [entry], options);
    return [assertWriteReply(reply), isAcknowledged(context)];
  }

  // Inserts and bulk writes ---------------------------------------------------

  async insertOne(document: Document, options: Options = {}): Promise<Document> {
    const prepared = prepareInsert(document, options);
    const [, acknowledged] = await this.#writes('insert', prepared, options);
    return { acknowledged, insertedId: idOf(prepared) };
  }
  async insertMany(documents: Document[], options: Options = {}): Promise<Document> {
    if (!Array.isArray(documents)) throw new MongoInvalidArgumentError('Argument "docs" must be an array of documents');
    const result = await this.bulkWrite(documents.map((document) => ({ insertOne: { document } })), options);
    return {
      acknowledged: isAcknowledged(contextFor(this.scope, options)),
      insertedCount: result.insertedCount,
      insertedIds: result.insertedIds,
    };
  }
  async bulkWrite(operations: Document[], options: Options = {}): Promise<BulkWriteResult> {
    if (!Array.isArray(operations)) throw new MongoInvalidArgumentError('Argument "operations" must be an array of documents');
    if (operations.length === 0) throw new MongoInvalidArgumentError('Invalid BulkOperation, Batch cannot be empty');
    const prepared = operations.map((model, index) => modelOperation(model, index, options));
    return executeBulk(this.scope, this.dbName, this.#name, prepared, options);
  }
  initializeOrderedBulkOp(options: Options = {}): BulkOperation {
    return new OrderedBulkOperation(this.scope, this.dbName, this.#name, { ...options, ordered: true });
  }
  initializeUnorderedBulkOp(options: Options = {}): BulkOperation {
    return new UnorderedBulkOperation(this.scope, this.dbName, this.#name, { ...options, ordered: false });
  }

  // Updates and deletes -------------------------------------------------------

  async #update(entry: Document, options: Options): Promise<Document> {
    const [reply, acknowledged] = await this.#writes('update', entry, options);
    const upserted = (reply.upserted ?? []) as Array<{ _id: unknown }>;
    return {
      acknowledged,
      modifiedCount: Number(reply.nModified ?? reply.n ?? 0),
      upsertedId: upserted.length > 0 ? upserted[0]!._id : null,
      upsertedCount: upserted.length,
      matchedCount: upserted.length > 0 ? 0 : Number(reply.n ?? 0),
    };
  }
  async updateOne(filter: Document, update: unknown, options: Options = {}): Promise<Document> {
    assertUpdate(update);
    return this.#update(updateEntry(filter ?? {}, update, false, options), options);
  }
  async updateMany(filter: Document, update: unknown, options: Options = {}): Promise<Document> {
    assertUpdate(update);
    return this.#update(updateEntry(filter ?? {}, update, true, options), options);
  }
  async replaceOne(filter: Document, replacement: Document, options: Options = {}): Promise<Document> {
    assertReplacement(replacement);
    return this.#update(updateEntry(filter ?? {}, replacement, false, options), options);
  }
  async #delete(filter: Document, single: boolean, options: Options): Promise<Document> {
    const [reply, acknowledged] = await this.#writes('delete', deleteEntry(filter ?? {}, single, options), options);
    return { acknowledged, deletedCount: Number(reply.n ?? 0) };
  }
  async deleteOne(filter: Document = {}, options: Options = {}): Promise<Document> {
    return this.#delete(filter, true, options);
  }
  async deleteMany(filter: Document = {}, options: Options = {}): Promise<Document> {
    return this.#delete(filter, false, options);
  }

  async #findAndModify(fields: Document, filter: Document, options: Options): Promise<unknown> {
    if (typeof filter !== 'object' || filter === null) throw new MongoInvalidArgumentError('Argument "filter" must be an object');
    const sort = keySpec(options.sort);
    const reply = await this.#write({
      findAndModify: this.#name,
      query: filter,
      ...fields,
      ...(sort.size > 0 ? { sort } : {}),
      ...(options.projection ? { fields: options.projection } : {}),
      ...defined(options, ['maxTimeMS', 'collation', 'bypassDocumentValidation', 'let', 'comment', 'arrayFilters']),
      ...hintField(options),
    }, options);
    return options.includeResultMetadata ? reply : reply.value ?? null;
  }
  async findOneAndDelete(filter: Document, options: Options = {}): Promise<unknown> {
    return this.#findAndModify({ remove: true }, filter, options);
  }
  async findOneAndReplace(filter: Document, replacement: Document, options: Options = {}): Promise<unknown> {
    assertReplacement(replacement);
    return this.#findAndModify(changed(replacement, options), filter, options);
  }
  async findOneAndUpdate(filter: Document, update: unknown, options: Options = {}): Promise<unknown> {
    assertUpdate(update);
    return this.#findAndModify(changed(update, options), filter, options);
  }

  // Reads ---------------------------------------------------------------------

  find(filter: Document = {}, options: Options = {}): FindCursor {
    return new FindCursor(this.scope, this.fullNamespace, filter, options);
  }
  async findOne(filter: Document = {}, options: Options = {}): Promise<unknown> {
    const { batchSize: _batchSize, noCursorTimeout: _noCursorTimeout, ...rest } = options;
    const cursor = this.find(filter, { ...rest, limit: 1, singleBatch: true });
    try {
      return await cursor.next() ?? null;
    } finally {
      await cursor.close();
    }
  }
  aggregate(pipeline: Document[] = [], options: Options = {}): AggregationCursor {
    return new AggregationCursor(this.scope, this.fullNamespace, pipeline, options);
  }
  async countDocuments(filter: Document = {}, options: Options = {}): Promise<number> {
    const pipeline: Document[] = [{ $match: filter }];
    if (typeof options.skip === 'number') pipeline.push({ $skip: options.skip });
    if (typeof options.limit === 'number') pipeline.push({ $limit: options.limit });
    pipeline.push({ $group: { _id: 1, n: { $sum: 1 } } });
    const { skip: _skip, limit: _limit, ...rest } = options;
    const cursor = this.aggregate(pipeline, rest);
    try {
      return Number((await cursor.next() as Document | null)?.n ?? 0);
    } finally {
      await cursor.close();
    }
  }
  async estimatedDocumentCount(options: Options = {}): Promise<number> {
    const context = contextFor(this.scope, options);
    const reply = await runCommand(context, this.dbName, {
      count: this.#name, ...defined(options, ['maxTimeMS', 'comment']), ...readFields(context),
    });
    return Number(reply.n ?? 0);
  }
  async count(filter: Document = {}, options: Options = {}): Promise<number> {
    return this.find(filter, options).count();
  }
  async distinct(key: string, filter: Document = {}, options: Options = {}): Promise<unknown[]> {
    const context = contextFor(this.scope, options);
    const reply = await runCommand(context, this.dbName, {
      distinct: this.#name, key, query: filter,
      ...defined(options, ['maxTimeMS', 'collation', 'comment']), ...hintField(options), ...readFields(context),
    });
    return reply.values as unknown[];
  }
  watch(pipeline: Document[] = [], options: Options = {}): ChangeStream {
    const [stages, settings] = Array.isArray(pipeline) ? [pipeline, options] : [[], pipeline as Options];
    return new ChangeStream(this, this.scope, { db: this.dbName, collection: this.#name }, stages, settings);
  }

  // Indexes -------------------------------------------------------------------

  async createIndex(spec: unknown, options: Options = {}): Promise<string> {
    const [name] = await this.#createIndexes([indexSpec(spec, options)], options);
    return name!;
  }
  async createIndexes(specs: Document[], options: Options = {}): Promise<string[]> {
    return this.#createIndexes(specs.map(({ key, ...rest }) => indexSpec(key, rest)), options);
  }
  async #createIndexes(indexes: Document[], options: Options): Promise<string[]> {
    await this.#write({
      createIndexes: this.#name, indexes, ...defined(options, ['commitQuorum', 'maxTimeMS', 'comment']),
    }, options);
    return indexes.map((index) => String(index.name));
  }
  async dropIndex(name: string, options: Options = {}): Promise<Document> {
    return this.#write({ dropIndexes: this.#name, index: name, ...defined(options, ['maxTimeMS', 'comment']) }, options);
  }
  async dropIndexes(options: Options = {}): Promise<boolean> {
    try {
      await this.dropIndex('*', options);
      return true;
    } catch (error) {
      if (error instanceof MongoServerError) return false;
      throw error;
    }
  }
  listIndexes(options: Options = {}): ListIndexesCursor {
    const source = { listIndexes: this.#name, cursor: options.batchSize ? { batchSize: options.batchSize } : {} };
    return new ListIndexesCursor(this.scope, this.fullNamespace, source, options);
  }
  async indexes(options: Options = {}): Promise<unknown> {
    const indexes = await this.listIndexes(options).toArray() as Document[];
    if (options.full !== false) return indexes;
    return Object.fromEntries(indexes.map(({ name, key }) => [name, Object.entries(key as object)]));
  }
  async indexExists(names: string | string[], options: Options = {}): Promise<boolean> {
    const existing = new Set((await this.listIndexes(options).toArray() as Document[]).map((index) => index.name));
    return (Array.isArray(names) ? names : [names]).every((name) => existing.has(name));
  }
  async indexInformation(options: Options = {}): Promise<unknown> {
    return this.indexes({ ...options, full: options.full ?? false });
  }

  listSearchIndexes(nameOrOptions?: string | Options, options?: Options): AggregationCursor {
    const name = typeof nameOrOptions === 'string' ? nameOrOptions : undefined;
    const settings = options ?? (typeof nameOrOptions === 'object' ? nameOrOptions : {});
    return this.aggregate([{ $listSearchIndexes: name === undefined ? {} : { name } }], settings);
  }
  async createSearchIndex(description: string | Document): Promise<string> {
    const index = typeof description === 'string' ? { name: description, definition: {} } : description;
    const [name] = await this.createSearchIndexes([index]);
    return name!;
  }
  async createSearchIndexes(descriptions: Document[]): Promise<string[]> {
    const reply = await this.#run({ createSearchIndexes: this.#name, indexes: descriptions }, {});
    return ((reply.indexesCreated ?? []) as Document[]).map((index) => String(index.name));
  }
  async dropSearchIndex(name: string): Promise<void> {
    try {
      await this.#run({ dropSearchIndex: this.#name, name }, {});
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  async updateSearchIndex(name: string, definition: Document): Promise<void> {
    await this.#run({ updateSearchIndex: this.#name, name, definition }, {});
  }

  // Collection administration ---------------------------------------------------

  async rename(newName: string, options: Options = {}): Promise<Collection> {
    const context = { ...contextFor(this.scope, options), readPreference: undefined };
    await runCommand(context, 'admin', {
      renameCollection: this.namespace, to: `${this.dbName}.${newName}`, dropTarget: options.dropTarget === true,
      ...writeFields(context),
    });
    return new Collection(this.#db, newName, this.#options);
  }
  async drop(options: Options = {}): Promise<boolean> {
    try {
      await this.#write({ drop: this.#name }, options);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
  async options(options: Options = {}): Promise<Document> {
    const cursor: CommandCursor = this.#db.listCollections({ name: this.#name }, { ...options, nameOnly: false });
    const [info] = await cursor.toArray() as Document[];
    if (!info) throw new MongoAPIError(`collection ${this.namespace} not found`);
    return (info.options ?? {}) as Document;
  }
  async isCapped(options: Options = {}): Promise<boolean> {
    return Boolean((await this.options(options)).capped);
  }
}

function changed(update: unknown, options: Options): Document {
  return { new: options.returnDocument === 'after', upsert: options.upsert === true, update };
}
