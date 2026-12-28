/**
 * Execution policy scans (plan §5 Query Mode, §16 read-only).
 *
 * Query Mode scan: hard restrictions, enforced by refusing to run.
 * Read-only scan: early source-ranged detection of obvious writes. The runtime
 * driver-object proxy is the in-app enforcement for computed access and
 * aliasing; server-side roles remain the final authorization boundary.
 */
import ts from 'typescript';
import type { SourceRange } from '../../shared/errors/index.js';
import { toRange } from '../../features/script-analysis/parse.js';
import { READ_ONLY_COMMANDS, READ_ONLY_WRITE_METHODS } from './read-only-guard.js';

export interface PolicyViolation {
  message: string;
  range: SourceRange;
}

const QUERY_MODE_DENIED_IDENTIFIERS = new Set([
  'process',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'global',
  'Buffer',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'import',
]);

export function scanQueryModeViolations(sourceFile: ts.SourceFile): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  const report = (node: ts.Node, message: string): void => {
    violations.push({
      message,
      range: toRange(sourceFile, node.getStart(sourceFile), node.getEnd()),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      report(node, 'Query Mode does not allow import declarations.');
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'require') {
        report(node, 'Query Mode does not allow require(); use the provided driver context.');
      }
      // Dynamic import()
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        report(node, 'Query Mode does not allow dynamic import().');
      }
    } else if (ts.isIdentifier(node)) {
      if (QUERY_MODE_DENIED_IDENTIFIERS.has(node.text) && isRootReference(node)) {
        report(node, `Query Mode does not provide "${node.text}".`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

/** Identifier is a root reference (not a property name / assignment key). */
function isRootReference(node: ts.Identifier): boolean {
  const p = node.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  if (ts.isPropertySignature(p) && p.name === node) return false;
  if (ts.isMethodDeclaration(p) && p.name === node) return false;
  return true;
}

export function scanWriteOperations(sourceFile: ts.SourceFile): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  const report = (node: ts.Node, message: string): void => {
    violations.push({
      message,
      range: toRange(sourceFile, node.getStart(sourceFile), node.getEnd()),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name } = node.expression;
      if (READ_ONLY_WRITE_METHODS.has(name.text)) {
        report(name, `Read-only connection: write operation "${name.text}()" is blocked.`);
      }
      const command = ['command', 'runCursorCommand', 'runCommand', 'adminCommand'].includes(name.text);
      if ((command || name.text === 'aggregate' || name.text === 'addStage') &&
          node.arguments.some(containsPipelineWriteStage)) {
        report(node, 'Read-only connection: aggregation with $out/$merge is blocked.');
      }
      const first = node.arguments[0];
      if (command && first) {
        const property = ts.isObjectLiteralExpression(first) ? first.properties[0]?.name : first;
        if (property && (ts.isStringLiteralLike(property) || (property !== first && ts.isIdentifier(property))) &&
            !READ_ONLY_COMMANDS.has(property.text)) {
          report(property, `Read-only connection: command "${property.text}" is blocked.`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

function containsPipelineWriteStage(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isPropertyAssignment(n)) {
      const name = n.name;
      if (
        (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
        (name.text === '$out' || name.text === '$merge')
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}
