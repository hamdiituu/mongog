/** GridFS over plain collections, with event-style streams scripts can use. */
import { Binary, ObjectId, type Document } from 'bson';
import type { Collection } from './collection.js';
import type { FindCursor } from './cursor.js';
import type { Db } from './db.js';
import { Emitter } from './emitter.js';
import { MongoAPIError, MongoGridFSChunkError, MongoRuntimeError } from './errors.js';
import type { Options } from './operation.js';

const DEFAULT_CHUNK_BYTES = 255 * 1024;

function toBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (chunk instanceof Binary) return chunk.buffer.subarray(0, chunk.length());
  return chunk as Uint8Array;
}

/** `write`/`end` upload stream; `finish` fires once the file document exists. */
export class GridFSBucketWriteStream extends Emitter {
  readonly id: unknown;
  length = 0;
  gridFSFile: Document | null = null;
  #chunk: number[] | Uint8Array = new Uint8Array();
  #index = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #ended = false;
  constructor(readonly bucket: GridFSBucket, readonly filename: string, readonly options: Options = {}) {
    super();
    this.id = options.id ?? new ObjectId();
  }
  get chunkSizeBytes(): number { return Number(this.options.chunkSizeBytes ?? this.bucket.chunkSizeBytes); }

  #enqueue(work: () => Promise<unknown>): Promise<unknown> {
    this.#queue = this.#queue.then(work);
    this.#queue.catch((error: unknown) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    return this.#queue;
  }
  async #flush(final: boolean): Promise<void> {
    while (this.#chunk.length >= this.chunkSizeBytes || (final && this.#chunk.length > 0)) {
      const data = Uint8Array.from(this.#chunk.slice(0, this.chunkSizeBytes));
      this.#chunk = this.#chunk.slice(this.chunkSizeBytes);
      await this.bucket.chunks.insertOne({ _id: new ObjectId(), files_id: this.id, n: this.#index++, data: new Binary(data) });
    }
  }
  write(chunk: unknown): boolean {
    if (this.#ended) throw new MongoAPIError('Stream has been ended');
    const bytes = toBytes(chunk);
    this.length += bytes.length;
    void this.#enqueue(async () => {
      const joined = new Uint8Array(this.#chunk.length + bytes.length);
      joined.set(this.#chunk);
      joined.set(bytes, this.#chunk.length);
      this.#chunk = joined;
      await this.#flush(false);
    });
    return true;
  }
  /** Resolves when the upload is stored, so `await stream.end(data)` works. */
  end(chunk?: unknown): Promise<unknown> {
    if (chunk !== undefined) this.write(chunk);
    this.#ended = true;
    return this.#enqueue(async () => {
      await this.#flush(true);
      await this.bucket.ensureIndexes();
      this.gridFSFile = {
        _id: this.id, length: this.length, chunkSize: this.chunkSizeBytes, uploadDate: new Date(), filename: this.filename,
        ...(this.options.metadata ? { metadata: this.options.metadata } : {}),
      };
      await this.bucket.files.insertOne(this.gridFSFile);
      this.emit('finish');
      this.emit('close');
    });
  }
  async abort(): Promise<void> {
    this.#ended = true;
    await this.#queue.catch(() => undefined);
    await this.bucket.chunks.deleteMany({ files_id: this.id });
  }
}

export class GridFSBucketReadStream extends Emitter {
  #aborted = false;
  #range: { start?: number; end?: number };
  constructor(readonly bucket: GridFSBucket, private readonly filter: Document, options: Options = {}, private readonly find: Options = {}) {
    super();
    this.#range = { ...(options as { start?: number; end?: number }) };
  }
  start(start = 0): this { this.#range.start = start; return this; }
  end(end = 0): this { this.#range.end = end; return this; }
  async abort(): Promise<void> { this.#aborted = true; this.emit('close'); }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void, void> {
    const file = await this.bucket.files.findOne(this.filter, this.find) as Document | null;
    if (!file) throw new MongoRuntimeError(`FileNotFound: file ${JSON.stringify(this.filter._id ?? this.filter.filename)} was not found`);
    this.emit('file', file);
    const [size, length] = [Number(file.chunkSize), Number(file.length)];
    const start = this.#range.start ?? 0;
    const end = Math.min(this.#range.end ?? length, length);
    let expected = Math.floor(start / size);
    const cursor = this.bucket.chunks.find({ files_id: file._id, n: { $gte: expected } }, { sort: { n: 1 } });
    for await (const chunk of cursor) {
      const offset = expected * size;
      if (this.#aborted || offset >= end) return;
      if (Number((chunk as Document).n) !== expected) throw new MongoGridFSChunkError(`ChunkIsMissing: Got unexpected n: ${String((chunk as Document).n)}, expected: ${expected}`);
      const bytes = toBytes((chunk as Document).data);
      yield bytes.subarray(Math.max(0, start - offset), Math.min(bytes.length, end - offset));
      expected += 1;
    }
    if (expected * size < end) throw new MongoGridFSChunkError(`ChunkIsMissing: file ended before chunk ${expected}`);
  }
  async toArray(): Promise<Uint8Array[]> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of this) chunks.push(chunk);
    return chunks;
  }
  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === 'data') void this.#pump();
    return this;
  }
  async #pump(): Promise<void> {
    try {
      for await (const chunk of this) this.emit('data', chunk);
      this.emit('end');
      this.emit('close');
    } catch (error) {
      this.emit('error', error);
    }
  }
}

export class GridFSBucket extends Emitter {
  static readonly INDEX = 'index';
  readonly files: Collection;
  readonly chunks: Collection;
  readonly bucketName: string;
  readonly chunkSizeBytes: number;
  #indexed = false;

  constructor(db: Db, options: Options = {}) {
    super();
    this.bucketName = String(options.bucketName ?? 'fs');
    this.chunkSizeBytes = Number(options.chunkSizeBytes ?? DEFAULT_CHUNK_BYTES);
    this.files = db.collection(`${this.bucketName}.files`, options);
    this.chunks = db.collection(`${this.bucketName}.chunks`, options);
    for (const key of ['files', 'chunks']) Object.defineProperty(this, key, { enumerable: false });
  }

  async ensureIndexes(): Promise<void> {
    if (this.#indexed) return;
    await this.files.createIndex({ filename: 1, uploadDate: 1 }, { background: false });
    await this.chunks.createIndex({ files_id: 1, n: 1 }, { background: false, unique: true });
    this.#indexed = true;
    this.emit(GridFSBucket.INDEX);
  }

  openUploadStream(filename: string, options: Options = {}): GridFSBucketWriteStream {
    return new GridFSBucketWriteStream(this, filename, options);
  }
  openUploadStreamWithId(id: unknown, filename: string, options: Options = {}): GridFSBucketWriteStream {
    return new GridFSBucketWriteStream(this, filename, { ...options, id });
  }
  openDownloadStream(id: unknown, options: Options = {}): GridFSBucketReadStream {
    return new GridFSBucketReadStream(this, { _id: id }, options);
  }
  openDownloadStreamByName(filename: string, options: Options = {}): GridFSBucketReadStream {
    const revision = Number(options.revision ?? -1);
    const find = revision >= 0
      ? { sort: { uploadDate: 1 }, skip: revision }
      : { sort: { uploadDate: -1 }, skip: -revision - 1 };
    return new GridFSBucketReadStream(this, { filename }, options, find);
  }
  find(filter: Document = {}, options: Options = {}): FindCursor { return this.files.find(filter, options); }
  async delete(id: unknown): Promise<void> {
    const { deletedCount } = await this.files.deleteOne({ _id: id });
    await this.chunks.deleteMany({ files_id: id });
    if (deletedCount === 0) throw new MongoRuntimeError(`File not found for id ${String(id)}`);
  }
  async rename(id: unknown, filename: string): Promise<void> {
    const { matchedCount } = await this.files.updateOne({ _id: id }, { $set: { filename } });
    if (matchedCount === 0) throw new MongoRuntimeError(`File with id ${String(id)} not found`);
  }
  async drop(): Promise<void> {
    await this.files.drop();
    await this.chunks.drop();
  }
}
