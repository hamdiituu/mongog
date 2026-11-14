/**
 * Model registry for the object-expression language. Kept free of Monaco
 * runtime imports so components can use it without pulling Monaco into the
 * startup chunk (see ./boot.ts).
 */
import type * as monaco from 'monaco-editor';
import type { CriteriaKind } from './criteria-completions.js';

export type { CriteriaKind } from './criteria-completions.js';

export const OBJECT_EXPRESSION_LANGUAGE = 'mongog-object-expression';

export interface ObjectExpressionContext {
  connectionId: string;
  database: string;
  collection: string;
  kind: CriteriaKind;
}

export const modelContexts = new Map<string, ObjectExpressionContext>();

export function registerObjectExpressionModel(
  model: monaco.editor.ITextModel,
  context: ObjectExpressionContext,
): monaco.IDisposable {
  const key = model.uri.toString();
  modelContexts.set(key, context);
  return {
    dispose: () => {
      if (modelContexts.get(key) === context) modelContexts.delete(key);
    },
  };
}
