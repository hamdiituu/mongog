import type { Document } from 'bson';
import { Emitter } from './emitter.js';
import { MongoAPIError, MongoChangeStreamError, MongoInvalidArgumentError, unsupported } from './errors.js';
import { contextFor, envelope, invoke, type Options, type Scope } from './operation.js';

const WATCH_OPTIONS = [
  'fullDocument', 'fullDocumentBeforeChange', 'resumeAfter', 'startAfter', 'startAtOperationTime',
  'maxAwaitTimeMS', 'batchSize', 'collation', 'comment', 'showExpandedEvents',
] as const;

/** Change stream whose server cursor and resume logic live in Rust. */
export class ChangeStream extends Emitter {
  static readonly RESPONSE = 'response';
  static readonly MORE = 'more';
  static readonly INIT = 'init';
  static readonly CLOSE = 'close';
  static readonly CHANGE = 'change';
  static readonly END = 'end';
  static readonly ERROR = 'error';
  static readonly RESUME_TOKEN_CHANGED = 'resumeTokenChanged';

  readonly pipeline: Document[];
  readonly options: Options;
  resumeToken: unknown;
  #closed = false;
  #opening: Promise<number> | undefined;
  #stream: number | undefined;
  #buffer: Document[] = [];
  #mode: 'iterator' | 'emitter' | undefined;

  constructor(
    readonly parent: unknown,
    private readonly scope: Scope,
    private readonly target: { db?: string; collection?: string },
    pipeline: Document[] = [],
    options: Options = {},
  ) {
    super();
    if (!Array.isArray(pipeline)) throw new MongoInvalidArgumentError('Argument "pipeline" must be an array of aggregation stages');
    this.pipeline = pipeline;
    this.options = options;
    this.resumeToken = options.resumeAfter ?? options.startAfter ?? null;
  }

  get closed(): boolean { return this.#closed; }
  bufferedCount(): number { return this.#buffer.length; }

  #open(): Promise<number> {
    this.#opening ??= (async () => {
      const options: Document = {};
      for (const key of WATCH_OPTIONS) {
        if (this.options[key] !== undefined && this.options[key] !== 'default') options[key] = this.options[key];
      }
      const { deadline: _deadline, ...context } = contextFor(this.scope, this.options);
      const reply = await invoke('streamOpen', {
        ...await envelope(context, this.target.db ?? 'admin'),
        scope: this.target.collection ? 'collection' : this.target.db ? 'database' : 'client',
        ...(this.target.collection ? { collection: this.target.collection } : {}),
        pipeline: this.pipeline,
        options,
      }, this.scope.bson);
      this.#stream = Number(reply.stream);
      this.emit(ChangeStream.INIT);
      return this.#stream;
    })();
    return this.#opening;
  }

  async #poll(): Promise<Document | null> {
    if (this.#buffer.length > 0) return this.#buffer.shift()!;
    if (this.#closed) throw new MongoAPIError('ChangeStream is closed');
    const stream = await this.#open();
    const reply = await invoke('streamNext', { stream }, this.scope.bson).catch(async (error: unknown) => {
      if (this.#closed) throw new MongoAPIError('ChangeStream is closed');
      await this.close();
      throw error;
    });
    if (reply.resumeToken) this.resumeToken = reply.resumeToken;
    if (reply.alive === false) await this.close();
    return (reply.event as Document | undefined) ?? null;
  }

  #claim(mode: 'iterator' | 'emitter'): void {
    if (this.#mode && this.#mode !== mode) {
      throw new MongoAPIError('ChangeStream cannot be used as an EventEmitter after being used as an iterator, or the reverse');
    }
    this.#mode = mode;
  }

  async #wait(): Promise<Document> {
    for (;;) {
      const event = await this.#poll();
      if (event) return event;
      if (this.#closed) throw new MongoChangeStreamError('ChangeStream is closed');
    }
  }

  async hasNext(): Promise<boolean> {
    this.#claim('iterator');
    this.#buffer.unshift(await this.#wait());
    return true;
  }
  async next(): Promise<Document> {
    this.#claim('iterator');
    return this.#wait();
  }
  async tryNext(): Promise<Document | null> {
    this.#claim('iterator');
    return this.#poll();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Document, void, void> {
    try {
      while (!this.#closed) yield await this.next();
    } finally {
      await this.close();
    }
  }

  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === ChangeStream.CHANGE && this.#mode !== 'emitter') {
      this.#claim('emitter');
      void this.#pump();
    }
    return this;
  }

  async #pump(): Promise<void> {
    try {
      while (!this.#closed && this.listenerCount(ChangeStream.CHANGE) > 0) {
        const event = await this.#poll();
        if (event) this.emit(ChangeStream.CHANGE, event);
      }
    } catch (error) {
      if (!this.#closed || this.listenerCount(ChangeStream.ERROR) > 0) this.emit(ChangeStream.ERROR, error);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const stream = await this.#opening?.catch(() => undefined);
    if (stream !== undefined) await invoke('streamClose', { stream });
    this.emit(ChangeStream.CLOSE);
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }
  stream(): never { return unsupported('changeStream.stream()'); }
}
