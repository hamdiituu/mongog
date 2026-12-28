import { EJSON } from 'bson';
import { parseDocumentClauses, parseDocumentExpression } from '../../../features/script-analysis/index.js';
import type { DocumentCriteriaText } from '../../../shared/domain/index.js';
import { renderBson } from '../../../shared/ejson/index.js';

export type Comparison = '$eq' | '$ne' | '$gt' | '$lt';

export function simplePath(path: string[]) {
  return path.every((name) => name && !name.startsWith('$') && !name.includes('.'));
}

export function mergeCellFilter(filter: string, path: string[], op: Comparison, value: unknown): string {
  // Parsing first keeps invalid drafts out and preserves existing logical groups.
  const existing = parseDocumentExpression(filter || '{}', 'Filter').json;
  let clause: Record<string, unknown>;
  if (simplePath(path)) {
    clause = { [path.join('.')]: { [op]: value, ...(value === null && op === '$eq' ? { $exists: true } : {}) } };
  } else {
    const input = path.reduce<unknown>((input, field) => ({
      $getField: { field: { $literal: field }, input },
    }), '$$ROOT');
    clause = { $expr: { [op]: [input, { $literal: value }] } };
  }
  const condition = renderBson(clause, 'mongosh', false, 'editable');
  const source = existing === '{}' ? condition : `{ $and: [\n  ${filter}\n  , ${condition}\n] }`;
  parseDocumentExpression(source, 'Filter');
  return source;
}

export function filteredFields(filter: string) {
  try {
    return parseDocumentClauses(filter).map(({ key }) => key);
  } catch {
    return [];
  }
}

// Convert explicit canonical BSON wrappers to callable shell constructors, from
// the outside in because a $date wrapper contains another one. Leave ordinary
// numbers (especially sort directions) as JS numbers.
function decodeWrappers(item: unknown): unknown {
  if (Array.isArray(item)) return item.map(decodeWrappers);
  if (!item || typeof item !== 'object') return item;
  if (Object.keys(item).some((key) => key.startsWith('$'))) {
    const decoded = EJSON.deserialize(item, { relaxed: false });
    if (decoded instanceof Date || decoded?._bsontype) return decoded;
  }
  return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, decodeWrappers(value)]));
}

function queryObject(source: string) {
  const { json } = parseDocumentExpression(source || '{}');
  return renderBson(decodeWrappers(JSON.parse(json)), 'mongosh', false, 'editable');
}

export function documentsQuery(collection: string, criteria: DocumentCriteriaText, pageSize: number) {
  const options = [
    ...(criteria.projection ? [`projection: ${queryObject(criteria.projection)}`] : []),
    ...(criteria.sort ? [`sort: ${queryObject(criteria.sort)}`] : []),
    `limit: ${pageSize}`,
  ];
  return `db.collection(${JSON.stringify(collection)}).find(${queryObject(criteria.filter)}, {\n  ${options.join(',\n  ')}\n});\n`;
}
