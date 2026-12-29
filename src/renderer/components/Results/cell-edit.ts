/** Pure rules for editing one field of a document from its table cell. */
import { Decimal128, Double, Int32, Long, ObjectId } from 'bson';
import { parseValueExpression } from '../../../features/script-analysis/index.js';
import { bulkFieldPathError } from '../../../shared/collection-update.js';
import { renderBson } from '../../../shared/ejson/index.js';
import { bsonTypeName } from './page-tree.js';
import { isEmbedded, tableField } from './result-columns.js';

export const CELL_TYPES = [
  'String', 'Int32', 'Long', 'Double', 'Decimal128', 'Boolean', 'Date', 'ObjectId', 'Null', 'BSON',
] as const;
/** BSON is any typed value written as shell syntax, for objects, arrays and rare types. */
export type CellType = (typeof CELL_TYPES)[number];

export type FieldChange =
  | { kind: 'set'; path: string[]; valueEjson: string }
  | { kind: 'unset'; path: string[] }
  | { kind: 'rename'; path: string[]; name: string };

export type Document = Record<string, unknown>;

/** Why this path cannot be written with an update, or null when it can. */
export function fieldPathProblem(path: string[]): string | null {
  if (path[0] === '_id') return 'The immutable _id field cannot be changed.';
  if (path.some((name) => name.includes('.'))) {
    return 'A field name with a dot cannot be changed here. Edit the whole document instead.';
  }
  if (path.some((name) => name !== name.trim())) {
    return 'A field name that starts or ends with a space cannot be changed here. Edit the whole document instead.';
  }
  return bulkFieldPathError(path.join('.'));
}

/** Like fieldPathProblem, and a missing cell needs a parent that can hold the field. */
export function cellProblem(document: Document, path: string[]): string | null {
  const problem = fieldPathProblem(path);
  if (problem) return problem;
  for (let depth = 1; depth < path.length; depth++) {
    const parent = tableField(document, path.slice(0, depth));
    if (parent.kind === 'set' && !isEmbedded(parent.value)) {
      return `${path.slice(0, depth).join('.')} is not an object in this document.`;
    }
  }
  return null;
}

export function editableCell(document: Document, path: string[]): { type: CellType; text: string } {
  const field = tableField(document, path);
  if (field.kind !== 'set') return { type: 'String', text: '' };
  const { value } = field;
  const type = bsonTypeName(value) as CellType;
  if (type === 'String') return { type, text: value as string };
  if (type === 'Null') return { type, text: '' };
  // Dates outside the years 0 to 9999 have another notation.
  if (type === 'Date' && DATE.test(safeIso(value as Date))) return { type, text: (value as Date).toISOString() };
  if (type !== 'BSON' && type !== 'Date' && CELL_TYPES.includes(type)) return { type, text: String(value) };
  return { type: 'BSON', text: renderBson(value, 'mongosh', true, 'editable') };
}

const safeIso = (date: Date) => Number.isNaN(date.getTime()) ? '' : date.toISOString();

const DATE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})?)?$/u;

function parseDate(text: string): Date {
  const [, day, time = '00:00', zone = 'Z'] = DATE.exec(text) ?? [];
  const date = new Date(`${day}T${time}${zone}`);
  // JavaScript moves 30 February to March instead of refusing it.
  if (!day || Number.isNaN(date.getTime()) || !new Date(`${day}T00:00Z`).toJSON()?.startsWith(day)) {
    throw new Error('Write a date like 2026-12-29 or 2026-12-29T18:30:00Z. Without a time zone it is UTC.');
  }
  return date;
}

function parseWhole(text: string, min: bigint, max: bigint, type: string): bigint {
  const value = /^[+-]?\d+$/u.test(text) ? BigInt(text.replace('+', '')) : null;
  if (value === null || value < min || value > max) {
    throw new Error(`${type} is a whole number from ${min} to ${max}.`);
  }
  return value;
}

function typedValue(type: Exclude<CellType, 'BSON'>, source: string): unknown {
  if (type === 'String') return source;
  if (type === 'Null') return null;
  const text = source.trim();
  switch (type) {
    case 'Int32':
      return new Int32(Number(parseWhole(text, -(2n ** 31n), 2n ** 31n - 1n, type)));
    case 'Long':
      return Long.fromString(String(parseWhole(text, -(2n ** 63n), 2n ** 63n - 1n, type)));
    case 'Double': {
      const value = Number(text);
      if (!text || (Number.isNaN(value) && text !== 'NaN')) throw new Error('Write a number like 12.5.');
      return new Double(value);
    }
    case 'Decimal128':
      try {
        return Decimal128.fromString(text);
      } catch {
        throw new Error('Write a decimal number with at most 34 digits.');
      }
    case 'Boolean':
      if (text !== 'true' && text !== 'false') throw new Error('Write true or false.');
      return text === 'true';
    case 'Date':
      return parseDate(text);
    case 'ObjectId':
      if (!/^[\da-f]{24}$/iu.test(text)) throw new Error('An ObjectId has 24 hexadecimal characters.');
      return new ObjectId(text);
  }
}

/** Canonical Extended JSON of the edited value. Throws a message for the user. */
export function parseCell(type: CellType, source: string): string {
  return type === 'BSON'
    ? parseValueExpression(source, 'Value').json
    : renderBson(typedValue(type, source), 'canonical', false);
}

/** Text for the new type after the user switches it; keeps text that both types can hold. */
export function convertCellText(document: Document, path: string[], type: CellType, text: string): string {
  if (type === 'BSON') {
    const field = tableField(document, path);
    if (field.kind === 'set' && text === editableCell(document, path).text) {
      return renderBson(field.value, 'mongosh', true, 'editable');
    }
    return JSON.stringify(text);
  }
  if (type === 'Null') return '';
  if (type === 'Boolean') return text === 'true' ? 'true' : 'false';
  if (type === 'Date' && !text.trim()) return new Date().toISOString();
  return text;
}

/**
 * The document with one field renamed in place. An update with $rename would
 * move the field to the end of the document.
 */
export function renameField(document: Document, path: string[], name: string): Document {
  const problem = fieldPathProblem(path) ?? fieldPathProblem([...path.slice(0, -1), name]);
  if (problem) throw new Error(problem);
  const [head, ...rest] = path;
  if (rest.length) {
    const child = document[head!];
    if (!isEmbedded(child)) throw new Error('The field is not set on this document.');
    return { ...document, [head!]: renameField(child, rest, name) };
  }
  if (!Object.hasOwn(document, head!)) throw new Error('The field is not set on this document.');
  if (name !== head && Object.hasOwn(document, name)) throw new Error(`This document already has a field named ${name}.`);
  return Object.fromEntries(Object.entries(document).map(([key, value]) => [key === head ? name : key, value]));
}

/** A copy that MongoDB accepts as a new document. */
export function duplicateSource(document: Document, mode: Parameters<typeof renderBson>[1]): string {
  const { _id, ...rest } = document;
  void _id;
  return renderBson(rest, mode, true, 'editable');
}

