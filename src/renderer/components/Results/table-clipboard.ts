import { renderBson, type BsonDisplayMode, type EjsonEnvelope } from '../../../shared/ejson/index.js';
import { useToastStore } from '../../stores/toasts.js';
import { createDocumentRow, errorMessage, type DocumentRow } from './document-rows.js';
import { tableField, type ResultColumn } from './result-columns.js';

export type CopyCell = 'text' | 'bson' | 'pair' | 'document';
export type CopyRows = 'JSON' | 'CSV' | 'Tab separated';

export function cellText(
  document: Record<string, unknown>, path: string[], action: CopyCell, mode: BsonDisplayMode,
): string {
  if (action === 'document') return renderBson(document, mode, true, 'editable');
  const field = tableField(document, path);
  if (field.kind !== 'set') return 'Not Set';
  const value = field.value;
  if (action === 'pair') return renderBson({ [path.at(-1)!]: value }, mode, false);
  if (action === 'text') {
    if (typeof value === 'string') return value;
    if (value instanceof Date) return value.toISOString();
    if (value && typeof value === 'object' && '_bsontype' in value) return String(value);
  }
  return renderBson(value, mode, false);
}

// Same formula protection and escaping as the file exporter, including headers.
function spreadsheetCell(value: string, csv: boolean): string {
  const text = /^\s*[=+\-@]/u.test(value) ? `'${value}` : value;
  if (csv) return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
  return text.replace(/\\/gu, '\\\\').replace(/\t/gu, '\\t').replace(/\r/gu, '\\r').replace(/\n/gu, '\\n');
}

export function selectedText(
  documents: Record<string, unknown>[], columns: ResultColumn[], mode: BsonDisplayMode,
  format: CopyRows, header = false,
): string {
  if (format === 'JSON') return renderBson(documents, 'canonical');
  const csv = format === 'CSV';
  const delimiter = csv ? ',' : '\t';
  const lines = header ? [columns.map(({ label }) => spreadsheetCell(label, csv)).join(delimiter)] : [];
  for (const document of documents) {
    lines.push(columns.map(({ path }) => {
      const field = tableField(document, path);
      if (field.kind !== 'set') return '';
      const value = field.value;
      if (typeof value === 'string') return spreadsheetCell(value, csv);
      return spreadsheetCell(renderBson(value, mode, false), csv);
    }).join(delimiter));
  }
  return lines.join(csv ? '\r\n' : '\n');
}

export type FetchDocument = (envelope: EjsonEnvelope) => Promise<EjsonEnvelope>;

export async function completeDocuments(rows: DocumentRow[], fetchFull: FetchDocument) {
  const documents: Record<string, unknown>[] = [];
  for (const row of rows) {
    const complete = row.envelope.truncated
      ? createDocumentRow(await fetchFull(row.envelope), row.absoluteIndex)
      : row;
    if (!complete.value) throw new Error('Full document unavailable. Refresh and try again.');
    documents.push(complete.value);
  }
  return documents;
}

export function copyRows(
  rows: DocumentRow[], fetchFull: FetchDocument, columns: ResultColumn[], mode: BsonDisplayMode,
  format: CopyRows, header = false,
) {
  return copyText(async () => selectedText(await completeDocuments(rows, fetchFull), columns, mode, format, header));
}

export async function copyText(getText: () => string | Promise<string>) {
  try {
    const text = await getText();
    await navigator.clipboard.writeText(text);
    useToastStore.getState().show('Copied to clipboard.');
  } catch (error) {
    useToastStore.getState().show(`Could not copy. ${errorMessage(error)}`, 'error');
  }
}
