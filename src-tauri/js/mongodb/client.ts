import { BSON, type Document } from 'bson';
import { executeClientBulk } from './bulk.js';
import { ChangeStream } from './change-stream.js';
import { ReadConcern, ReadPreference, WriteConcern } from './concerns.js';
import { Db } from './db.js';
import { Emitter } from './emitter.js';
import { MongoInvalidArgumentError } from './errors.js';
import { inherit, invoke, type Options, type Scope } from './operation.js';
import { ClientSession } from './session.js';

let nextClientId = 0;

/** What Rust knows about an already connected client. */
interface ConnectedClient { info: Document; timeoutMS?: number }

export class MongoClient extends Emitter {
  readonly options: Options;
  readonly scope: Scope;
  #database: string | undefined;
  readonly #url: string | undefined;
  #connecting: Promise<Document> | undefined;
  readonly #sessions = new Set<ClientSession>();

  /** Scripts pass a URI; the host wraps the connection that is already open. */
  constructor(source: string | ConnectedClient, options: Options = {}) {
    super();
    this.options = { ...options };
    if (typeof source === 'string') {
      if (!/^mongodb(\+srv)?:\/\//iu.test(source)) {
        throw new MongoInvalidArgumentError('Invalid scheme, expected connection string to start with "mongodb://" or "mongodb+srv://"');
      }
      this.#url = source;
      this.scope = inherit({ clientId: ++nextClientId, bson: {} }, { timeoutMS: 30_000, ...options });
    } else {
      this.#connecting = Promise.resolve(source.info);
      this.#database = source.info.defaultDatabase as string | undefined;
      this.options.hosts = hostAddresses(source.info);
      this.scope = {
        ...clientScope(source.info),
        clientId: 0,
        bson: {},
        ...(source.timeoutMS === undefined ? {} : { timeoutMS: source.timeoutMS }),
      };
    }
    Object.defineProperty(this, 'scope', { enumerable: false });
  }

  get readConcern(): ReadConcern | undefined { return this.scope.readConcern; }
  get writeConcern(): WriteConcern | undefined { return this.scope.writeConcern; }
  get readPreference(): ReadPreference { return this.scope.readPreference ?? ReadPreference.primary; }
  get bsonOptions(): Options { return this.scope.bson; }
  get timeoutMS(): number | undefined { return this.scope.timeoutMS; }

  static async connect(url: string, options?: Options): Promise<MongoClient> {
    return new MongoClient(url, options).connect();
  }

  async connect(): Promise<this> {
    this.#connecting ??= invoke('clientOpen', {
      client: this.scope.clientId, uri: this.#url, options: plainOptions(this.options),
    }).then((info) => {
      this.#database = info.defaultDatabase as string | undefined;
      this.options.hosts = hostAddresses(info);
      Object.assign(this.scope, { ...clientScope(info), ...this.scope });
      return info;
    });
    await this.#connecting;
    return this;
  }

  /** The connection behind the editor belongs to MongoG and stays open. */
  async close(_force?: boolean): Promise<void> {
    await Promise.all([...this.#sessions].map((session) => session.endSession()));
    if (this.#url === undefined || !this.#connecting) return;
    this.#connecting = undefined;
    await invoke('clientClose', { client: this.scope.clientId });
    this.emit('close');
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }

  db(name?: string, options: Options = {}): Db {
    // A client that was never connected opens itself on first use, like the driver.
    if (!this.#connecting) void this.connect().catch(() => undefined);
    return new Db(this, name ?? this.#database ?? databaseFromUrl(this.#url) ?? 'test', options);
  }
  startSession(options: Options = {}): ClientSession {
    const session = new ClientSession(this, this.scope, options);
    this.#sessions.add(session);
    session.once('ended', () => this.#sessions.delete(session));
    return session;
  }
  async withSession<T>(first: Options | ((session: ClientSession) => Promise<T>), second?: (session: ClientSession) => Promise<T>): Promise<T> {
    const body = second ?? first as (session: ClientSession) => Promise<T>;
    const session = this.startSession(second ? first as Options : {});
    try {
      return await body(session);
    } finally {
      await session.endSession();
    }
  }
  watch(pipeline: Document[] = [], options: Options = {}): ChangeStream {
    const [stages, settings] = Array.isArray(pipeline) ? [pipeline, options] : [[], pipeline as Options];
    return new ChangeStream(this, this.scope, {}, stages, settings);
  }
  async bulkWrite(models: Document[], options: Options = {}): Promise<Document> {
    return executeClientBulk(this.scope, models, options);
  }
  appendMetadata(): void { /* Handshake metadata is owned by the Rust driver. */ }
}

/** `client.options.hosts`; credentials never reach JavaScript. */
function hostAddresses(info: Document): Document[] {
  return (info.hosts as string[]).map((address) => {
    const split = address.lastIndexOf(':');
    const [host, port] = [address.slice(0, split), Number(address.slice(split + 1))];
    return Object.defineProperty({ host, port, isIPv6: host.includes(':') }, 'toString', { value: () => address });
  });
}

function clientScope(info: Document): Partial<Scope> {
  const readPreference = ReadPreference.fromOptions(info);
  const readConcern = ReadConcern.fromOptions(info);
  const writeConcern = info.writeConcern ? WriteConcern.fromOptions(info) : undefined;
  return {
    ...(readPreference ? { readPreference } : {}),
    ...(readConcern ? { readConcern } : {}),
    ...(writeConcern ? { writeConcern } : {}),
  };
}

const databaseFromUrl = (url: string | undefined): string | undefined =>
  /^[^:]+:\/\/[^/?]+\/([^?/]+)/u.exec(url ?? '')?.[1];

/** Only data options can cross into Rust (callbacks and loggers cannot). */
function plainOptions(options: Options): Document {
  return BSON.EJSON.deserialize(BSON.EJSON.serialize(
    Object.fromEntries(Object.entries(options).filter(([, value]) => typeof value !== 'function')),
  )) as Document;
}
