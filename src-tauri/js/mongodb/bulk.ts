/** Collection and client bulk writes. */
import { BSON, ObjectId, type Document } from 'bson';
import { WriteConcern } from './concerns.js';
import { MongoBatchReExecutionError, MongoInvalidArgumentError, MongoServerError, MongoWriteConcernError } from './errors.js';
import { contextFor, defined, isAcknowledged, keySpec, runCommand, writeFields, type CommandContext, type Options, type Scope } from './operation.js';

const MAX_BATCH_DOCUMENTS = 100_000;
const MAX_BATCH_BYTES = 15 * 1024 * 1024;

type Kind = 'insert' | 'update' | 'delete';
interface Operation { index: number; kind: Kind; entry: Document }

export class WriteError {
  constructor(readonly err: Document) {}
  get code(): number { return this.err.code as number; }
  get index(): number { return this.err.index as number; }
  get errmsg(): string { return this.err.errmsg as string; }
  get errInfo(): Document | undefined { return this.err.errInfo as Document | undefined; }
  getOperation(): unknown { return this.err.op; }
  toJSON(): Document { return { code: this.code, index: this.index, errmsg: this.errmsg, op: this.err.op }; }
  toString(): string { return `WriteError(${JSON.stringify(this.toJSON())})`; }
}

export class BulkWriteResult {
  ok = 1;
  insertedCount = 0;
  matchedCount = 0;
  modifiedCount = 0;
  deletedCount = 0;
  upsertedCount = 0;
  upsertedIds: Record<number, unknown> = {};
  insertedIds: Record<number, unknown> = {};
  readonly #writeErrors: WriteError[] = [];
  #writeConcernError: Document | undefined;

  addWriteError(error: WriteError): void { this.#writeErrors.push(error); }
  setWriteConcernError(error: Document): void { this.#writeConcernError = error; }
  isOk(): boolean { return this.ok === 1; }
  getUpsertedIds(): Document[] {
    return Object.entries(this.upsertedIds).map(([index, _id]) => ({ index: Number(index), _id }));
  }
  getUpsertedIdAt(index: number): Document | undefined { return this.getUpsertedIds()[index]; }
  hasWriteErrors(): boolean { return this.#writeErrors.length > 0; }
  getWriteErrorCount(): number { return this.#writeErrors.length; }
  getWriteErrorAt(index: number): WriteError | undefined { return this.#writeErrors[index]; }
  getWriteErrors(): WriteError[] { return [...this.#writeErrors]; }
  getWriteConcernError(): Document | undefined { return this.#writeConcernError; }
  toString(): string { return `BulkWriteResult(${JSON.stringify(this)})`; }
}

export class MongoBulkWriteError extends MongoServerError {
  result: BulkWriteResult;
  writeErrors: WriteError[];
  constructor(error: Document, result: BulkWriteResult) {
    super(error);
    this.result = result;
    this.writeErrors = result.getWriteErrors();
  }
  override get name(): string { return 'MongoBulkWriteError'; }
  get insertedCount(): number { return this.result.insertedCount; }
  get matchedCount(): number { return this.result.matchedCount; }
  get modifiedCount(): number { return this.result.modifiedCount; }
  get deletedCount(): number { return this.result.deletedCount; }
  get upsertedCount(): number { return this.result.upsertedCount; }
  get insertedIds(): Record<number, unknown> { return this.result.insertedIds; }
  get upsertedIds(): Record<number, unknown> { return this.result.upsertedIds; }
}

/** Give a document an `_id` the way the driver does, unless the server should. */
export function prepareInsert(document: unknown, options: Options): Document {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new MongoInvalidArgumentError('Document must be an object');
  }
  const target = document as Document;
  if (options.forceServerObjectId !== true) {
    if (target instanceof Map) { if (!target.has('_id')) target.set('_id', new ObjectId()); }
    else if (target._id === undefined || target._id === null) target._id = new ObjectId();
  }
  return target;
}

export const idOf = (document: Document): unknown => (document instanceof Map ? document.get('_id') : document._id);

export const hasAtomicOperators = (update: unknown): boolean => {
  if (Array.isArray(update)) return update.length > 0;
  const keys = update instanceof Map ? [...update.keys()] : Object.keys(update as object);
  return keys.length > 0 && String(keys[0]).startsWith('$');
};

export function assertUpdate(update: unknown): void {
  if (typeof update !== 'object' || update === null || !hasAtomicOperators(update)) {
    throw new MongoInvalidArgumentError('Update document requires atomic operators');
  }
}

export function assertReplacement(replacement: unknown): void {
  if (typeof replacement !== 'object' || replacement === null || Array.isArray(replacement)) {
    throw new MongoInvalidArgumentError('Replacement document must be an object');
  }
  if (hasAtomicOperators(replacement)) {
    throw new MongoInvalidArgumentError('Replacement document must not contain atomic operators');
  }
}

export function updateEntry(filter: Document, update: unknown, multi: boolean, options: Options): Document {
  return {
    q: filter,
    u: update,
    ...(multi ? { multi: true } : {}),
    ...defined(options, ['upsert', 'arrayFilters', 'collation']),
    ...hintField(options),
    ...(options.sort ? { sort: keySpec(options.sort) } : {}),
  };
}

export function deleteEntry(filter: Document, single: boolean, options: Options): Document {
  return { q: filter, limit: single ? 1 : 0, ...defined(options, ['collation']), ...hintField(options) };
}

export function hintField(options: Options): Document {
  if (!options.hint) return {};
  return { hint: typeof options.hint === 'string' ? options.hint : keySpec(options.hint) };
}

const LIST_FIELD: Record<Kind, string> = { insert: 'documents', update: 'updates', delete: 'deletes' };

/** Send one kind of write; the reply may carry `writeErrors`. */
export async function sendWrites(
  context: CommandContext, database: string, collection: string, kind: Kind, entries: Document[], options: Options,
): Promise<Document> {
  return runCommand(context, database, {
    [kind]: collection,
    [LIST_FIELD[kind]]: entries,
    ordered: options.ordered !== false,
    ...defined(options, ['bypassDocumentValidation', 'let', 'comment', 'maxTimeMS']),
    ...writeFields(context),
  });
}

/** Split into server-sized batches of one kind; ordered bulks keep their order. */
function batches(operations: Operation[], ordered: boolean): Operation[][] {
  const out: Operation[][] = [];
  const open = new Map<Kind, { batch: Operation[]; bytes: number }>();
  for (const operation of operations) {
    const bytes = BSON.calculateObjectSize(operation.entry);
    if (ordered) for (const kind of [...open.keys()]) if (kind !== operation.kind) open.delete(kind);
    let current = open.get(operation.kind);
    if (!current || current.batch.length >= MAX_BATCH_DOCUMENTS || current.bytes + bytes > MAX_BATCH_BYTES) {
      current = { batch: [], bytes: 0 };
      open.set(operation.kind, current);
      out.push(current.batch);
    }
    current.batch.push(operation);
    current.bytes += bytes;
  }
  return out;
}

function mergeReply(result: BulkWriteResult, batch: Operation[], reply: Document): void {
  const kind = batch[0]!.kind;
  const n = Number(reply.n ?? 0);
  const upserted = (reply.upserted ?? []) as Array<{ index: number; _id: unknown }>;
  if (kind === 'insert') result.insertedCount += n;
  else if (kind === 'delete') result.deletedCount += n;
  else {
    result.matchedCount += n - upserted.length;
    result.modifiedCount += Number(reply.nModified ?? 0);
    result.upsertedCount += upserted.length;
    for (const { index, _id } of upserted) result.upsertedIds[batch[index]!.index] = _id;
  }
  const failed = new Set<number>();
  for (const error of (reply.writeErrors ?? []) as Document[]) {
    const operation = batch[Number(error.index)]!;
    failed.add(Number(error.index));
    result.addWriteError(new WriteError({ ...error, index: operation.index, op: operation.entry }));
  }
  if (kind === 'insert') {
    const first = failed.size > 0 && n < batch.length - failed.size ? Math.min(...failed) : Infinity;
    batch.forEach((operation, position) => {
      if (!failed.has(position) && position < first) result.insertedIds[operation.index] = idOf(operation.entry);
    });
  }
  if (reply.writeConcernError) result.setWriteConcernError(reply.writeConcernError as Document);
}

export async function executeBulk(
  scope: Scope, database: string, collection: string, operations: Operation[], options: Options,
): Promise<BulkWriteResult> {
  const context = contextFor(scope, options);
  const ordered = options.ordered !== false;
  const result = new BulkWriteResult();
  for (const batch of batches(operations, ordered)) {
    const reply = await sendWrites(context, database, collection, batch[0]!.kind, batch.map((op) => op.entry), options);
    mergeReply(result, batch, reply);
    if (ordered && result.hasWriteErrors()) break;
  }
  const [first] = result.getWriteErrors();
  if (first) {
    throw new MongoBulkWriteError({ message: first.errmsg, code: first.code, writeErrors: result.getWriteErrors() }, result);
  }
  const concern = result.getWriteConcernError();
  if (concern) throw new MongoBulkWriteError({ message: concern.errmsg, code: concern.code }, result);
  if (!isAcknowledged(context)) result.ok = 1;
  return result;
}

/** One `bulkWrite` model, e.g. `{ updateOne: { filter, update } }`. */
export function modelOperation(model: Document, index: number, options: Options): Operation {
  const [name] = Object.keys(model ?? {});
  const body = (name === undefined ? undefined : model[name]) as Document | undefined;
  switch (name) {
    case 'insertOne':
      return { index, kind: 'insert', entry: prepareInsert(body?.document ?? body, options) };
    case 'updateOne':
    case 'updateMany':
      assertUpdate(body!.update);
      return { index, kind: 'update', entry: updateEntry(body!.filter as Document, body!.update, name === 'updateMany', body!) };
    case 'replaceOne':
      assertReplacement(body!.replacement);
      return { index, kind: 'update', entry: updateEntry(body!.filter as Document, body!.replacement, false, body!) };
    case 'deleteOne':
    case 'deleteMany':
      return { index, kind: 'delete', entry: deleteEntry(body!.filter as Document, name === 'deleteOne', body!) };
    default:
      throw new MongoInvalidArgumentError('bulkWrite only supports insertOne, updateOne, updateMany, deleteOne, deleteMany');
  }
}

class FindOperators {
  #options: Options = {};
  constructor(private readonly bulk: BulkOperation, private readonly selector: Document) {}
  #update(update: unknown, multi: boolean): BulkOperation {
    return this.bulk.add('update', updateEntry(this.selector, update, multi, this.#options));
  }
  update(update: unknown): BulkOperation { assertUpdate(update); return this.#update(update, true); }
  updateOne(update: unknown): BulkOperation { assertUpdate(update); return this.#update(update, false); }
  replaceOne(replacement: Document): BulkOperation { assertReplacement(replacement); return this.#update(replacement, false); }
  delete(): BulkOperation { return this.bulk.add('delete', deleteEntry(this.selector, false, this.#options)); }
  deleteOne(): BulkOperation { return this.bulk.add('delete', deleteEntry(this.selector, true, this.#options)); }
  upsert(): this { this.#options.upsert = true; return this; }
  collation(collation: Document): this { this.#options.collation = collation; return this; }
  arrayFilters(filters: Document[]): this { this.#options.arrayFilters = filters; return this; }
  hint(hint: unknown): this { this.#options.hint = hint; return this; }
}

/** `initializeOrderedBulkOp()` / `initializeUnorderedBulkOp()`. */
export class BulkOperation {
  readonly operations: Operation[] = [];
  #executed = false;
  constructor(
    private readonly scope: Scope,
    private readonly database: string,
    private readonly collection: string,
    private readonly options: Options,
  ) {}
  get length(): number { return this.operations.length; }
  add(kind: Kind, entry: Document): this {
    this.operations.push({ index: this.operations.length, kind, entry });
    return this;
  }
  insert(document: Document): this { return this.add('insert', prepareInsert(document, this.options)); }
  find(selector: Document): FindOperators {
    if (!selector) throw new MongoInvalidArgumentError('Bulk find operation must specify a selector');
    return new FindOperators(this, selector);
  }
  raw(model: Document): this {
    this.operations.push(modelOperation(model, this.operations.length, this.options));
    return this;
  }
  async execute(options: Options = {}): Promise<BulkWriteResult> {
    if (this.#executed) throw new MongoBatchReExecutionError('This batch has already been executed, create new batch to execute');
    this.#executed = true;
    if (this.operations.length === 0) {
      throw new MongoInvalidArgumentError('Invalid BulkOperation, Batch cannot be empty');
    }
    return executeBulk(this.scope, this.database, this.collection, this.operations, { ...this.options, ...options });
  }
}
export class OrderedBulkOperation extends BulkOperation {}
export class UnorderedBulkOperation extends BulkOperation {}

export class MongoClientBulkWriteError extends MongoServerError {
  writeErrors = new Map<number, Document>();
  partialResult: Document | undefined;
  override get name(): string { return 'MongoClientBulkWriteError'; }
}

/** `client.bulkWrite`: many namespaces in one server command (MongoDB 8.0+). */
export async function executeClientBulk(scope: Scope, models: Document[], options: Options): Promise<Document> {
  if (!Array.isArray(models) || models.length === 0) {
    throw new MongoInvalidArgumentError('No client bulk write models were provided.');
  }
  const context = contextFor(scope, options);
  const spaces = new Map<string, number>();
  const operations = models.map((model) => {
    const space = String(model.namespace);
    if (!spaces.has(space)) spaces.set(space, spaces.size);
    const target = spaces.get(space)!;
    const extra = { ...defined(model, ['upsert', 'arrayFilters', 'collation']), ...hintField(model), ...(model.sort ? { sort: keySpec(model.sort) } : {}) };
    switch (model.name) {
      case 'insertOne': return { insert: target, document: prepareInsert(model.document, options) };
      case 'updateOne':
      case 'updateMany':
        assertUpdate(model.update);
        return { update: target, filter: model.filter, updateMods: model.update, multi: model.name === 'updateMany', ...extra };
      case 'replaceOne':
        assertReplacement(model.replacement);
        return { update: target, filter: model.filter, updateMods: model.replacement, multi: false, ...extra };
      case 'deleteOne':
      case 'deleteMany':
        return { delete: target, filter: model.filter, multi: model.name === 'deleteMany', ...extra };
      default: throw new MongoInvalidArgumentError(`Unknown client bulk write model: ${String(model.name)}`);
    }
  });
  const concern = WriteConcern.fromOptions(options as Document)?.toCommand();
  const reply = await runCommand(context, 'admin', {
    bulkWrite: 1,
    ops: operations,
    nsInfo: [...spaces.keys()].map((ns) => ({ ns })),
    ordered: options.ordered !== false,
    errorsOnly: false,
    cursor: { batchSize: operations.length },
    ...defined(options, ['bypassDocumentValidation', 'let', 'comment']),
    ...(concern && Object.keys(concern).length > 0 ? { writeConcern: concern } : writeFields(context)),
  });
  const verbose = options.verboseResults === true;
  const result = {
    acknowledged: isAcknowledged(context),
    insertedCount: Number(reply.nInserted ?? 0),
    upsertedCount: Number(reply.nUpserted ?? 0),
    matchedCount: Number(reply.nMatched ?? 0),
    modifiedCount: Number(reply.nModified ?? 0),
    deletedCount: Number(reply.nDeleted ?? 0),
    insertResults: verbose ? new Map<number, Document>() : undefined,
    updateResults: verbose ? new Map<number, Document>() : undefined,
    deleteResults: verbose ? new Map<number, Document>() : undefined,
  };
  const failures = new Map<number, Document>();
  for (const item of (reply.cursor as { firstBatch: Document[] }).firstBatch) {
    const index = Number(item.idx);
    const operation = operations[index]! as Document;
    if (item.ok === 0) failures.set(index, { code: item.code, message: item.errmsg, details: item.errInfo });
    else if (!verbose) continue;
    else if ('insert' in operation) result.insertResults!.set(index, { insertedId: idOf(operation.document as Document) });
    else if ('delete' in operation) result.deleteResults!.set(index, { deletedCount: Number(item.n) });
    else {
      const upserted = item.upserted as Document | undefined;
      result.updateResults!.set(index, {
        matchedCount: Number(item.n) - (upserted ? 1 : 0), modifiedCount: Number(item.nModified ?? 0),
        didUpsert: upserted !== undefined, ...(upserted ? { upsertedId: upserted._id } : {}),
      });
    }
  }
  if (failures.size > 0) {
    const [first] = failures.values();
    const error = new MongoClientBulkWriteError({ message: first!.message, code: first!.code });
    error.writeErrors = failures;
    error.partialResult = result;
    throw error;
  }
  if (reply.writeConcernError) throw new MongoWriteConcernError(reply);
  return result;
}
