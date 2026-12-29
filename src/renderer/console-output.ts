import type { ConsoleEntry } from '../shared/domain/index.js';
import type { BsonDisplayMode } from '../shared/ejson/index.js';
import { renderQueryEnvelope } from './envelope-output.js';

export function formatConsoleEntry(entry: ConsoleEntry, mode: BsonDisplayMode): string {
  const prefix = `console.${entry.level}`;
  if (entry.args.length === 0) return prefix;
  return `${prefix} ${entry.args.map((argument) => renderQueryEnvelope(argument, mode, false)).join(' ')}`;
}

export function formatConsoleOutput(entries: ConsoleEntry[], mode: BsonDisplayMode): string {
  return entries.map((entry) => formatConsoleEntry(entry, mode)).join('\n');
}
