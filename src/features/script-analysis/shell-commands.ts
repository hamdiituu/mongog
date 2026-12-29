/**
 * mongosh commands that are no JavaScript: `use shop` and `show collections`.
 *
 * Each one is replaced by a property read of exactly the same length, so every
 * position in the source keeps pointing at the text the user wrote.
 */
import type ts from 'typescript';

/** Names a script cannot collide with by accident; the sandbox defines both. */
export const USE_COMMAND = '\u1D64se';
export const SHOW_COMMAND = '\u209Bhow';
export const SHOW_SUBJECTS = ['dbs', 'databases', 'collections', 'tables', 'users', 'roles', 'profile'] as const;
/** Stands for "-", which is common in database names but not in identifiers. */
const DASH = '\uA7F7';

const COMMAND = new RegExp(
  `^([ \\t]*)(?:use([ \\t])([ \\t]*[A-Za-z_$][\\w$-]*)|show([ \\t])([ \\t]*(?:${SHOW_SUBJECTS.join('|')})))(?=[ \\t]*;?[ \\t]*(?://.*)?\\r?$)`,
  'gm',
);

export function rewriteShellCommands(source: string, sourceFile: ts.SourceFile): string {
  // The parser reads "use" as a statement of its own. Text in a comment, a
  // string or a template never starts a top-level statement.
  const starts = new Set(sourceFile.statements.map((statement) => statement.getStart(sourceFile)));
  return source.replace(COMMAND, (match: string, indent: string, useGap?: string, name?: string, _showGap?: string, subject?: string, offset?: number) => {
    if (!starts.has((offset ?? 0) + indent.length)) return match;
    return useGap
      ? `${indent}${USE_COMMAND}.${name!.replaceAll('-', DASH)}`
      : `${indent}${SHOW_COMMAND}.${subject}`;
  });
}

export function shellCommandArgument(property: string): string {
  return property.replaceAll(DASH, '-');
}
