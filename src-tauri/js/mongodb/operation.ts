/** Option inheritance and command execution shared by every driver class. */
import { BSON, type Document } from 'bson';
import { startOperation } from '../native.js';
import { ReadConcern, ReadPreference, WriteConcern } from './concerns.js';
import { hostError, MongoError, MongoOperationTimeoutError, MongoServerError, MongoWriteConcernError } from './errors.js';
import type { ClientSession } from './session.js';

export type Options = Record<string, unknown>;

const BSON_OPTIONS = [
  'raw', 'useBigInt64', 'promoteLongs', 'promoteValues', 'promoteBuffers', 'ignoreUndefined',
  'bsonRegExp', 'serializeFunctions', 'fieldsAsRaw', 'enableUtf8Validation', 'checkKeys',
] as const;

/** Settings a client passes down to databases, collections and operations. */
export interface Scope {
  readonly clientId: number;
  readonly readPreference?: ReadPreference;
  readonly readConcern?: ReadConcern;
  readonly writeConcern?: WriteConcern;
  readonly timeoutMS?: number;
  readonly bson: Options;
}

export function inherit(parent: Scope, options: Options = {}): Scope {
  const bson = { ...parent.bson };
  for (const key of BSON_OPTIONS) if (options[key] !== undefined) bson[key] = options[key];
  const pick = <K extends keyof Scope>(key: K, own: Scope[K]) => {
    const value = own ?? parent[key];
    return value === undefined ? {} : { [key]: value };
  };
  return {
    clientId: parent.clientId,
    bson,
    ...pick('readPreference', ReadPreference.fromOptions(options)),
    ...pick('readConcern', ReadConcern.fromOptions(options)),
    ...pick('writeConcern', options.writeConcern === undefined ? undefined : WriteConcern.fromOptions(options)),
    ...pick('timeoutMS', options.timeoutMS as number | undefined),
  };
}

// Requests stay below the server's 16 MiB command limit; the envelope adds a little.
BSON.setInternalBufferSize(20 * 1024 * 1024);

export function encode(value: Document, bson: Options = {}): Uint8Array {
  return BSON.serialize(value, {
    ignoreUndefined: bson.ignoreUndefined === true,
    serializeFunctions: bson.serializeFunctions === true,
    checkKeys: bson.checkKeys === true,
  });
}

/** Run one Rust operation and rebuild its driver error when it fails. */
export async function invoke(name: string, payload: Document, bson: Options = {}): Promise<Document> {
  try {
    const bytes = await startOperation(name, encode(payload, bson));
    return BSON.deserialize(bytes, bson as never);
  } catch (error) {
    if (error instanceof Error) throw error;
    const { response, ...host } = error as { response?: string } & Parameters<typeof hostError>[0];
    throw hostError(host, response ? BSON.EJSON.parse(response) as Document : undefined);
  }
}

/** Absolute budget shared by the commands of one operation; undefined = none. */
export class Deadline {
  private readonly expiresAt: number;
  constructor(readonly timeoutMS: number) { this.expiresAt = performance.now() + timeoutMS; }
  static from(timeoutMS: number | undefined): Deadline | undefined {
    return timeoutMS ? new Deadline(timeoutMS) : undefined;
  }
  remaining(): number {
    const left = Math.ceil(this.expiresAt - performance.now());
    if (left <= 0) throw new MongoOperationTimeoutError(`Timed out after ${this.timeoutMS}ms`);
    return left;
  }
}

export interface CommandContext {
  scope: Scope;
  session?: ClientSession | undefined;
  deadline?: Deadline | undefined;
  /** Overrides the inherited read preference; reads only. */
  readPreference?: ReadPreference | undefined;
}

export function contextFor(scope: Scope, options: Options = {}): CommandContext {
  const own = inherit(scope, options);
  return {
    scope: own,
    session: options.session as ClientSession | undefined,
    deadline: Deadline.from(own.timeoutMS),
    readPreference: own.readPreference,
  };
}

const inTransaction = (context: CommandContext): boolean => context.session?.inTransaction() === true;

/** Read concern and `maxTimeMS` fields for a read command. */
export function readFields(context: CommandContext): Document {
  const concern = inTransaction(context) ? undefined : context.scope.readConcern;
  return concern ? { readConcern: concern.toJSON() } : {};
}

export function writeFields(context: CommandContext): Document {
  const concern = inTransaction(context) ? undefined : context.scope.writeConcern?.toCommand();
  return concern && Object.keys(concern).length > 0 ? { writeConcern: concern } : {};
}

export const isAcknowledged = (context: CommandContext): boolean =>
  inTransaction(context) || context.scope.writeConcern?.acknowledged !== false;

/** Fields every Rust command operation takes next to the command itself. */
export async function envelope(context: CommandContext, database: string): Promise<Document> {
  context.session?.assertUsable();
  await context.session?.ready();
  const preference = context.readPreference;
  return {
    client: context.scope.clientId,
    db: database,
    ...(context.session ? { session: context.session.handle } : {}),
    ...(preference && !inTransaction(context) ? { readPreference: preference.toHost() } : {}),
    ...(context.deadline ? { timeoutMS: context.deadline.remaining() } : {}),
  };
}

/** A server-side timeout under a client budget reads as the client's timeout. */
export function asOperationTimeout(error: unknown, context: CommandContext): unknown {
  return context.deadline && error instanceof MongoError && error.code === 50
    ? new MongoOperationTimeoutError(`Timed out after ${context.deadline.timeoutMS}ms`, { cause: error })
    : error;
}

export async function runCommand(
  context: CommandContext,
  database: string,
  command: Document,
): Promise<Document> {
  const budget = context.deadline ? { maxTimeMS: context.deadline.remaining() } : {};
  try {
    const reply = await invoke('command', {
      ...await envelope(context, database),
      command: withFields(command, budget),
    }, context.scope.bson);
    return reply;
  } catch (error) {
    throw asOperationTimeout(error, context);
  }
}

/** Append fields to a command that may be a Map, keeping its key order. */
export function withFields(command: Document, fields: Document): Document {
  if (command instanceof Map) return new Map([...command, ...Object.entries(fields)]) as unknown as Document;
  return { ...command, ...fields };
}

/** Throw the first write or write-concern error of an `ok: 1` write reply. */
export function assertWriteReply(reply: Document): Document {
  const [first] = (reply.writeErrors ?? []) as Document[];
  if (first) throw new MongoServerError(first);
  if (reply.writeConcernError) throw new MongoWriteConcernError(reply);
  return reply;
}

/** Copy only the options that are set, in the given order. */
export function defined(options: Options, keys: readonly string[]): Document {
  const out: Document = {};
  for (const key of keys) if (options[key] !== undefined && options[key] !== null) out[key] = options[key];
  return out;
}

type Direction = unknown;

function direction(value: unknown): Direction {
  const text = String(value).toLowerCase();
  if (typeof value === 'object' && value !== null) return value;
  if (text === 'ascending' || text === 'asc' || text === '1') return 1;
  if (text === 'descending' || text === 'desc' || text === '-1') return -1;
  return value;
}

/** Sort and index specs: string, object, Map, `[key, dir]` or a list of those. */
export function keySpec(spec: unknown, fallback?: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const add = (key: unknown, value: unknown) => out.set(String(key), direction(value ?? 1));
  if (spec === undefined || spec === null) return out;
  if (typeof spec === 'string') add(spec, fallback);
  else if (spec instanceof Map) for (const [key, value] of spec) add(key, value);
  else if (Array.isArray(spec)) {
    const isPair = spec.length === 2 && typeof spec[0] === 'string'
      && /^(?:1|-1|asc|desc|ascending|descending|text|2d|2dsphere|hashed)$/u.test(String(spec[1]));
    if (isPair) add(spec[0], spec[1]);
    else for (const entry of spec) for (const [key, value] of keySpec(entry)) add(key, value);
  } else for (const [key, value] of Object.entries(spec as object)) add(key, value);
  return out;
}
