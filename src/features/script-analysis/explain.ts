import ts from 'typescript';
import { parseScript } from './parse.js';

/** Calls that read a cursor. The plan belongs to the cursor before them. */
const CURSOR_READS = new Set([
  'toArray', 'next', 'tryNext', 'hasNext', 'forEach', 'itcount', 'count', 'size', 'pretty', 'explain',
]);

function calledMember(node: ts.Expression): ts.PropertyAccessExpression | null {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) ? node.expression : null;
}

/** The source that explains a find or aggregate statement, or null for any other statement. */
export function explainSource(statement: string): string | null {
  const { sourceFile, diagnostics } = parseScript(statement);
  const first = sourceFile.statements[0];
  if (!first || sourceFile.statements.length > 1 || diagnostics.length) return null;
  let node = ts.isExpressionStatement(first)
    ? first.expression
    : ts.isVariableStatement(first) && first.declarationList.declarations.length === 1
      ? first.declarationList.declarations[0]!.initializer
      : undefined;
  if (!node) return null;
  if (ts.isAwaitExpression(node)) node = node.expression;
  for (let member = calledMember(node); member && CURSOR_READS.has(member.name.text); member = calledMember(node)) {
    node = member.expression;
  }
  for (let member = calledMember(node); member; member = calledMember(member.expression)) {
    if (member.name.text === 'find' || member.name.text === 'aggregate') {
      return `${statement.slice(node.getStart(sourceFile), node.end)}.explain("executionStats")`;
    }
  }
  return null;
}
