import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { tokenizeBsonSyntax } from '../../../src/renderer/bson-syntax.js';
import { envelopeParts } from '../../../src/renderer/envelope-output.js';
import { serializeToEjson } from '../../../src/shared/ejson/index.js';
import { BsonSyntaxText, MAX_SYNTAX_LENGTH, MAX_SYNTAX_TOKENS, EjsonText } from '../../../src/renderer/components/Common/BsonSyntaxText.js';

describe('BSON syntax highlighting', () => {
  it('classifies mongosh constructors, properties, strings, numbers, and keywords', () => {
    const source = '{ _id: ObjectId("507f1f77bcf86cd799439011"), count: 8, active: true }';
    const tokens = tokenizeBsonSyntax(source);

    expect(tokens).toContainEqual({ kind: 'property', text: '_id' });
    expect(tokens).toContainEqual({ kind: 'constructor', text: 'ObjectId' });
    expect(tokens).toContainEqual({ kind: 'string', text: '"507f1f77bcf86cd799439011"' });
    expect(tokens).toContainEqual({ kind: 'property', text: 'count' });
    expect(tokens).toContainEqual({ kind: 'number', text: '8' });
    expect(tokens).toContainEqual({ kind: 'keyword', text: 'true' });
    expect(reconstruct(tokens)).toBe(source);
  });

  it('recognizes relaxed and canonical EJSON fields and dollar operators', () => {
    const source = '{"price":{"$numberDecimal":"1492.00"},"count":{"$numberInt":"8"}}';
    const tokens = tokenizeBsonSyntax(source);

    expect(tokens).toContainEqual({ kind: 'property', text: '"price"' });
    expect(tokens).toContainEqual({ kind: 'operator', text: '"$numberDecimal"' });
    expect(tokens).toContainEqual({ kind: 'string', text: '"1492.00"' });
    expect(tokens).toContainEqual({ kind: 'operator', text: '"$numberInt"' });
    expect(reconstruct(tokens)).toBe(source);
  });

  it('separates escapes and safely handles a truncated string', () => {
    const escaped = '"line\\n\\"two"';
    const escapedTokens = tokenizeBsonSyntax(escaped);
    expect(escapedTokens.filter((token) => token.kind === 'escape').map((token) => token.text))
      .toEqual(['\\n', '\\"']);
    expect(reconstruct(escapedTokens)).toBe(escaped);

    const truncated = 'ObjectId("507f1f';
    expect(reconstruct(tokenizeBsonSyntax(truncated))).toBe(truncated);
  });

  it('keeps the length boundary coloured and falls back without cutting text or losing the title', () => {
    const text = '"' + 'x'.repeat(MAX_SYNTAX_LENGTH - 2) + '"';
    expect(renderToStaticMarkup(createElement(BsonSyntaxText, { text }))).toContain('data-bson-token="string"');
    const large = 'x'.repeat(1_000_000);
    expect(renderToStaticMarkup(createElement(BsonSyntaxText, { text: large, title: 'full' })))
      .toBe(`<span title="full">${large}</span>`);
  });

  it('bounds the number of spans even for short, dense arrays', () => {
    const text = `[${'0,'.repeat(MAX_SYNTAX_TOKENS / 2)}0]`;
    expect(text.length).toBeLessThan(MAX_SYNTAX_LENGTH);
    expect(renderToStaticMarkup(createElement(BsonSyntaxText, { text }))).toBe(`<span>${text}</span>`);
  });

  it('keeps canonical Admin keys and handles malformed text as plain data', () => {
    const ejson = '{"n":{"$numberInt":"7"}}';
    const markup = renderToStaticMarkup(createElement(EjsonText, { ejson }));
    expect(markup).toContain('data-bson-token="operator"');
    expect(markup.replace(/<[^>]+>/g, '').replaceAll('&quot;', '"')).toBe(JSON.stringify(JSON.parse(ejson), null, 2));
    expect(renderToStaticMarkup(createElement(EjsonText, { ejson: 'error 42' }))).toBe('error 42');
  });

  it('preserves the exact input of JSON-mapped file cells', () => {
    const ejson = ' [  1.00,  true ] ';
    const markup = renderToStaticMarkup(createElement(EjsonText, { ejson, pretty: false }));
    expect(markup).toContain('data-bson-token="number"');
    expect(markup.replace(/<[^>]+>/g, '')).toBe(ejson);
  });

  it.each(['mongosh', 'canonical', 'relaxed'] as const)('distinguishes %s console strings from data', (mode) => {
    const string = serializeToEjson('failure: 42 { test: true }');
    expect(envelopeParts(string, mode, 'console').highlight).toBe(false);
    expect(envelopeParts(string, mode, 'result').highlight).toBe(true);
    expect(envelopeParts(serializeToEjson({ x: 1 }), mode, 'console').highlight).toBe(true);
    const invalid = { ejson: 'error 42', byteSize: 8, truncated: false };
    expect(envelopeParts(invalid, mode, 'result')).toEqual({ text: 'error 42', highlight: false, suffix: '' });
    const preview = { ejson: '{"x":', byteSize: 2048, truncated: true };
    expect(envelopeParts(preview, mode, 'console')).toEqual({
      text: preview.ejson, highlight: true, suffix: '\n… truncated preview (2.0 KB original)',
    });
  });

  it('renders user content as escaped React text with matching visible content', () => {
    const text = '"<img src=x onerror=alert(1)>"';
    const markup = renderToStaticMarkup(createElement(BsonSyntaxText, { text, title: text }));

    expect(markup).toContain('data-bson-syntax="true"');
    expect(markup).toContain('data-bson-token="string"');
    expect(markup).toContain('color:var(--color-syntax-string)');
    expect(markup).toContain('&lt;img');
    expect(markup).not.toContain('<img');
    expect(reconstruct(tokenizeBsonSyntax(text))).toBe(text);
  });
});

function reconstruct(tokens: ReturnType<typeof tokenizeBsonSyntax>): string {
  return tokens.map((token) => token.text).join('');
}
