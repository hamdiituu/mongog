/** Driver error classes with the names and fields scripts and the UI rely on. */
import type { Document } from 'bson';

export const MongoErrorLabel = Object.freeze({
  RetryableWriteError: 'RetryableWriteError',
  TransientTransactionError: 'TransientTransactionError',
  UnknownTransactionCommitResult: 'UnknownTransactionCommitResult',
  ResumableChangeStreamError: 'ResumableChangeStreamError',
  HandshakeError: 'HandshakeError',
  ResetPool: 'ResetPool',
  PoolRequestedRetry: 'PoolRequestedRetry',
  InterruptInUseConnections: 'InterruptInUseConnections',
  NoWritesPerformed: 'NoWritesPerformed',
  RetryableError: 'RetryableError',
  SystemOverloadedError: 'SystemOverloadedError',
});

export class MongoError extends Error {
  code?: number | string;
  codeName?: string;
  private readonly labels: Set<string>;

  constructor(message: string, options: { cause?: unknown; errorLabels?: string[] } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.labels = new Set(options.errorLabels ?? []);
    Object.defineProperty(this, 'labels', { enumerable: false });
  }

  override get name(): string { return 'MongoError'; }
  get errmsg(): string { return this.message; }
  get errorLabels(): string[] { return [...this.labels]; }
  hasErrorLabel(label: string): boolean { return this.labels.has(label); }
  addErrorLabel(label: string): void { this.labels.add(label); }
}

export class MongoServerError extends MongoError {
  errorResponse: Document;
  writeConcernError?: Document;
  [key: string]: unknown;

  constructor(response: Document) {
    super(String(response.message ?? response.errmsg ?? response.$err ?? 'n/a'), {
      errorLabels: Array.isArray(response.errorLabels) ? response.errorLabels as string[] : [],
    });
    this.errorResponse = response;
    for (const [key, value] of Object.entries(response)) {
      if (!['errorLabels', 'errmsg', 'message', 'name'].includes(key)) this[key] = value;
    }
  }

  override get name(): string { return 'MongoServerError'; }
}

export class MongoWriteConcernError extends MongoServerError {
  result: Document;
  constructor(result: Document) {
    super({ ...result, ...(result.writeConcernError as Document) });
    this.result = result;
    this.errInfo = (result.writeConcernError as Document | undefined)?.errInfo;
  }
  override get name(): string { return 'MongoWriteConcernError'; }
}

type ErrorClass = new (message: string, options?: { cause?: unknown; errorLabels?: string[] }) => MongoError;

/** `class <name> extends <parent>` whose `name` getter reports the class name. */
function derive(name: string, parent: ErrorClass): ErrorClass {
  const derived = { [name]: class extends parent { override get name(): string { return name; } } }[name]!;
  return derived as ErrorClass;
}

export const MongoSystemError = derive('MongoSystemError', MongoError);
export const MongoServerSelectionError = derive('MongoServerSelectionError', MongoSystemError);
export const MongoNetworkError = derive('MongoNetworkError', MongoError);
export const MongoNetworkTimeoutError = derive('MongoNetworkTimeoutError', MongoNetworkError);
export const MongoDriverError = derive('MongoDriverError', MongoError);
export const MongoOperationTimeoutError = derive('MongoOperationTimeoutError', MongoDriverError);
export const MongoParseError = derive('MongoParseError', MongoDriverError);
export const MongoAPIError = derive('MongoAPIError', MongoDriverError);
export const MongoInvalidArgumentError = derive('MongoInvalidArgumentError', MongoAPIError);
export const MongoCompatibilityError = derive('MongoCompatibilityError', MongoAPIError);
export const MongoCursorExhaustedError = derive('MongoCursorExhaustedError', MongoAPIError);
export const MongoCursorInUseError = derive('MongoCursorInUseError', MongoAPIError);
export const MongoTailableCursorError = derive('MongoTailableCursorError', MongoAPIError);
export const MongoExpiredSessionError = derive('MongoExpiredSessionError', MongoAPIError);
export const MongoTransactionError = derive('MongoTransactionError', MongoAPIError);
export const MongoNotConnectedError = derive('MongoNotConnectedError', MongoAPIError);
export const MongoClientClosedError = derive('MongoClientClosedError', MongoAPIError);
export const MongoTopologyClosedError = derive('MongoTopologyClosedError', MongoAPIError);
export const MongoServerClosedError = derive('MongoServerClosedError', MongoAPIError);
export const MongoBatchReExecutionError = derive('MongoBatchReExecutionError', MongoAPIError);
export const MongoMissingCredentialsError = derive('MongoMissingCredentialsError', MongoAPIError);
export const MongoMissingDependencyError = derive('MongoMissingDependencyError', MongoAPIError);
export const MongoRuntimeError = derive('MongoRuntimeError', MongoDriverError);
export const MongoUnexpectedServerResponseError = derive('MongoUnexpectedServerResponseError', MongoRuntimeError);
export const MongoChangeStreamError = derive('MongoChangeStreamError', MongoRuntimeError);
export const MongoGridFSStreamError = derive('MongoGridFSStreamError', MongoRuntimeError);
export const MongoGridFSChunkError = derive('MongoGridFSChunkError', MongoRuntimeError);

const BY_NAME: Record<string, ErrorClass> = {
  MongoServerSelectionError,
  MongoNetworkError,
  MongoNetworkTimeoutError,
  MongoOperationTimeoutError,
  MongoInvalidArgumentError,
  MongoTransactionError,
  MongoRuntimeError,
};

interface HostError {
  name: string;
  message: string;
  code?: number;
  codeName?: string;
  errorLabels?: string[];
}

/** Rebuild the driver error for a failed Rust operation. */
export function hostError(error: HostError, response?: Document): MongoError {
  if (error.name === 'MongoServerError' || error.name === 'MongoWriteConcernError') {
    return new MongoServerError({
      ...response,
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.codeName ? { codeName: error.codeName } : {}),
      errorLabels: error.errorLabels ?? [],
    });
  }
  return new (BY_NAME[error.name] ?? MongoRuntimeError)(error.message, { errorLabels: error.errorLabels ?? [] });
}

/** Methods this build does not carry fail loudly instead of being undefined. */
export function unsupported(method: string): never {
  throw new MongoCompatibilityError(`${method} is not available in this version of MongoG.`);
}
