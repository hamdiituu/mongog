/** Read/write concerns, read preferences and the enums the driver exports. */
import type { Document } from 'bson';
import { MongoInvalidArgumentError } from './errors.js';

export const ReadConcernLevel = Object.freeze({
  local: 'local', majority: 'majority', linearizable: 'linearizable', available: 'available', snapshot: 'snapshot',
});
export const ReadPreferenceMode = Object.freeze({
  primary: 'primary', primaryPreferred: 'primaryPreferred', secondary: 'secondary',
  secondaryPreferred: 'secondaryPreferred', nearest: 'nearest',
});
export const ProfilingLevel = Object.freeze({ off: 'off', slowOnly: 'slow_only', all: 'all' });
export const ReturnDocument = Object.freeze({ BEFORE: 'before', AFTER: 'after' });
export const CursorTimeoutMode = Object.freeze({ ITERATION: 'iteration', LIFETIME: 'cursorLifetime' });
export const BatchType = Object.freeze({ INSERT: 1, UPDATE: 2, DELETE: 3 });
export const ServerApiVersion = Object.freeze({ v1: '1' });
export const ExplainVerbosity = Object.freeze({
  queryPlanner: 'queryPlanner', queryPlannerExtended: 'queryPlannerExtended',
  executionStats: 'executionStats', allPlansExecution: 'allPlansExecution',
});
export const CURSOR_FLAGS = Object.freeze([
  'tailable', 'oplogReplay', 'noCursorTimeout', 'awaitData', 'exhaust', 'partial',
]);

export class ReadConcern {
  level: string;
  constructor(level: string) { this.level = level; }
  static fromOptions(options?: { readConcern?: unknown; level?: string }): ReadConcern | undefined {
    const value = options?.readConcern ?? options?.level;
    if (value === undefined || value === null) return undefined;
    if (value instanceof ReadConcern) return value;
    if (typeof value === 'string') return new ReadConcern(value);
    const level = (value as { level?: string }).level;
    return level ? new ReadConcern(level) : undefined;
  }
  static get MAJORITY(): string { return 'majority'; }
  static get AVAILABLE(): string { return 'available'; }
  static get LINEARIZABLE(): string { return 'linearizable'; }
  static get SNAPSHOT(): string { return 'snapshot'; }
  toJSON(): Document { return { level: this.level }; }
}

export class WriteConcern {
  readonly w?: number | string;
  readonly wtimeoutMS?: number;
  readonly journal?: boolean;
  constructor(w?: number | string, wtimeoutMS?: number, journal?: boolean) {
    if (w !== undefined && w !== null) this.w = Number.isNaN(Number(w)) ? w : Number(w);
    if (wtimeoutMS !== undefined && wtimeoutMS !== null) this.wtimeoutMS = wtimeoutMS;
    if (journal !== undefined && journal !== null) this.journal = journal;
  }
  static fromOptions(options?: Document | WriteConcern | string | number): WriteConcern | undefined {
    if (options === undefined || options === null) return undefined;
    if (options instanceof WriteConcern) return options;
    if (typeof options !== 'object') return new WriteConcern(options);
    const source = (options.writeConcern ?? options) as Document | WriteConcern | string | number;
    if (source instanceof WriteConcern) return source;
    if (typeof source !== 'object') return new WriteConcern(source);
    const { w, wtimeoutMS, wtimeout, journal, j } = source as Record<string, never>;
    if ([w, wtimeoutMS, wtimeout, journal, j].every((value) => value === undefined)) return undefined;
    return new WriteConcern(w, wtimeoutMS ?? wtimeout, journal ?? j);
  }
  /** The server's field names. */
  toCommand(): Document {
    return {
      ...(this.w === undefined ? {} : { w: this.w }),
      ...(this.wtimeoutMS === undefined ? {} : { wtimeout: this.wtimeoutMS }),
      ...(this.journal === undefined ? {} : { j: this.journal }),
    };
  }
  get acknowledged(): boolean { return this.w !== 0; }
}

export class ReadPreference {
  static readonly PRIMARY = 'primary';
  static readonly PRIMARY_PREFERRED = 'primaryPreferred';
  static readonly SECONDARY = 'secondary';
  static readonly SECONDARY_PREFERRED = 'secondaryPreferred';
  static readonly NEAREST = 'nearest';
  static readonly primary = new ReadPreference('primary');
  static readonly primaryPreferred = new ReadPreference('primaryPreferred');
  static readonly secondary = new ReadPreference('secondary');
  static readonly secondaryPreferred = new ReadPreference('secondaryPreferred');
  static readonly nearest = new ReadPreference('nearest');

  readonly mode: string;
  readonly tags?: Document[];
  readonly maxStalenessSeconds?: number;

  constructor(mode: string, tags?: Document[], options: { maxStalenessSeconds?: number } = {}) {
    if (!ReadPreference.isValid(mode)) {
      throw new MongoInvalidArgumentError(`Invalid read preference mode ${JSON.stringify(mode)}`);
    }
    this.mode = mode;
    if (tags) this.tags = tags;
    if (options.maxStalenessSeconds !== undefined) this.maxStalenessSeconds = options.maxStalenessSeconds;
  }

  get preference(): string { return this.mode; }
  static isValid(mode: string): boolean { return Object.hasOwn(ReadPreferenceMode, mode); }
  isValid(mode?: string): boolean { return ReadPreference.isValid(mode ?? this.mode); }
  static fromString(mode: string): ReadPreference { return new ReadPreference(mode); }
  static fromOptions(options?: Document): ReadPreference | undefined {
    const value = options?.readPreference as unknown;
    if (value === undefined || value === null) return undefined;
    if (value instanceof ReadPreference) return value;
    if (typeof value === 'string') {
      return new ReadPreference(value, options?.readPreferenceTags as Document[] | undefined, options);
    }
    const { mode, preference, tags, tagSets, maxStalenessSeconds } = value as {
      mode?: string; preference?: string; tags?: Document[]; tagSets?: Document[]; maxStalenessSeconds?: number;
    };
    return new ReadPreference((mode ?? preference)!, tags ?? tagSets, { maxStalenessSeconds });
  }
  secondaryOk(): boolean { return this.mode !== 'primary'; }
  equals(other: ReadPreference): boolean { return other.mode === this.mode; }
  /** The Rust driver's field names. */
  toHost(): Document {
    const { tags, ...rest } = this.toJSON();
    return this.mode === 'primary' ? { mode: this.mode } : { ...rest, ...(tags ? { tagSets: tags } : {}) };
  }
  toJSON(): Document {
    return {
      mode: this.mode,
      ...(this.tags ? { tags: this.tags } : {}),
      ...(this.maxStalenessSeconds === undefined ? {} : { maxStalenessSeconds: this.maxStalenessSeconds }),
    };
  }
}
