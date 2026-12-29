import { memo, useMemo } from 'react';
import {
  tokenizeBsonSyntax,
  type BsonSyntaxTokenKind,
} from '../../bson-syntax.js';

export interface BsonSyntaxTextProps {
  text: string;
  title?: string;
}

const tokenColors: Record<BsonSyntaxTokenKind, string | undefined> = {
  plain: undefined,
  property: 'var(--color-syntax-property)',
  string: 'var(--color-syntax-string)',
  escape: 'var(--color-syntax-escape)',
  number: 'var(--color-syntax-number)',
  constructor: 'var(--color-syntax-constructor)',
  keyword: 'var(--color-syntax-keyword)',
  operator: 'var(--color-syntax-operator)',
  delimiter: 'var(--color-syntax-delimiter)',
};

// Bound scanning for long strings and DOM nodes for dense arrays.
export const MAX_SYNTAX_LENGTH = 16_384;
export const MAX_SYNTAX_TOKENS = 4_096;

export const BsonSyntaxText = memo(function BsonSyntaxText({ text, title }: BsonSyntaxTextProps) {
  const tokens = useMemo(() => {
    if (text.length > MAX_SYNTAX_LENGTH) return null;
    const result = tokenizeBsonSyntax(text);
    return result.length <= MAX_SYNTAX_TOKENS ? result : null;
  }, [text]);
  if (!tokens) return <span title={title}>{text}</span>;
  return (
    <span data-bson-syntax="true" title={title}>
      {tokens.map((token, index) => (
        <span
          key={`${index}:${token.kind}`}
          data-bson-token={token.kind}
          style={tokenColors[token.kind] ? { color: tokenColors[token.kind] } : undefined}
        >
          {token.text}
        </span>
      ))}
    </span>
  );
});

export const EjsonText = memo(function EjsonText({ ejson, pretty = true }: { ejson: string; pretty?: boolean }) {
  if (!pretty && ejson.length > MAX_SYNTAX_LENGTH) return <>{ejson}</>;
  try {
    const value = JSON.parse(ejson);
    return <BsonSyntaxText text={pretty ? JSON.stringify(value, null, 2) : ejson} />;
  } catch {
    return <>{ejson}</>;
  }
});
