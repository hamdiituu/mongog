/**
 * Cursors. Options are collected in JavaScript and sent as one server command
 * on first use; the server-side cursor itself lives in Rust.
 */
import type { Document } from 'bson';
import { CURSOR_FLAGS, CursorTimeoutMode, ReadConcern, ReadPreference } from './concerns.js';
import { Emitter } from './emitter.js';
import {
  MongoAPIError, MongoCursorExhaustedError, MongoCursorInUseError, MongoInvalidArgumentError, MongoTailableCursorError,
  unsupported,
} from './errors.js';
import {
  asOperationTimeout, contextFor, Deadline, defined, envelope, inherit, invoke, keySpec, readFields, runCommand,
  withFields, writeFields, type CommandContext, type Options, type Scope,
} from './operation.js';

export interface Namespace { db: string; collection?: string; toString(): string }

export const namespace = (db: string, collection?: string): Namespace => ({
  db,
  ...(collection === undefined ? {} : { collection }),
  toString: () => (collection === undefined ? db : `${db}.${collection}`),
});

type Transform = (document: unknown) => unknown;

/** Extra getMore settings the Rust side needs up front. */
interface OpenSettings { tailable?: boolean; awaitData?: boolean; getMoreMaxTimeMS?: number }

export abstract class AbstractCursor extends Emitter {
  static readonly CLOSE = 'close';
  readonly namespace: Namespace;
  /** Field names match the driver: `usePerPageTimeout` switches the mode here. */
  cursorOptions: Options & { timeoutMS?: number; timeoutMode?: string };
  initialized = false;
  protected scope: Scope;
  #transform: Transform | undefined;
  #buffer: unknown[] = [];
  #cursorId = 0;
  #serverId: unknown;
  #exhausted = false;
  #killed = false;
  #deadline: Deadline | undefined;

  protected constructor(scope: Scope, target: Namespace, options: Options = {}) {
    super();
    this.scope = inherit(scope, options);
    this.namespace = target;
    const timeoutMS = this.scope.timeoutMS;
    this.cursorOptions = {
      ...options,
      ...(timeoutMS === undefined ? {} : {
        timeoutMS,
        timeoutMode: String(options.timeoutMode ?? (options.tailable ? CursorTimeoutMode.ITERATION : CursorTimeoutMode.LIFETIME)),
      }),
    };
  }

  /** The command that opens this cursor. */
  protected abstract command(context: CommandContext): Document;
  abstract clone(): AbstractCursor;
  protected openSettings(): OpenSettings { return {}; }
  /** False when the command must run on the primary. */
  protected usesReadPreference(): boolean { return true; }

  protected assertFresh(): void {
    if (this.initialized) throw new MongoCursorInUseError('Cursor is already initialized');
  }

  protected context(): CommandContext {
    const { timeoutMS, timeoutMode, session } = this.cursorOptions;
    if (timeoutMode === CursorTimeoutMode.ITERATION) this.#deadline = Deadline.from(timeoutMS);
    else this.#deadline ??= Deadline.from(timeoutMS);
    return {
      scope: this.scope,
      session: session as CommandContext['session'],
      deadline: this.#deadline,
      readPreference: this.usesReadPreference() ? this.scope.readPreference : undefined,
    };
  }

  async #fetch(): Promise<void> {
    const context = this.context();
    const opening = !this.initialized;
    try {
      let reply: Document;
      if (opening) {
        this.initialized = true;
        const perPage = this.cursorOptions.timeoutMode === CursorTimeoutMode.ITERATION;
        const budget = context.deadline && !perPage ? { maxTimeMS: context.deadline.remaining() } : {};
        reply = await invoke('cursorOpen', {
          ...await envelope(context, this.namespace.db),
          command: withFields(this.command(context), budget),
          ...(this.cursorOptions.batchSize ? { batchSize: this.cursorOptions.batchSize } : {}),
          ...this.openSettings(),
        }, this.scope.bson);
      } else {
        reply = await invoke('cursorNext', {
          cursor: this.#cursorId,
          ...(context.deadline ? { timeoutMS: context.deadline.remaining() } : {}),
        }, this.scope.bson);
      }
      this.#cursorId = Number(reply.cursor);
      this.#exhausted = reply.done === true;
      this.#serverId = reply.serverId;
      this.#buffer = reply.batch as unknown[];
    } catch (error) {
      this.#exhausted = true;
      throw asOperationTimeout(error, context);
    }
  }

  /** Next raw document, or null when the cursor (or this poll) is dry. */
  async #pull(wait: boolean): Promise<unknown> {
    if (this.#killed) return null;
    while (this.#buffer.length === 0) {
      if (this.#exhausted) return null;
      const opening = !this.initialized;
      await this.#fetch();
      if (!wait && !opening) break;
    }
    return this.#buffer.length > 0 ? this.#buffer.shift() : null;
  }

  #emit(document: unknown): unknown {
    if (document === null || !this.#transform) return document;
    const value = this.#transform(document);
    if (value === null) {
      throw new MongoAPIError('Cursor returned a `null` document, but the cursor is not exhausted.  Mapping documents to `null` is not supported in the cursor transform.');
    }
    return value;
  }

  get id(): unknown { return this.initialized ? this.#serverId : undefined; }
  get closed(): boolean { return this.#killed || (this.#exhausted && this.#buffer.length === 0); }
  get killed(): boolean { return this.#killed; }
  get loadBalanced(): boolean { return false; }
  get readPreference(): ReadPreference { return this.scope.readPreference ?? ReadPreference.primary; }
  get readConcern(): ReadConcern | undefined { return this.scope.readConcern; }
  bufferedCount(): number { return this.#buffer.length; }
  readBufferedDocuments(count = this.#buffer.length): unknown[] {
    return this.#buffer.splice(0, count).map((document) => this.#emit(document));
  }

  async hasNext(): Promise<boolean> {
    if (this.#killed) return false;
    const document = await this.#pull(true);
    if (document === null) return false;
    this.#buffer.unshift(document);
    return true;
  }

  async next(): Promise<unknown> {
    if (this.#killed) throw new MongoCursorExhaustedError('Cursor is exhausted');
    return this.#emit(await this.#pull(true));
  }

  async tryNext(): Promise<unknown> {
    if (this.#killed) throw new MongoCursorExhaustedError('Cursor is exhausted');
    return this.#emit(await this.#pull(false));
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown, void, void> {
    if (this.closed) return;
    try {
      for (;;) {
        const document = await this.#pull(true);
        if (document === null) return;
        yield this.#emit(document);
      }
    } finally {
      await this.close();
    }
  }

  async forEach(iterator: (document: unknown) => boolean | void): Promise<void> {
    if (typeof iterator !== 'function') throw new MongoInvalidArgumentError('Argument "iterator" must be a function');
    for await (const document of this) if (iterator(document) === false) break;
  }

  async toArray(): Promise<unknown[]> {
    const documents: unknown[] = [];
    for await (const document of this) documents.push(document);
    return documents;
  }

  async close(_options?: Options): Promise<void> {
    if (this.#killed) return;
    this.#killed = true;
    this.#buffer = [];
    if (this.#cursorId && !this.#exhausted) await invoke('cursorClose', { cursor: this.#cursorId });
    this.emit(AbstractCursor.CLOSE);
  }

  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }

  rewind(): void {
    if (this.#cursorId && !this.#exhausted && !this.#killed) void invoke('cursorClose', { cursor: this.#cursorId });
    this.initialized = false;
    this.#buffer = [];
    this.#cursorId = 0;
    this.#exhausted = false;
    this.#killed = false;
    this.#deadline = undefined;
  }

  stream(): never { return unsupported('cursor.stream()'); }

  map(transform: Transform): this {
    this.assertFresh();
    const previous = this.#transform;
    this.#transform = previous ? (document) => transform(previous(document)) : transform;
    return this;
  }

  addCursorFlag(flag: string, value: boolean): this {
    this.assertFresh();
    if (!CURSOR_FLAGS.includes(flag)) throw new MongoInvalidArgumentError(`Flag ${flag} is not one of ${CURSOR_FLAGS.join(',')}`);
    if (typeof value !== 'boolean') throw new MongoInvalidArgumentError(`Flag ${flag} must be a boolean value`);
    this.cursorOptions[flag] = value;
    return this;
  }
  withReadPreference(preference: ReadPreference | string): this {
    this.assertFresh();
    this.scope = inherit(this.scope, { readPreference: preference });
    return this;
  }
  withReadConcern(concern: ReadConcern | string): this {
    this.assertFresh();
    this.scope = inherit(this.scope, { readConcern: concern });
    return this;
  }
  maxTimeMS(value: number): this { return this.set('maxTimeMS', requireNumber('maxTimeMS', value)); }
  batchSize(value: number): this {
    if (this.cursorOptions.tailable) throw new MongoTailableCursorError('Tailable cursor does not support batchSize');
    return this.set('batchSize', requireNumber('batchSize', value));
  }

  protected set(option: string, value: unknown): this {
    this.assertFresh();
    this.cursorOptions[option] = value;
    return this;
  }

  protected copyTo<T extends AbstractCursor>(other: T): T {
    if (this.#transform) other.map(this.#transform);
    return other;
  }

  protected async runExplain(command: Document, verbosity: unknown): Promise<Document> {
    const level = verbosity === undefined || verbosity === true ? 'allPlansExecution'
      : verbosity === false ? 'queryPlanner'
        : typeof verbosity === 'object' ? (verbosity as { verbosity: string }).verbosity : verbosity;
    return runCommand(this.context(), this.namespace.db, { explain: command, verbosity: level });
  }
}

function requireNumber(option: string, value: unknown): number {
  if (typeof value !== 'number') throw new MongoInvalidArgumentError(`Argument for ${option} must be a number`);
  return value;
}

const FIND_FIELDS = [
  'comment', 'max', 'min', 'returnKey', 'showRecordId', 'tailable', 'oplogReplay', 'noCursorTimeout',
  'awaitData', 'allowPartialResults', 'collation', 'allowDiskUse', 'let', 'maxTimeMS',
] as const;

export class FindCursor extends AbstractCursor {
  #filter: Document;

  constructor(scope: Scope, target: Namespace, filter: Document = {}, options: Options = {}) {
    super(scope, target, options);
    this.#filter = filter;
  }

  clone(): FindCursor {
    const copy = new FindCursor(this.scope, this.namespace, this.#filter, { ...this.cursorOptions, session: undefined });
    return this.copyTo(copy);
  }

  protected command(context: CommandContext): Document {
    const options = this.cursorOptions;
    const limit = Number(options.limit ?? 0);
    const sort = keySpec(options.sort);
    const batchSize = Number(options.batchSize ?? 0);
    return {
      find: this.namespace.collection,
      filter: this.#filter,
      ...(sort.size > 0 ? { sort } : {}),
      ...(options.projection ? { projection: projectionOf(options.projection) } : {}),
      ...(options.hint ? { hint: typeof options.hint === 'string' ? options.hint : keySpec(options.hint) } : {}),
      ...(options.skip ? { skip: options.skip } : {}),
      ...(limit ? { limit: Math.abs(limit) } : {}),
      ...(limit < 0 || options.singleBatch ? { singleBatch: true } : {}),
      ...(batchSize ? { batchSize: Math.abs(batchSize) } : {}),
      ...(options.partial ? { allowPartialResults: true } : {}),
      ...defined(options, FIND_FIELDS),
      ...readFields(context),
    };
  }

  protected override openSettings(): OpenSettings {
    const { tailable, awaitData, maxAwaitTimeMS } = this.cursorOptions;
    return {
      ...(tailable ? { tailable: true, awaitData: awaitData === true } : {}),
      ...(typeof maxAwaitTimeMS === 'number' ? { getMoreMaxTimeMS: maxAwaitTimeMS } : {}),
    };
  }

  async count(options: Options = {}): Promise<number> {
    const reply = await runCommand(contextFor(this.scope, options), this.namespace.db, {
      count: this.namespace.collection,
      query: this.#filter,
      ...defined({ ...this.cursorOptions, ...options }, ['limit', 'skip', 'hint', 'maxTimeMS', 'comment']),
    });
    return Number(reply.n);
  }

  async explain(verbosity?: unknown): Promise<Document> {
    return this.runExplain(this.command(this.context()), verbosity);
  }

  filter(filter: Document): this {
    this.assertFresh();
    this.#filter = filter;
    return this;
  }
  hint(hint: unknown): this { return this.set('hint', hint); }
  min(min: Document): this { return this.set('min', min); }
  max(max: Document): this { return this.set('max', max); }
  returnKey(value: boolean): this { return this.set('returnKey', value); }
  showRecordId(value: boolean): this { return this.set('showRecordId', value); }
  comment(value: unknown): this { return this.set('comment', value); }
  maxAwaitTimeMS(value: number): this { return this.set('maxAwaitTimeMS', requireNumber('maxAwaitTimeMS', value)); }
  project(value: Document): this { return this.set('projection', value); }
  collation(value: Document): this { return this.set('collation', value); }
  allowDiskUse(allow = true): this {
    if (this.cursorOptions.sort === undefined) {
      throw new MongoInvalidArgumentError('Option "allowDiskUse" requires a sort specification');
    }
    return this.set('allowDiskUse', allow);
  }
  sort(sort: unknown, order?: unknown): this {
    if (this.cursorOptions.tailable) throw new MongoTailableCursorError('Tailable cursor does not support sorting');
    return this.set('sort', keySpec(sort, order));
  }
  limit(value: number): this {
    if (this.cursorOptions.tailable) throw new MongoTailableCursorError('Tailable cursor does not support limit');
    return this.set('limit', requireNumber('limit', value));
  }
  skip(value: number): this {
    if (this.cursorOptions.tailable) throw new MongoTailableCursorError('Tailable cursor does not support skip');
    return this.set('skip', requireNumber('skip', value));
  }
  addQueryModifier(name: string, value: unknown): this {
    const modifiers: Record<string, string> = {
      $comment: 'comment', $hint: 'hint', $max: 'max', $maxTimeMS: 'maxTimeMS', $min: 'min',
      $orderby: 'sort', $returnKey: 'returnKey', $showDiskLoc: 'showRecordId',
    };
    if (name === '$query') return this.filter(value as Document);
    const option = modifiers[name];
    if (!option) throw new MongoInvalidArgumentError(`Invalid query modifier: ${name}`);
    return this.set(option, option === 'sort' ? keySpec(value) : value);
  }
}

function projectionOf(projection: unknown): Document {
  return Array.isArray(projection)
    ? Object.fromEntries(projection.map((field) => [String(field), 1]))
    : projection as Document;
}

const AGGREGATE_FIELDS = [
  'allowDiskUse', 'bypassDocumentValidation', 'maxTimeMS', 'collation', 'hint', 'comment', 'let',
] as const;

export class AggregationCursor extends AbstractCursor {
  readonly pipeline: Document[];

  constructor(scope: Scope, target: Namespace, pipeline: Document[] = [], options: Options = {}) {
    super(scope, target, options);
    if (!Array.isArray(pipeline)) throw new MongoInvalidArgumentError('Argument "pipeline" must be an array of aggregation stages');
    this.pipeline = pipeline;
  }

  clone(): AggregationCursor {
    const options = { ...this.cursorOptions, session: undefined };
    return this.copyTo(new AggregationCursor(this.scope, this.namespace, [...this.pipeline], options));
  }

  #writes(): boolean {
    const last = this.pipeline.at(-1);
    return last !== undefined && ('$out' in last || '$merge' in last);
  }

  protected override usesReadPreference(): boolean { return !this.#writes(); }

  #base(context: CommandContext): Document {
    return {
      aggregate: this.namespace.collection ?? 1,
      pipeline: this.pipeline,
      ...defined(this.cursorOptions, AGGREGATE_FIELDS),
      ...readFields(context),
    };
  }

  protected command(context: CommandContext): Document {
    const { batchSize } = this.cursorOptions;
    return {
      ...this.#base(context),
      cursor: batchSize && !this.#writes() ? { batchSize } : {},
      ...(this.#writes() ? writeFields(context) : {}),
    };
  }

  async explain(verbosity?: unknown): Promise<Document> {
    return this.runExplain({ ...this.#base(this.context()), cursor: {} }, verbosity);
  }

  addStage(stage: Document): this {
    this.assertFresh();
    this.pipeline.push(stage);
    return this;
  }
  group(value: Document): this { return this.addStage({ $group: value }); }
  limit(value: number): this { return this.addStage({ $limit: value }); }
  match(value: Document): this { return this.addStage({ $match: value }); }
  out(value: unknown): this { return this.addStage({ $out: value }); }
  project(value: Document): this { return this.addStage({ $project: value }); }
  lookup(value: Document): this { return this.addStage({ $lookup: value }); }
  redact(value: Document): this { return this.addStage({ $redact: value }); }
  skip(value: number): this { return this.addStage({ $skip: value }); }
  sort(value: unknown): this { return this.addStage({ $sort: keySpec(value) }); }
  unwind(value: unknown): this { return this.addStage({ $unwind: value }); }
  geoNear(value: Document): this { return this.addStage({ $geoNear: value }); }
}

/** Cursor over a fixed command: listCollections, listIndexes, runCursorCommand. */
export class CommandCursor extends AbstractCursor {
  #maxTimeMS: number | undefined;
  constructor(scope: Scope, target: Namespace, private readonly source: Document, options: Options = {}) {
    super(scope, target, options);
  }
  clone(): AbstractCursor {
    const Self = this.constructor as new (...args: ConstructorParameters<typeof CommandCursor>) => CommandCursor;
    return this.copyTo(new Self(this.scope, this.namespace, this.source, { ...this.cursorOptions, session: undefined }));
  }
  protected command(): Document {
    return withFields(this.source, defined(this.cursorOptions, ['maxTimeMS', 'comment']));
  }
  protected override openSettings(): OpenSettings {
    const { cursorType } = this.cursorOptions;
    return {
      ...(cursorType && cursorType !== 'nonTailable' ? { tailable: true, awaitData: cursorType === 'tailableAwait' } : {}),
      ...(this.#maxTimeMS === undefined ? {} : { getMoreMaxTimeMS: this.#maxTimeMS }),
    };
  }
  setComment(comment: unknown): this { this.cursorOptions.comment = comment; return this; }
  setMaxTimeMS(value: number): this { this.#maxTimeMS = value; return this; }
  setBatchSize(value: number): this { this.cursorOptions.batchSize = value; return this; }
}

export class ListCollectionsCursor extends CommandCursor {}
export class ListIndexesCursor extends CommandCursor {}
export class RunCommandCursor extends CommandCursor {}
