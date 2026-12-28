import { BSON } from 'bson';
import * as mongodb from 'mongodb';
import { appError } from '../../shared/errors/index.js';

/** Shared by the early AST warning and the authoritative runtime guard. */
export const READ_ONLY_WRITE_METHODS = new Set<string>([
  'bulkWrite',
  'createCollection',
  'createIndex',
  'createIndexes',
  'createSearchIndex',
  'createSearchIndexes',
  'createView',
  'delete',
  'deleteMany',
  'deleteOne',
  'drop',
  'dropCollection',
  'dropDatabase',
  'dropIndex',
  'dropIndexes',
  'dropSearchIndex',
  'findAndModify',
  'findOneAndDelete',
  'findOneAndReplace',
  'findOneAndUpdate',
  'initializeOrderedBulkOp',
  'initializeUnorderedBulkOp',
  'insert',
  'insertMany',
  'insertOne',
  'mapReduce',
  'openUploadStream',
  'openUploadStreamWithId',
  'out',
  'remove',
  'rename',
  'renameCollection',
  'removeUser',
  'replaceOne',
  'save',
  'setProfilingLevel',
  'update',
  'updateMany',
  'updateOne',
  'updateSearchIndex',
]);

// Commands are open-ended (including admin and future server commands).
// Only dispatch known reads on a read-only connection.
export const READ_ONLY_COMMANDS = new Set([
  'aggregate', 'buildInfo', 'buildinfo', 'collStats', 'collstats', 'connectionStatus',
  'count', 'currentOp', 'dataSize', 'dbStats', 'dbstats', 'distinct', 'explain',
  'find', 'getCmdLineOpts', 'getLog', 'getMore', 'getParameter', 'hello', 'hostInfo',
  'isMaster', 'ismaster', 'listCollections', 'listCommands', 'listDatabases', 'listIndexes',
  'listShards', 'ping', 'replSetGetConfig', 'replSetGetStatus', 'rolesInfo', 'serverStatus',
  'usersInfo', 'whatsmyuri',
]);

export interface ReadOnlyDriverGuard {
  client: mongodb.MongoClient;
  mongodb: typeof mongodb;
}

/**
 * Wrap real driver objects without replacing their API surface. The proxy is
 * an application-side guard against accidental and trivially-obfuscated
 * writes; MongoDB server roles remain authoritative.
 */
export function createReadOnlyDriverGuard(client: mongodb.MongoClient): ReadOnlyDriverGuard {
  const cache = new WeakMap<object, object>();

  const wrapKnown = (value: unknown): unknown => {
    if (Array.isArray(value) && value[0] instanceof mongodb.Collection) return value.map(wrapKnown);
    if (!isGuardedDriverObject(value)) return value;
    const cached = cache.get(value);
    if (cached) return cached;

    const proxy = new Proxy(value, {
      get(target, property) {
        if (typeof property === 'string' && READ_ONLY_WRITE_METHODS.has(property)) {
          return blockedMethod(property);
        }
        if (target instanceof mongodb.AggregationCursor && property === 'pipeline') {
          // Don't expose the live array to push/splice or nested mutations.
          return new Proxy(snapshot(target.pipeline) as mongodb.Document[], { set: blockedMethod('pipeline') });
        }
        const member = Reflect.get(target, property, target) as unknown;
        if (typeof member !== 'function') return wrapKnown(member);

        if (property === 'command' || property === 'runCursorCommand') {
          return (command: unknown, ...args: unknown[]) => {
            const checked = snapshot(command);
            assertReadOnlyCommand(checked);
            return wrapResult(Reflect.apply(member, target, [checked, ...args]));
          };
        }
        if (property === 'aggregate') {
          return (pipeline = [], options: mongodb.AggregateOptions = {}) => {
            const settings = { ...options };
            if (settings.out !== undefined) return blockedMethod('out')();
            const checked = snapshot(pipeline);
            assertReadOnlyPipeline(checked);
            return wrapResult(Reflect.apply(member, target, [checked, settings]));
          };
        }
        if (target instanceof mongodb.AggregationCursor) {
          // Pipelines are mutable until first use, including via fluent calls.
          return (...args: unknown[]) => {
            if (property === 'addStage') {
              args[0] = snapshot(args[0]);
              assertReadOnlyPipeline(args);
            }
            if (target.id === undefined && property !== 'close') assertReadOnlyPipeline(target.pipeline);
            return wrapResult(Reflect.apply(member, target, args));
          };
        }
        return (...args: unknown[]) => wrapResult(Reflect.apply(member, target, args));
      },
    });
    cache.set(value, proxy);
    return proxy;
  };

  const wrapResult = (value: unknown): unknown => {
    if (value && typeof value === 'object' && 'then' in value && typeof (value as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(value).then((resolved) => wrapKnown(resolved));
    }
    return wrapKnown(value);
  };

  const guardConstructor = <T extends abstract new (...args: never[]) => object>(constructor: T): T => (
    new Proxy(constructor, {
      construct(target, args, newTarget) {
        return wrapKnown(Reflect.construct(target, args, newTarget)) as object;
      },
      get(target, property, receiver) {
        const member = Reflect.get(target, property, receiver) as unknown;
        if (property === 'connect' && typeof member === 'function') {
          return (...args: unknown[]) => wrapResult(Reflect.apply(member, target, args));
        }
        return member;
      },
    }) as T
  );

  const guardedModule = {
    ...mongodb,
    MongoClient: guardConstructor(mongodb.MongoClient),
    GridFSBucket: guardConstructor(mongodb.GridFSBucket),
  } as typeof mongodb;

  return {
    client: wrapKnown(client) as mongodb.MongoClient,
    mongodb: guardedModule,
  };
}

function isGuardedDriverObject(value: unknown): value is object {
  return value instanceof mongodb.MongoClient ||
    value instanceof mongodb.Db ||
    value instanceof mongodb.Collection ||
    value instanceof mongodb.Admin ||
    value instanceof mongodb.AbstractCursor ||
    value instanceof mongodb.GridFSBucket;
}

function blockedMethod(method: string): (...args: unknown[]) => never {
  return () => {
    throw appError('ReadOnlyProtection', `Read-only connection: write operation "${method}()" is blocked.`, {
      hint: 'Use a MongoDB user with the read role for authoritative server-side protection.',
    });
  };
}

// Inspect the same BSON the driver will send, even with getters, toBSON,
// Maps or mutations between cursor construction and its first page. Like the
// driver, send undefined as null: dropping it would widen a filter.
function snapshot(value: unknown): unknown {
  return BSON.deserialize(BSON.serialize({ value }, { ignoreUndefined: false }), { promoteValues: false, bsonRegExp: true }).value;
}

function assertReadOnlyCommand(command: unknown): void {
  const key = command && typeof command === 'object' ? Object.keys(command)[0] : undefined;
  if (key && READ_ONLY_COMMANDS.has(key)) {
    if (key === 'aggregate') assertReadOnlyPipeline((command as mongodb.Document).pipeline);
    if (key === 'explain') assertReadOnlyCommand((command as mongodb.Document).explain);
    return;
  }
  throw appError('ReadOnlyProtection', `Read-only connection: command "${key}" is blocked.`, {
    hint: 'Use a MongoDB user with the read role for authoritative server-side protection.',
  });
}

function assertReadOnlyPipeline(pipeline: unknown): void {
  if (!Array.isArray(pipeline)) return;
  if (!pipeline.some((stage) => containsWriteStage(stage))) return;
  throw appError('ReadOnlyProtection', 'Read-only connection: aggregation with $out/$merge is blocked.', {
    hint: 'Use a MongoDB user with the read role for authoritative server-side protection.',
  });
}

function containsWriteStage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => containsWriteStage(entry));
  return Object.entries(value).some(([key, nested]) => (
    key === '$out' || key === '$merge' || containsWriteStage(nested)
  ));
}
