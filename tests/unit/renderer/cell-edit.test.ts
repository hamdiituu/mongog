import { Binary, Decimal128, Double, Int32, Long, ObjectId } from 'bson';
import { describe, expect, it } from 'vitest';

import {
  cellProblem, convertCellText, duplicateSource, editableCell, parseCell, renameField, type CellType,
} from '../../../src/renderer/components/Results/cell-edit.js';
import { createDocumentRow } from '../../../src/renderer/components/Results/document-rows.js';
import { arrayColumns, arrayRows, hasArray } from '../../../src/renderer/components/Results/result-columns.js';
import { serializeToEjson } from '../../../src/shared/ejson/index.js';

const json = (type: CellType, text: string) => JSON.parse(parseCell(type, text)) as unknown;

describe('cell editing', () => {
  it('keeps the BSON type when the value is saved unchanged', () => {
    const document = {
      text: ' a\n"b" ', int: new Int32(-4), long: Long.fromString('9007199254740993'), double: new Double(5),
      decimal: Decimal128.fromString('1.10'), yes: false, at: new Date('2026-01-02T03:04:05.678Z'),
      id: new ObjectId('507f1f77bcf86cd799439011'), none: null, list: [new Int32(1), 'x'], sub: { a: new Double(2) },
      bin: new Binary(Buffer.from('ab')), old: new Date(-1e15),
    };
    const saved = JSON.parse(serializeToEjson(document).ejson) as Record<string, unknown>;
    for (const name of Object.keys(document)) {
      const { type, text } = editableCell(document, [name]);
      expect(json(type, text), name).toEqual(saved[name]);
    }
  });

  it('refuses text that does not fit the type', () => {
    const refused: Array<[CellType, string]> = [
      ['Int32', '2147483648'], ['Int32', '1.5'], ['Int32', ''], ['Long', '9223372036854775808'], ['Double', ''],
      ['Double', '1,5'], ['Decimal128', 'x'], ['Boolean', 'yes'], ['Date', '12'], ['Date', '2026-02-30'],
      ['ObjectId', '123'], ['BSON', '{ a: '], ['BSON', 'process.exit()'],
    ];
    for (const [type, text] of refused) expect(() => parseCell(type, text), `${type} ${text}`).toThrow();
  });

  it('reads a date without a time zone as UTC', () => {
    expect(json('Date', '2026-12-29')).toEqual(json('Date', '2026-12-29T00:00:00Z'));
    expect(json('Date', '2026-12-29 18:30')).toEqual(json('Date', '2026-12-29T21:30:00+03:00'));
  });

  it('refuses paths that an update would misread', () => {
    const document = { _id: 1, 'a.b': 1, list: [{ x: 1 }], sub: {}, name: 'x' };
    for (const path of [['_id'], ['_id', 'x'], ['a.b'], ['$set'], ['name', 'first'], ['list', 'x'], [' name'], ['']]) {
      expect(cellProblem(document, path), path.join('/')).not.toBeNull();
    }
    for (const path of [['name'], ['sub', 'new'], ['missing', 'deep'], ['list']]) {
      expect(cellProblem(document, path), path.join('/')).toBeNull();
    }
  });

  it('renames in place and never overwrites another field', () => {
    const document = { _id: 1, a: { x: 1, y: 2 }, b: 3 };
    const renamed = renameField(document, ['a', 'x'], 'z');
    expect(JSON.stringify(renamed)).toBe('{"_id":1,"a":{"z":1,"y":2},"b":3}');
    expect(() => renameField(document, ['a', 'x'], 'y')).toThrow('already has a field named y');
    expect(() => renameField(document, ['b'], '_id')).toThrow();
    expect(() => renameField(document, ['missing'], 'c')).toThrow('not set');
  });

  it('converts the text when the type changes and duplicates without _id', () => {
    const document = { _id: 1, n: new Int32(4) };
    expect(convertCellText(document, ['n'], 'BSON', '4')).toBe('Int32(4)');
    expect(convertCellText(document, ['n'], 'BSON', '5')).toBe('"5"');
    expect(convertCellText(document, ['n'], 'String', '4')).toBe('4');
    expect(duplicateSource(document, 'mongosh')).toBe('{\n  n: Int32(4)\n}');
  });
});

describe('arrays as tables', () => {
  const rows = [{ _id: 1, items: [{ sku: 'a' }, { sku: 'b', qty: 2 }] }, { _id: 2, items: ['plain'] }, { _id: 3 }]
    .map((value, index) => createDocumentRow(serializeToEjson(value), index));

  it('lists the elements of one document or of the page', () => {
    const one = arrayRows(rows, { path: ['items'], rowKey: rows[0]!.key });
    expect(arrayColumns(one)).toEqual(['sku', 'qty']);
    expect(one).toHaveLength(2);
    const all = arrayRows(rows, { path: ['items'] });
    expect(arrayColumns(all)).toEqual(['document _id', 'sku', 'qty', 'value']);
    expect(all.map((row) => row.absoluteIndex)).toEqual([0, 1, 2]);
    expect(hasArray(rows, ['items'])).toBe(true);
    expect(hasArray(rows, ['_id'])).toBe(false);
  });
});
