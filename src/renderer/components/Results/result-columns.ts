import { renderBson, type BsonDisplayMode } from '../../../shared/ejson/index.js';
import type { BsonTableField } from '../Common/BsonTableCell.js';
import type { DocumentRow } from './document-rows.js';

export interface ResultColumn {
  path: string[];
  label: string;
  expandable: boolean;
}

export function isEmbedded(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

// Keep segments intact. ["address.city"] is a single key, address.city is two.
export function fieldPath(path: string[]): string {
  return path.map((name, index) => !name || /[.\[\]]/.test(name)
    ? `[${JSON.stringify(name)}]`
    : (index ? '.' : '') + name).join('');
}

export function tableField(document: DocumentRow['value'], path: string[]): BsonTableField {
  if (!document) return { kind: 'unavailable', value: undefined };
  let value: unknown = document;
  for (const name of path) {
    if (!isEmbedded(value) || !Object.hasOwn(value, name)) return { kind: 'not-set', value: undefined };
    value = value[name];
  }
  return { kind: 'set', value };
}

export function resultColumns(
  names: string[], rows: DocumentRow[], expanded: Set<string>, order: string[],
): ResultColumn[] {
  const columns: ResultColumn[] = [];
  function visit(path: string[]) {
    const label = fieldPath(path);
    const children = new Set<string>();
    let mixed = false;
    for (const row of rows) {
      const field = tableField(row.value, path);
      if (field.kind !== 'set') continue;
      if (isEmbedded(field.value)) {
        for (const key of Object.keys(field.value)) children.add(key);
      } else {
        mixed = true;
      }
    }
    const expandable = children.size > 0;
    // Keep arrays and scalars accessible on pages with mixed shapes.
    if (!expandable || mixed || !expanded.has(label)) columns.push({ path, label, expandable });
    if (expanded.has(label)) {
      for (const child of children) visit([...path, child]);
    }
  }
  for (const name of names) visit([name]);
  if (!order.length) return columns;
  const ranks = new Map(order.map((key, index) => [key, index]));
  return columns.sort((a, b) => (ranks.get(a.label) ?? order.length) - (ranks.get(b.label) ?? order.length));
}

export function fitColumn(
  column: ResultColumn, rows: DocumentRow[], mode: BsonDisplayMode, measure: (text: string) => number,
): number {
  let width = Math.max(90, measure(column.label) + 70);
  for (const row of rows) {
    if (width >= 720) break;
    const field = tableField(row.value, column.path);
    const text = field.kind === 'set' ? renderBson(field.value, mode, false) : 'Not Set';
    width = Math.max(width, measure(text.slice(0, 101)) + 24);
  }
  return Math.min(720, Math.ceil(width));
}

/** An array opened as its own table: of one document, or of every document on the page. */
export interface OpenedArray {
  path: string[];
  rowKey?: string;
}

export const PARENT_ID_COLUMN = 'document _id';
export const ELEMENT_COLUMN = 'value';

export function hasArray(rows: DocumentRow[], path: string[]): boolean {
  return rows.some((row) => Array.isArray(tableField(row.value, path).value));
}

/** One row for each element. Elements that are not objects get a single value column. */
export function arrayRows(rows: DocumentRow[], { path, rowKey }: OpenedArray): DocumentRow[] {
  const result: DocumentRow[] = [];
  for (const row of rows) {
    if (rowKey !== undefined && row.key !== rowKey) continue;
    const { value } = tableField(row.value, path);
    if (!Array.isArray(value)) continue;
    value.forEach((element: unknown, index) => {
      result.push({
        key: `${row.key}:${index}`,
        absoluteIndex: rowKey === undefined ? result.length : index,
        envelope: { ejson: '', byteSize: 0, truncated: false },
        value: {
          ...(rowKey === undefined ? { [PARENT_ID_COLUMN]: row.value?._id } : {}),
          ...(isEmbedded(element) ? element : { [ELEMENT_COLUMN]: element }),
        },
      });
    });
  }
  return result;
}

export function arrayColumns(rows: DocumentRow[]): string[] {
  const names = new Set<string>();
  for (const row of rows) for (const name of Object.keys(row.value ?? {})) names.add(name);
  return [...names];
}
