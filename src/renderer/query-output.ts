import type { QueryResult } from '../shared/domain/index.js';
import type { AppError } from '../shared/errors/index.js';
import {
  parseEjson,
  renderBson,
  type BsonDisplayMode,
  type EjsonEnvelope,
} from '../shared/ejson/index.js';
import { renderQueryEnvelope } from './envelope-output.js';
import { formatConsoleOutput } from './console-output.js';

export { renderQueryEnvelope };

export function formatQueryResultOutput(result: QueryResult, mode: BsonDisplayMode): string {
  switch (result.kind) {
    case 'documents':
      return renderBson(result.documents.map(envelopeValue), mode, true);
    case 'scalar':
    case 'command':
      return renderQueryEnvelope(result.value, mode, true);
    case 'write': {
      const summary: Record<string, unknown> = { op: result.op };
      if (result.insertedCount !== undefined) summary.inserted = result.insertedCount;
      if (result.matchedCount !== undefined) summary.matched = result.matchedCount;
      if (result.modifiedCount !== undefined) summary.modified = result.modifiedCount;
      if (result.deletedCount !== undefined) summary.deleted = result.deletedCount;
      if (result.upsertedCount !== undefined) summary.upserted = result.upsertedCount;
      if (result.raw) summary.raw = envelopeValue(result.raw);
      return renderBson(summary, mode, true);
    }
    case 'console':
      return formatConsoleOutput(result.entries, mode);
    case 'changeStream':
      return `Change stream ${result.streamId.slice(0, 8)}… (${result.buffered} buffered)`;
    case 'opaque':
      return result.preview;
    case 'error':
      return formatQueryErrorOutput(result.error);
  }
}

export function formatQueryErrorOutput(error: AppError): string {
  return [
    `${error.category}: ${error.message}`,
    ...(error.hint ? [`Hint: ${error.hint}`] : []),
  ].join('\n');
}

function envelopeValue(envelope: EjsonEnvelope): unknown {
  if (envelope.truncated) {
    return {
      $preview: envelope.ejson,
      $truncated: true,
      $originalBytes: envelope.byteSize,
    };
  }
  try {
    return parseEjson(envelope);
  } catch {
    return { $preview: envelope.ejson, $parseError: true };
  }
}
