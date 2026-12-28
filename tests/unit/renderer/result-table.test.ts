import { Decimal128, Int32, Long, ObjectId } from 'bson';
import { describe, expect, it } from 'vitest';

import { parseDocumentExpression } from '../../../src/features/script-analysis/index.js';
import {
  documentsQuery, filteredFields, mergeCellFilter,
} from '../../../src/renderer/components/Results/document-query.js';
import { createDocumentRow, type DocumentRow } from '../../../src/renderer/components/Results/document-rows.js';
import {
  fieldPath, fitColumn, resultColumns, tableField,
} from '../../../src/renderer/components/Results/result-columns.js';
import {
  cellText, completeDocuments, selectedText,
} from '../../../src/renderer/components/Results/table-clipboard.js';
import { serializeToEjson } from '../../../src/shared/ejson/index.js';

const row = (value: Record<string, unknown>, index = 0): DocumentRow =>
  createDocumentRow(serializeToEjson(value), index);
const parsed = (source: string) => JSON.parse(parseDocumentExpression(source).json) as unknown;
const column = (...path: string[]) => ({ path, label: fieldPath(path), expandable: false });

describe('result columns', () => {
  const rows = [
    row({ _id: 1, address: { city: 'Izmir', 'zip.code': 35 }, 'address.city': 'literal' }),
    row({ _id: 2, address: 'unknown', tags: ['a'] }, 1),
  ];

  it('expands embedded objects next to mixed values and keeps arrays in one cell', () => {
    const names = ['_id', 'address', 'tags'];
    expect(resultColumns(names, rows, new Set(), []).map(({ label, expandable }) => [label, expandable]))
      .toEqual([['_id', false], ['address', true], ['tags', false]]);
    expect(resultColumns(names, rows, new Set(['address']), []).map(({ label }) => label))
      .toEqual(['_id', 'address', 'address.city', 'address["zip.code"]', 'tags']);
  });

  it('does not confuse a dotted field name with a path', () => {
    expect(fieldPath(['address.city'])).toBe('["address.city"]');
    expect(tableField(rows[0]!.value, ['address.city'])).toEqual({ kind: 'set', value: 'literal' });
    expect(tableField(rows[0]!.value, ['address', 'city'])).toEqual({ kind: 'set', value: 'Izmir' });
    expect(tableField(rows[1]!.value, ['address', 'city']).kind).toBe('not-set');
  });

  it('applies a custom order and bounds fitted widths', () => {
    expect(resultColumns(['_id', 'tags'], rows, new Set(), ['tags', '_id']).map(({ label }) => label))
      .toEqual(['tags', '_id']);
    const measure = (text: string) => text.length * 7;
    expect(fitColumn(column('missing'), rows, 'mongosh', measure)).toBeGreaterThanOrEqual(90);
    expect(fitColumn(column('text'), [row({ text: 'x'.repeat(5_000) })], 'mongosh', measure)).toBe(720);
  });
});

describe('table clipboard', () => {
  const id = new ObjectId('507f1f77bcf86cd799439011');
  const document = { _id: id, name: 'x'.repeat(150), empty: null, n: new Int32(4), nested: { a: 'b' } };

  it('copies complete text and typed values', () => {
    expect(cellText(document, ['name'], 'text', 'mongosh')).toBe('x'.repeat(150));
    expect(cellText(document, ['_id'], 'text', 'mongosh')).toBe('507f1f77bcf86cd799439011');
    expect(cellText(document, ['_id'], 'bson', 'mongosh')).toBe('ObjectId("507f1f77bcf86cd799439011")');
    expect(cellText(document, ['nested', 'a'], 'pair', 'relaxed')).toBe('{"a":"b"}');
  });

  it('distinguishes null from a missing field', () => {
    expect(cellText(document, ['empty'], 'text', 'mongosh')).toBe('null');
    expect(cellText(document, ['missing'], 'text', 'mongosh')).toBe('Not Set');
  });

  it('writes CSV and tab separated rows in column order with guarded formulas', () => {
    const documents = [
      { a: '=1+1', b: 'say "hi", ok', c: null },
      { a: 'x\ty\nz', b: new Int32(-4) },
    ];
    const columns = [column('b'), column('a'), column('c')];
    expect(selectedText(documents, columns, 'mongosh', 'CSV', true)).toBe(
      'b,a,c\r\n"say ""hi"", ok",\'=1+1,null\r\n\'-4,"x\ty\nz",',
    );
    expect(selectedText(documents, columns, 'mongosh', 'Tab separated')).toBe(
      'say "hi", ok\t\'=1+1\tnull\n\'-4\tx\\ty\\nz\t',
    );
    expect(JSON.parse(selectedText([{ n: Long.fromNumber(5) }], columns, 'mongosh', 'JSON')))
      .toEqual([{ n: { $numberLong: '5' } }]);
  });

  it('loads shortened documents before copying', async () => {
    const shortened = createDocumentRow({ ejson: '{"na', byteSize: 9, truncated: true, fullValueId: 'v' }, 0);
    await expect(completeDocuments([shortened], () => Promise.resolve(serializeToEjson({ name: 'full' }))))
      .resolves.toEqual([{ name: 'full' }]);
  });
});

describe('filters and queries from the table', () => {
  it('adds to the existing filter and keeps BSON types', () => {
    const id = new ObjectId('507f1f77bcf86cd799439011');
    expect(parsed(mergeCellFilter('{}', ['_id'], '$eq', id)))
      .toEqual({ _id: { $eq: { $oid: '507f1f77bcf86cd799439011' } } });
    expect(parsed(mergeCellFilter('{ $or: [{ a: 1 }, { b: 2 }] }', ['price', 'net'], '$gt', Decimal128.fromString('1.5'))))
      .toEqual({ $and: [{ $or: [{ a: 1 }, { b: 2 }] }, { 'price.net': { $gt: { $numberDecimal: '1.5' } } }] });
    expect(filteredFields('{ $and: [{ a: 1 }, { "b.c": 2 }] }')).toEqual(expect.arrayContaining(['a', 'b.c']));
  });

  it('matches only an explicit null and rejects an invalid filter', () => {
    expect(parsed(mergeCellFilter('{}', ['a'], '$eq', null))).toEqual({ a: { $eq: null, $exists: true } });
    expect(() => mergeCellFilter('{ a: ', ['a'], '$eq', 1)).toThrow();
  });

  it('compares a dotted field name literally', () => {
    expect(parsed(mergeCellFilter('{}', ['a.b'], '$eq', 'x'))).toEqual({
      $expr: { $eq: [{ $getField: { field: { $literal: 'a.b' }, input: '$$ROOT' } }, { $literal: 'x' }] },
    });
  });

  it('writes the applied criteria as a runnable query', () => {
    expect(documentsQuery('ai "uses"', { filter: '{}', projection: '', sort: '' }, 50))
      .toBe('db.collection("ai \\"uses\\"").find({}, {\n  limit: 50\n});\n');
    const source = documentsQuery('orders', {
      filter: '{ at: { $gte: ISODate("2026-01-02T00:00:00Z") }, n: NumberLong("5") }',
      projection: '{ n: 1 }',
      sort: '{ n: -1 }',
    }, 20);
    expect(source).toContain('ISODate("2026-01-02T00:00:00.000Z")');
    expect(source).toMatch(/n: (Number)?Long\("?5"?\)/);
    expect(source).toMatch(/projection: \{ n: .*1.* \}/);
    expect(source).toContain('limit: 20');
  });
});
