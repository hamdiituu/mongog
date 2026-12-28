/** Public surface of the official driver compared with this folder's driver. */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as ours from './mongodb/index.js';

type Module = Record<string, unknown>;
type Class = { prototype: object; name: string };

const official = createRequire(import.meta.url)('mongodb') as Module;

/** Not carried over: client-side encryption, authentication, monitoring and logging setup. */
const MISSING_EXPORTS = [
  'AuthMechanism', 'AutoEncryptionLoggerLevel', 'CancellationToken', 'ChangeStreamCursor', 'ClientEncryption',
  'Compressor', 'ExplainableCursor', 'GSSAPICanonicalizationValue', 'MongoAWSError', 'MongoAzureError',
  'MongoClientAuthProviders', 'MongoClientBulkWriteCursorError', 'MongoClientBulkWriteExecutionError',
  'MongoCryptAzureKMSRequestError', 'MongoCryptCreateDataKeyError', 'MongoCryptCreateEncryptedCollectionError',
  'MongoCryptError', 'MongoCryptInvalidArgumentError', 'MongoCryptKMSRequestNetworkTimeoutError',
  'MongoDecompressionError', 'MongoGCPError', 'MongoKerberosError', 'MongoLoggableComponent', 'MongoOIDCError',
  'MongoStalePrimaryError', 'ServerType', 'SeverityLevel', 'TopologyType',
];

/** Marked `@internal` in the driver, or instance fields here instead of getters. */
const INTERNAL_MEMBERS = [
  'addToOperationsList', 'autoEncrypter', 'batches', 'bsonOptions', 'checkForNonGenuineHosts', 'cleanup', 'client',
  'cursorInit', 'emitAndLog', 'emitAndLogCommand', 'emitAndLogHeartbeat', 'emitClose', 'fetchBatch', 'getMore',
  'handleWriteError', 'incrementTransactionNumber', 'isDead', 'isPinned', 'loadBalanced', 'monitorCommands',
  'namespace', 'pin', 'resolveExplainTimeoutOptions', 'resumeToken', 'server', 'serverApi', 'serverSession',
  'session', 'shouldForceServerObjectId', 'throwIfInitialized', 'trackCursor', 'transformDocument', 'unpin',
  'writeConcern',
];

const members = (type: Class): string[] => {
  const names = new Set<string>();
  for (let proto = type.prototype; proto && proto !== Object.prototype && proto.constructor.name !== 'EventEmitter'; proto = Object.getPrototypeOf(proto) as object) {
    for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
  }
  return [...names].filter((name) => !name.startsWith('_') && !name.startsWith('$') && !INTERNAL_MEMBERS.includes(name));
};

describe('driver surface', () => {
  it('exports what the official module exports', () => {
    const missing = Object.keys(official).filter((name) => !(name in ours) && !name.endsWith('Event'));
    expect(missing.filter((name) => !MISSING_EXPORTS.includes(name))).toEqual([]);
  });

  it.each([
    'MongoClient', 'Db', 'Collection', 'Admin', 'FindCursor', 'AggregationCursor', 'ListCollectionsCursor',
    'ListIndexesCursor', 'ClientSession', 'ChangeStream', 'GridFSBucket',
    'OrderedBulkOperation', 'UnorderedBulkOperation', 'ReadPreference', 'MongoServerError',
  ])('%s has the same public members', (name) => {
    const available = new Set(members((ours as unknown as Record<string, Class>)[name]!));
    expect(members(official[name] as Class).filter((member) => !available.has(member))).toEqual([]);
  });
});
