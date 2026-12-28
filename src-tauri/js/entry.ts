/**
 * Script host: runs the shared TypeScript execution engine inside the V8
 * isolate that Rust embeds. Rust calls `__host.call(method, args)`.
 */
import './polyfills.js';
import { BSON, type Document } from 'bson';
import type { MongoClient as DriverClient } from 'mongodb';
import * as driver from './mongodb/index.js';
import { finishOperation, fireTimer, native } from './native.js';
import { ExecutionEngine } from '../../src/query-runtime/engine/execute.js';
import { CursorRegistry } from '../../src/query-runtime/registry/cursors.js';
import { FetchOperationRegistry } from '../../src/query-runtime/registry/fetch-operations.js';
import {
  parseDocumentArrayExpression, parseDocumentExpression, parseValueExpression,
} from '../../src/features/script-analysis/document-expression.js';
import { SqlTranslateError, translateSql } from '../../src/features/sql-translator/index.js';
import { appError, serializeError } from '../../src/shared/errors/index.js';
import type { ExecuteRequest } from '../../src/shared/domain/index.js';

const registry = new CursorRegistry();
registry.startSweeper();
const fetches = new FetchOperationRegistry();
const engine = new ExecutionEngine(registry);
let client: DriverClient | null = null;

/** Page reads of script cursors can be cancelled by closing their cursor. */
async function fetching<T>(operationId: string, cursorId: string, read: () => Promise<T> | T): Promise<T> {
  fetches.begin(operationId);
  fetches.attachResource(operationId, () => registry.close(cursorId));
  try {
    return await read();
  } finally {
    fetches.finish(operationId);
  }
}

interface Arguments {
  connectionId: string; cursorId: string; executionId: string; fullValueId: string; info: string; label: string;
  maxEvents: number; operationId: string; pageSize: number; request: ExecuteRequest; source: string;
  streamId: string; tabId: string; timeoutMS: number | null;
}

const methods: Record<string, (args: Arguments) => unknown> = {
  init({ info, timeoutMS }) {
    const connected = { info: BSON.EJSON.parse(info) as Document, ...(timeoutMS === null ? {} : { timeoutMS }) };
    client = new driver.MongoClient(connected) as unknown as DriverClient;
  },
  execute({ request, executionId }) {
    const { tabId, runId, connectionId, ...options } = request;
    const handle = engine.execute(
      { ...options, client: client!, registry, executionId, owner: { connectionId, ...(tabId ? { tabId } : {}) } },
      (event) => native.emit(JSON.stringify({ executionId, tabId, runId, event })),
    );
    handle.promise.catch(() => undefined);
  },
  cancel: ({ executionId }) => engine.cancelAndWait(executionId),
  cursorNext: ({ operationId, cursorId, pageSize }) => fetching(operationId, cursorId, () => registry.fetchNext(cursorId, pageSize)),
  cursorPrevious: ({ operationId, cursorId }) => fetching(operationId, cursorId, () => registry.fetchPrev(cursorId)),
  cursorFull: ({ cursorId, fullValueId }) => registry.fetchFullValue(cursorId, fullValueId),
  cursorMetadata: ({ cursorId }) => registry.metadata(cursorId),
  cursorSnapshot: ({ cursorId }) => {
    const { documents } = registry.snapshotCurrentPage(cursorId);
    return documents.map((document) => BSON.EJSON.stringify(document, { relaxed: false }));
  },
  cursorClose: ({ cursorId }) => registry.close(cursorId),
  fetchCancel: ({ operationId }) => fetches.cancel(operationId),
  ownerClose: ({ connectionId, tabId }) => registry.closeAllForOwner({ connectionId, tabId }),
  streamPoll: ({ streamId, maxEvents }) => registry.pollStream(streamId, maxEvents),
  streamClose: ({ streamId }) => registry.closeStream(streamId),
  parseDocument: ({ source, label }) => parseDocumentExpression(source, label).json,
  parseValue: ({ source, label }) => parseValueExpression(source, label).json,
  parseDocuments: ({ source, label }) => parseDocumentArrayExpression(source, label).json,
  translateSql({ source }) {
    try {
      return translateSql(source);
    } catch (error) {
      if (!(error instanceof SqlTranslateError)) throw error;
      throw appError('InvalidQuerySyntax', error.message, {
        hint: error.hint,
        ...(error.range ? { statementRange: error.range } : {}),
      });
    }
  },
};

/** Expression errors carry the offending range for the criteria editor. */
function describe(error: unknown): unknown {
  const { name, start, end } = error as { name?: string; start?: number; end?: number };
  return name === 'DocumentExpressionError'
    ? { ...appError('Validation', (error as Error).message), hint: `Invalid criteria range: characters ${start! + 1}-${end!}.` }
    : serializeError(error);
}

async function call(id: number, method: string, args: string): Promise<void> {
  try {
    const value = await methods[method]!(JSON.parse(args));
    native.reply(id, true, JSON.stringify(value ?? null));
  } catch (error) {
    native.reply(id, false, JSON.stringify(describe(error)));
  }
}

Object.assign(globalThis, { __host: { call, finishOperation, fireTimer } });
