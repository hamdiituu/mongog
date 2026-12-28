import type { Document } from 'bson';
import { ChangeStream } from './change-stream.js';
import { Collection } from './collection.js';
import type { ReadConcern, WriteConcern } from './concerns.js';
import { ReadPreference } from './concerns.js';
import { AggregationCursor, ListCollectionsCursor, namespace, RunCommandCursor } from './cursor.js';
import { MongoInvalidArgumentError, MongoRuntimeError, MongoServerError } from './errors.js';
import { contextFor, defined, inherit, runCommand, withFields, writeFields, type Options, type Scope } from './operation.js';
import type { MongoClient } from './client.js';

const CREATE_OPTIONS = [
  'capped', 'autoIndexId', 'size', 'max', 'storageEngine', 'validator', 'validationLevel', 'validationAction',
  'indexOptionDefaults', 'viewOn', 'pipeline', 'collation', 'comment', 'timeseries', 'expireAfterSeconds',
  'clusteredIndex', 'changeStreamPreAndPostImages', 'encryptedFields', 'maxTimeMS',
] as const;

const PROFILING_LEVELS = ['off', 'slow_only', 'all'];

export class Db {
  static readonly SYSTEM_NAMESPACE_COLLECTION = 'system.namespaces';
  static readonly SYSTEM_INDEX_COLLECTION = 'system.indexes';
  static readonly SYSTEM_PROFILE_COLLECTION = 'system.profile';
  static readonly SYSTEM_USER_COLLECTION = 'system.users';
  static readonly SYSTEM_COMMAND_COLLECTION = '$cmd';
  static readonly SYSTEM_JS_COLLECTION = 'system.js';

  readonly client: MongoClient;
  readonly scope: Scope;
  readonly #name: string;
  readonly #options: Options;

  constructor(client: MongoClient, name: string, options: Options = {}) {
    if (typeof name !== 'string' || name === '') throw new MongoInvalidArgumentError('Database name must be a non-empty string');
    if (/[ .$/\\]/u.test(name)) throw new MongoInvalidArgumentError(`Database names cannot contain the character in "${name}"`);
    this.client = client;
    this.#name = name;
    this.#options = options;
    this.scope = inherit(client.scope, options);
    for (const key of ['client', 'scope']) Object.defineProperty(this, key, { enumerable: false });
  }

  get databaseName(): string { return this.#name; }
  get namespace(): string { return this.#name; }
  get options(): Options { return this.#options; }
  get secondaryOk(): boolean { return this.readPreference.secondaryOk(); }
  get readConcern(): ReadConcern | undefined { return this.scope.readConcern; }
  get readPreference(): ReadPreference { return this.scope.readPreference ?? ReadPreference.primary; }
  get writeConcern(): WriteConcern | undefined { return this.scope.writeConcern; }
  get bsonOptions(): Options { return this.scope.bson; }
  get timeoutMS(): number | undefined { return this.scope.timeoutMS; }

  collection(name: string, options: Options = {}): Collection { return new Collection(this, name, options); }
  admin(): Admin { return new Admin(this); }

  /** Commands use their own read preference only, like the driver. */
  async command(command: Document, options: Options = {}): Promise<Document> {
    const context = {
      ...contextFor(this.scope, options),
      readPreference: ReadPreference.fromOptions(options),
    };
    return runCommand(context, this.#name, withFields(command, defined(options, ['maxTimeMS', 'comment'])));
  }
  runCursorCommand(command: Document, options: Options = {}): RunCommandCursor {
    return new RunCommandCursor(this.scope, namespace(this.#name), command, options);
  }
  aggregate(pipeline: Document[] = [], options: Options = {}): AggregationCursor {
    return new AggregationCursor(this.scope, namespace(this.#name), pipeline, options);
  }
  watch(pipeline: Document[] = [], options: Options = {}): ChangeStream {
    const [stages, settings] = Array.isArray(pipeline) ? [pipeline, options] : [[], pipeline as Options];
    return new ChangeStream(this, this.scope, { db: this.#name }, stages, settings);
  }

  async #write(command: Document, options: Options): Promise<Document> {
    const context = { ...contextFor(this.scope, options), readPreference: undefined };
    return runCommand(context, this.#name, { ...command, ...writeFields(context) });
  }

  async createCollection(name: string, options: Options = {}): Promise<Collection> {
    await this.#write({ create: name, ...defined(options, CREATE_OPTIONS) }, options);
    return this.collection(name, options);
  }
  listCollections(filter: Document = {}, options: Options = {}): ListCollectionsCursor {
    return new ListCollectionsCursor(this.scope, namespace(this.#name), {
      listCollections: 1,
      filter,
      cursor: options.batchSize ? { batchSize: options.batchSize } : {},
      nameOnly: options.nameOnly === true,
      ...defined(options, ['authorizedCollections']),
    }, options);
  }
  async collections(options: Options = {}): Promise<Collection[]> {
    const infos = await this.listCollections({}, { ...options, nameOnly: true }).toArray() as Document[];
    return infos.filter(({ name }) => !String(name).includes('$')).map(({ name }) => this.collection(String(name)));
  }
  async stats(options: Options = {}): Promise<Document> {
    return this.command({ dbStats: 1, ...defined(options, ['scale']) }, options);
  }
  async renameCollection(from: string, to: string, options: Options = {}): Promise<Collection> {
    return this.collection(from).rename(to, options);
  }
  async dropCollection(name: string, options: Options = {}): Promise<boolean> {
    return this.collection(name).drop(options);
  }
  async dropDatabase(options: Options = {}): Promise<boolean> {
    await this.#write({ dropDatabase: 1 }, options);
    return true;
  }
  async createIndex(name: string, spec: unknown, options: Options = {}): Promise<string> {
    return this.collection(name).createIndex(spec, options);
  }
  async indexInformation(name: string, options: Options = {}): Promise<unknown> {
    return this.collection(name).indexInformation(options);
  }
  async removeUser(username: string, options: Options = {}): Promise<boolean> {
    await this.#write({ dropUser: username }, options);
    return true;
  }
  async setProfilingLevel(level: string, options: Options = {}): Promise<string> {
    const profile = PROFILING_LEVELS.indexOf(level);
    if (profile < 0) throw new MongoInvalidArgumentError(`Profiling level must be one of "${PROFILING_LEVELS.join(', ')}"`);
    await this.command({ profile }, options);
    return level;
  }
  async profilingLevel(options: Options = {}): Promise<string> {
    const level = PROFILING_LEVELS[Number((await this.command({ profile: -1 }, options)).was)];
    if (!level) throw new MongoRuntimeError('Illegal profiling level value');
    return level;
  }
}

export class Admin {
  constructor(private readonly db: Db) {
    Object.defineProperty(this, 'db', { enumerable: false });
  }
  async command(command: Document, options: Options = {}): Promise<Document> {
    return this.db.client.db('admin').command(command, options);
  }
  async buildInfo(options: Options = {}): Promise<Document> { return this.command({ buildInfo: 1 }, options); }
  async serverInfo(options: Options = {}): Promise<Document> { return this.command({ buildInfo: 1 }, options); }
  async serverStatus(options: Options = {}): Promise<Document> { return this.command({ serverStatus: 1 }, options); }
  async ping(options: Options = {}): Promise<Document> { return this.command({ ping: 1 }, options); }
  async replSetGetStatus(options: Options = {}): Promise<Document> { return this.command({ replSetGetStatus: 1 }, options); }
  async listDatabases(options: Options = {}): Promise<Document> {
    return this.command({ listDatabases: 1, ...defined(options, ['filter', 'nameOnly', 'authorizedDatabases']) }, options);
  }
  async removeUser(username: string, options: Options = {}): Promise<boolean> {
    return this.db.client.db('admin').removeUser(username, options);
  }
  async validateCollection(name: string, options: Options = {}): Promise<Document> {
    const reply = await this.db.command({ validate: name, ...defined(options, ['background', 'full', 'scandata']) }, options);
    if (reply.valid === false) throw new MongoServerError({ errmsg: `Error: invalid collection ${name}`, ...reply });
    return reply;
  }
}
