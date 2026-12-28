import type { Document } from 'bson';
import { ReadConcern, ReadPreference, WriteConcern } from './concerns.js';
import { Emitter } from './emitter.js';
import {
  MongoError, MongoExpiredSessionError, MongoInvalidArgumentError, MongoRuntimeError, MongoTransactionError, unsupported,
} from './errors.js';
import { invoke, type Options, type Scope } from './operation.js';

const WITH_TRANSACTION_LIMIT_MS = 120_000;

/** Public view of the current transaction, as `session.transaction`. */
class Transaction {
  state = 'NO_TRANSACTION';
  options: Options = {};
  get isActive(): boolean { return ['STARTING_TRANSACTION', 'TRANSACTION_IN_PROGRESS'].includes(this.state); }
  get isCommitted(): boolean { return this.state === 'TRANSACTION_COMMITTED'; }
}

export class ClientSession extends Emitter {
  readonly client: unknown;
  readonly transaction = new Transaction();
  readonly defaultTransactionOptions: Options;
  readonly supports: { causalConsistency: boolean };
  readonly snapshotEnabled: boolean;
  hasEnded = false;
  /** Rust-side session number. */
  readonly handle: number;
  #ready: Promise<Document>;
  #serverId: Document | undefined;

  static #next = 0;

  constructor(client: unknown, scope: Scope, options: Options = {}) {
    super();
    this.client = client;
    this.snapshotEnabled = options.snapshot === true;
    this.supports = { causalConsistency: options.causalConsistency !== false && !this.snapshotEnabled };
    this.defaultTransactionOptions = { ...(options.defaultTransactionOptions as Options | undefined) };
    this.handle = ++ClientSession.#next;
    // Starting is asynchronous but the driver API is not: commands wait on `ready`.
    this.#ready = invoke('sessionStart', {
      client: scope.clientId,
      session: this.handle,
      causalConsistency: this.supports.causalConsistency,
      snapshot: this.snapshotEnabled,
    });
    this.#ready.then((reply) => { this.#serverId = reply.id as Document; }, () => undefined);
  }

  /** Settles when the pending session or transaction start has reached Rust. */
  ready(): Promise<unknown> { return this.#ready; }
  get id(): Document | undefined { return this.#serverId; }
  assertUsable(): void {
    if (this.hasEnded) throw new MongoExpiredSessionError('Use of expired sessions is not permitted');
    if (this.transaction.state === 'STARTING_TRANSACTION') this.transaction.state = 'TRANSACTION_IN_PROGRESS';
    else if (this.transaction.isCommitted || this.transaction.state === 'TRANSACTION_ABORTED') {
      this.transaction.state = 'NO_TRANSACTION';
    }
  }
  equals(other: unknown): boolean { return other instanceof ClientSession && other.handle === this.handle; }
  advanceClusterTime(): never { return unsupported('session.advanceClusterTime()'); }
  advanceOperationTime(): never { return unsupported('session.advanceOperationTime()'); }
  inTransaction(): boolean { return this.transaction.isActive; }
  toBSON(): never { throw new MongoRuntimeError('ClientSession cannot be serialized to BSON.'); }

  startTransaction(options: Options = {}): void {
    if (this.snapshotEnabled) throw new MongoTransactionError('Transactions are not supported in snapshot sessions');
    if (this.inTransaction()) throw new MongoTransactionError('Transaction already in progress');
    this.transaction.options = { ...this.defaultTransactionOptions, ...options };
    this.transaction.state = 'STARTING_TRANSACTION';
    const { maxCommitTimeMS } = this.transaction.options;
    const payload = {
      session: this.handle,
      options: {
        ...toConcern('readConcern', ReadConcern.fromOptions(this.transaction.options)?.toJSON()),
        ...toConcern('writeConcern', this.transaction.options.writeConcern === undefined
          ? undefined
          : WriteConcern.fromOptions(this.transaction.options)?.toCommand()),
        ...toConcern('readPreference', ReadPreference.fromOptions(this.transaction.options)?.toHost()),
        ...toConcern('maxCommitTimeMS', maxCommitTimeMS),
      },
    };
    this.#ready = this.#ready.then(() => invoke('transactionStart', payload));
    this.#ready.catch(() => undefined);
  }

  async commitTransaction(_options?: Options): Promise<void> { await this.#end('Commit'); }
  async abortTransaction(_options?: Options): Promise<void> { await this.#end('Abort'); }

  async #end(action: 'Commit' | 'Abort'): Promise<void> {
    const { state } = this.transaction;
    const done = action === 'Commit' ? 'TRANSACTION_COMMITTED' : 'TRANSACTION_ABORTED';
    if (state === 'NO_TRANSACTION') throw new MongoTransactionError('No transaction started');
    if (state === 'TRANSACTION_ABORTED') {
      throw new MongoTransactionError(action === 'Commit'
        ? 'Cannot call commitTransaction after calling abortTransaction'
        : 'Cannot call abortTransaction twice');
    }
    if (action === 'Abort' && state === 'TRANSACTION_COMMITTED') {
      throw new MongoTransactionError('Cannot call abortTransaction after calling commitTransaction');
    }
    this.transaction.state = done;
    await this.#ready;
    try {
      await invoke(`transaction${action}`, { session: this.handle });
    } catch (error) {
      if (action === 'Commit') throw error;
    }
  }

  async endSession(_options?: Options): Promise<void> {
    if (this.hasEnded) return;
    if (this.inTransaction()) await this.abortTransaction();
    this.hasEnded = true;
    await this.#ready.catch(() => undefined);
    await invoke('sessionEnd', { session: this.handle });
    this.emit('ended', this);
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.endSession(); }

  /** Run `body` in a transaction, retrying as the driver specification asks. */
  async withTransaction<T>(body: (session: this) => Promise<T>, options: Options = {}): Promise<T> {
    const startedAt = performance.now();
    const limit = Number(options.timeoutMS) || WITH_TRANSACTION_LIMIT_MS;
    const canRetry = () => performance.now() - startedAt < limit;
    for (;;) {
      this.startTransaction(options);
      let result: T;
      try {
        const pending = body(this);
        if (typeof (pending as { then?: unknown } | undefined)?.then !== 'function') {
          throw new MongoInvalidArgumentError('Function provided to `withTransaction` must return a Promise');
        }
        result = await pending;
      } catch (error) {
        if (this.inTransaction()) await this.abortTransaction();
        if (error instanceof MongoError && error.hasErrorLabel('TransientTransactionError') && canRetry()) continue;
        throw error;
      }
      if (!this.inTransaction()) return result;
      if (await this.#commitWithRetry(canRetry)) return result;
    }
  }

  /** False asks the caller to run the whole transaction again. */
  async #commitWithRetry(canRetry: () => boolean): Promise<boolean> {
    for (;;) {
      try {
        await this.commitTransaction();
        return true;
      } catch (error) {
        if (!(error instanceof MongoError) || !canRetry()) throw error;
        const timedOut = error.code === 50;
        if (error.hasErrorLabel('UnknownTransactionCommitResult') && !timedOut) continue;
        if (error.hasErrorLabel('TransientTransactionError')) return false;
        throw error;
      }
    }
  }
}

function toConcern(key: string, value: unknown): Document {
  return value === undefined ? {} : { [key]: value };
}
