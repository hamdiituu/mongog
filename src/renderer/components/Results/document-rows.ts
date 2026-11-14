/** Pure helpers for the collection Documents view: rows, criteria and error checks. */
import { parseDocumentExpression } from '../../../features/script-analysis/index.js';
import type {
  CollectionBulkDeleteResult,
  CollectionBulkUpdateResult,
  DocumentCriteriaText,
} from '../../../shared/domain/index.js';
import {
  parseEjson,
  renderBson,
  type BsonDisplayMode,
  type EjsonEnvelope,
} from '../../../shared/ejson/index.js';
import type { ColumnSortDirection } from '../../collection-column-sort.js';
import type { CriteriaKind } from '../../monaco/object-expression-models.js';

export const EMPTY_FILTER = '{}';

export type EditorMode = 'view' | 'edit' | 'new';

export interface BulkEditorState {
  originals: DocumentRow[];
  mode: 'field' | 'replace';
  fieldPath: string;
  fieldOperation: 'set' | 'unset';
  fieldValueText: string;
  fullDocumentsText: string;
  validationError: string | null;
}

export interface BulkFailureState {
  operation: 'update' | 'delete';
  summary: string;
  errors: Array<{ rowNumber: number; message: string }>;
}

export interface DocumentFetchState {
  operationId: string;
  label: string;
  cancelling: boolean;
}

export interface DocumentRow {
  key: string;
  absoluteIndex: number;
  envelope: EjsonEnvelope;
  value: Record<string, unknown> | null;
}

export function columnSortLabel(
  column: string,
  indicator?: { direction: ColumnSortDirection; priority: number },
): string {
  if (!indicator) return `Sort ${column} ascending`;
  const direction = indicator.direction === 1 ? 'ascending' : 'descending';
  const next = indicator.direction === 1 ? 'descending' : 'remove sort';
  return `${column}, sorted ${direction}, priority ${indicator.priority}; activate to ${next}`;
}

export function createDocumentRow(envelope: EjsonEnvelope, absoluteIndex: number): DocumentRow {
  const value = envelope.truncated ? null : parseDocumentValue(envelope);
  const id = value && Object.hasOwn(value, '_id') ? renderBson(value._id, 'canonical', false) : null;
  return {
    key: id ? `${id}:${absoluteIndex}` : `document:${absoluteIndex}`,
    absoluteIndex,
    envelope,
    value,
  };
}

export function documentRowId(row: DocumentRow): string | null {
  return row.value && Object.hasOwn(row.value, '_id')
    ? renderBson(row.value._id, 'canonical', false)
    : null;
}

export function parseDocumentArrayJson(source: string): Record<string, unknown>[] {
  const value = parseEjson<unknown>({
    ejson: source,
    byteSize: source.length,
    truncated: false,
  });
  if (!Array.isArray(value) || value.some((entry) => !isDocumentValue(entry))) {
    throw new Error('Documents must be an array of document objects.');
  }
  return value as Record<string, unknown>[];
}

export function alignBulkReplacementDocuments(
  originals: DocumentRow[],
  edited: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (edited.length !== originals.length) {
    throw new Error('Full document edit must keep exactly one document for every selected row.');
  }
  const editedById = new Map<string, Record<string, unknown>>();
  for (const document of edited) {
    if (!Object.hasOwn(document, '_id')) throw new Error('Every edited document must keep its _id field.');
    const id = renderBson(document._id, 'canonical', false);
    if (editedById.has(id)) throw new Error('Edited documents cannot contain duplicate _id values.');
    editedById.set(id, document);
  }
  return originals.map((row) => {
    const id = documentRowId(row);
    if (!id) throw new Error('Every selected document must include an _id field.');
    const replacement = editedById.get(id);
    if (!replacement) throw new Error('Full document edit must preserve the original _id set.');
    return replacement;
  });
}

export function bulkUpdateSummary(result: CollectionBulkUpdateResult): string {
  return `Bulk update complete: ${result.matchedCount} matched, ${result.modifiedCount} modified, ${result.unchangedCount} unchanged, ${result.failedCount} failed.`;
}

export function bulkDeleteSummary(result: CollectionBulkDeleteResult): string {
  return `Bulk delete complete: ${result.deletedCount} deleted, ${result.failedCount} failed.`;
}

export function parseDocumentValue(envelope: EjsonEnvelope): Record<string, unknown> | null {
  try {
    const value = parseEjson(envelope);
    if (isDocumentValue(value)) return value;
  } catch {
    // The runtime owns validation; an invalid preview is displayed as opaque.
  }
  return null;
}

export function renderDocumentEnvelope(
  envelope: EjsonEnvelope,
  mode: BsonDisplayMode,
  editable = false,
): string {
  try {
    return renderBson(parseEjson(envelope), mode, true, editable ? 'editable' : 'display');
  } catch {
    return envelope.ejson;
  }
}

export function displayModeLabel(mode: BsonDisplayMode): string {
  if (mode === 'mongosh') return 'MongoDB Shell BSON';
  return mode === 'relaxed' ? 'Relaxed Extended JSON' : 'Canonical Extended JSON';
}

export function isDocumentValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sameColumnOrder(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((column, index) => column === right[index]);
}

export function sameCriteria(left: DocumentCriteriaText, right: DocumentCriteriaText): boolean {
  return left.filter === right.filter &&
    left.sort === right.sort &&
    left.projection === right.projection;
}

export function validateCriteria(criteria: DocumentCriteriaText): Record<CriteriaKind, string | null> {
  const errors: Record<CriteriaKind, string | null> = {
    filter: null,
    sort: null,
    projection: null,
  };
  for (const kind of ['filter', 'sort', 'projection'] as const) {
    const source = criteria[kind];
    if (!source && kind !== 'filter') continue;
    try {
      parseDocumentExpression(source, kind.charAt(0).toUpperCase() + kind.slice(1));
    } catch (error) {
      errors[kind] = error instanceof Error ? error.message : String(error);
    }
  }
  return errors;
}

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const category = 'category' in error ? `[${String(error.category)}] ` : '';
    return `${category}${String(error.message)}`;
  }
  return String(error);
}

export function isCancellationError(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'category' in error && error.category === 'Cancellation';
}

/** A page handle (full values, current-page export) expired after the idle timeout. */
export function isExpiredPageError(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'category' in error && error.category === 'CursorNotFound';
}
