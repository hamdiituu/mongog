/** Pure helpers for the Tree and JSON views of one loaded page. */
import { renderBson, type BsonDisplayMode } from '../../../shared/ejson/index.js';
import type { DocumentRow } from './document-rows.js';
import { isEmbedded } from './result-columns.js';

export interface TreeNode {
  id: string;
  parentId: string | null;
  depth: number;
  name: string;
  value: unknown;
  expandable: boolean;
  position: number;
  siblings: number;
  /** The document row, on root nodes only. */
  row?: DocumentRow;
}

/** Expand all is a default plus exceptions, so it needs no list of every id. */
export interface TreeExpansion {
  all: boolean;
  exceptions: Set<string>;
}

export interface JsonLine {
  id: string;
  text: string;
  /** Set on the placeholder line of a shortened document. */
  shortened?: DocumentRow;
}

export function isExpanded(expansion: TreeExpansion, id: string): boolean {
  return expansion.all !== expansion.exceptions.has(id);
}

export function setExpanded(expansion: TreeExpansion, ids: string[], open: boolean): TreeExpansion {
  const exceptions = new Set(expansion.exceptions);
  for (const id of ids) {
    if (open === expansion.all) exceptions.delete(id);
    else exceptions.add(id);
  }
  return { ...expansion, exceptions };
}

function childEntries(value: unknown): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item]);
  return isEmbedded(value) ? Object.entries(value) : [];
}

function rootNodes(rows: DocumentRow[]): TreeNode[] {
  return rows.map((row, index) => ({
    id: row.key, parentId: null, depth: 0, name: String(row.absoluteIndex + 1), value: row.value,
    expandable: childEntries(row.value).length > 0, position: index + 1, siblings: rows.length, row,
  }));
}

function childNodes(parent: TreeNode): TreeNode[] {
  const entries = childEntries(parent.value);
  return entries.map(([name, value], index) => ({
    id: `${parent.id}/${JSON.stringify(name)}`, parentId: parent.id, depth: parent.depth + 1, name, value,
    expandable: childEntries(value).length > 0, position: index + 1, siblings: entries.length,
  }));
}

/** Visit nodes in display order; `enter` decides whether children are visited. */
function walk(rows: DocumentRow[], enter: (node: TreeNode) => boolean): void {
  const pending = rootNodes(rows).reverse();
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (enter(node) && node.expandable) {
      const children = childNodes(node);
      for (let index = children.length - 1; index >= 0; index -= 1) pending.push(children[index]!);
    }
  }
}

export function visibleNodes(rows: DocumentRow[], expansion: TreeExpansion): TreeNode[] {
  const nodes: TreeNode[] = [];
  walk(rows, (node) => {
    nodes.push(node);
    return isExpanded(expansion, node.id);
  });
  return nodes;
}

export function nodeText(node: TreeNode, mode: BsonDisplayMode): string {
  if (node.row && !node.row.value) return node.row.envelope.truncated ? 'Shortened document' : 'Document unavailable';
  if (node.row && node.row.value && Object.hasOwn(node.row.value, '_id')) {
    return renderBson(node.row.value._id, mode, false);
  }
  if (Array.isArray(node.value)) return node.value.length === 1 ? '1 item' : `${node.value.length} items`;
  if (isEmbedded(node.value)) {
    const count = Object.keys(node.value).length;
    return count === 1 ? '1 field' : `${count} fields`;
  }
  return renderBson(node.value, mode, false);
}

/** Search every node, open or not. Only names and scalar values count. */
export function searchTree(
  rows: DocumentRow[], query: string, mode: BsonDisplayMode,
): Array<{ id: string; ancestors: string[] }> {
  const needle = query.toLocaleLowerCase();
  if (!needle) return [];
  const parents = new Map<string, string | null>();
  const matches: Array<{ id: string; ancestors: string[] }> = [];
  walk(rows, (node) => {
    parents.set(node.id, node.parentId);
    if (node.row) return true;
    const container = Array.isArray(node.value) || isEmbedded(node.value);
    if (node.name.toLocaleLowerCase().includes(needle) ||
      (!container && nodeText(node, mode).toLocaleLowerCase().includes(needle))) {
      const ancestors: string[] = [];
      for (let id = node.parentId; id !== null; id = parents.get(id) ?? null) ancestors.push(id);
      matches.push({ id: node.id, ancestors });
    }
    return true;
  });
  return matches;
}

export function bsonTypeName(value: unknown): string {
  if (value === null) return 'Null';
  if (value === undefined) return 'Undefined';
  if (Array.isArray(value)) return 'Array';
  if (value instanceof Date) return 'Date';
  if (value instanceof RegExp) return 'Regex';
  if (typeof value === 'object') {
    if (!('_bsontype' in value)) return 'Object';
    const type = String(value._bsontype);
    return type === 'BSONRegExp' ? 'Regex' : type;
  }
  if (typeof value === 'bigint') return 'Long';
  if (typeof value === 'number') return 'Double';
  return typeof value === 'string' ? 'String' : 'Boolean';
}

export function jsonLines(rows: DocumentRow[], mode: BsonDisplayMode): JsonLine[] {
  const lines: JsonLine[] = [];
  rows.forEach((row, rowIndex) => {
    const comma = rowIndex < rows.length - 1 ? ',' : '';
    if (!row.value) {
      lines.push({
        id: `${row.key}:0`,
        text: `/* Document ${row.absoluteIndex + 1} is ${row.envelope.truncated ? 'shortened' : 'unavailable'} */`,
        ...(row.envelope.truncated ? { shortened: row } : {}),
      });
      return;
    }
    const text = renderBson(row.value, mode) + comma;
    text.split('\n').forEach((line, index) => lines.push({ id: `${row.key}:${index}`, text: line }));
  });
  return lines;
}

export function searchLines(lines: JsonLine[], query: string): number[] {
  const needle = query.toLocaleLowerCase();
  if (!needle) return [];
  return lines.flatMap(({ text, shortened }, index) => (
    !shortened && text.toLocaleLowerCase().includes(needle) ? [index] : []
  ));
}
