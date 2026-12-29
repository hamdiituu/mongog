import { EJSON, ObjectId } from 'bson';
import { describe, expect, it } from 'vitest';
import { parsePaste } from '../../../src/renderer/components/Results/parse-paste.js';
import { cellText, selectedText } from '../../../src/renderer/components/Results/table-clipboard.js';
import { MAX_PASTE_BYTES, MAX_PASTE_DOCUMENTS } from '../../../src/shared/collection-paste.js';
import { connCollectionPasteSchema } from '../../../src/shared/ipc/index.js';
import { editorBsonCases } from '../../fixtures/bson-editor-corpus.js';

describe('document paste', () => {
  it('round trips the complete BSON editor corpus through both clipboard formats', () => {
    const document = Object.fromEntries(editorBsonCases.map(({ field, expected }) => [field, expected]));
    document._id = new ObjectId();
    const canonical = EJSON.stringify(document, { relaxed: false });
    for (const text of [
      selectedText([document], [], 'relaxed', 'JSON'),
      cellText(document, [], 'document', 'mongosh'),
    ]) {
      expect(parsePaste(text)).toEqual({ hasId: true, documentsEjson: [canonical] });
    }
  });

  it('accepts one document, mixed lines and arrays, retaining order and an explicit null ID', () => {
    expect(parsePaste('  { n: Long("7") } ')).toEqual({
      hasId: false, documentsEjson: ['{"n":{"$numberLong":"7"}}'],
    });
    const lines = parsePaste('{"_id":null}\r\n\r\n{a: Double(2)}\n');
    expect(lines).toEqual({ hasId: true, documentsEjson: ['{"_id":null}', '{"a":{"$numberDouble":"2.0"}}'] });
    expect(parsePaste('[{_id:null},{a: Double(2)}]')).toEqual(lines);
  });

  it.each([
    '', '[]', 'null', '"hello"', '42', '[{}, false]', '[[{}]]', '{}\n[{}]', '{}\n{bad}', 'bad text',
    'ObjectId("64b64c000000000000000001")', '{"$date":"2000-01-01"}', '{"$oid":"64b64c000000000000000001"}',
    '{"v":{"$numberInt":"broken"}}', '{"v":{"$numberDouble":"bad"}}', '{"v":{"$date":"bad"}}',
    '{"v":{"$binary":{"base64":"!","subType":"00"}}}', '{"v":{"$oid":"bad"}}',
    '{v: Int32(4294967296)}', '{v: Long("bad")}', '{v: BinData(0, "!")}',
    '{"v":{"$date":{"$numberLong":"9223372036854775807"}}}', '{"v":{"$oid": null}}',
    '{"v":{"$code":"return 1", "lost":true}}', '{ $where: "1" }', '{"$function":{}}', '{ a: process.exit() }', '{...x}', '{}; {}',
  ])('rejects the entire invalid input %j', (text) => {
    expect(() => parsePaste(text)).toThrow(/Paste a document/);
  });

  it('enforces count and UTF-8 byte limits on clipboard and IPC', () => {
    const input = {
      connectionId: 'c', database: 'db', collection: 'target', onDuplicateId: 'skip',
      documentsEjson: Array<string>(MAX_PASTE_DOCUMENTS).fill('{}'),
    };
    expect(connCollectionPasteSchema.safeParse(input).success).toBe(true);
    expect(connCollectionPasteSchema.safeParse({ ...input, onDuplicateId: 'replace' }).success).toBe(false);
    expect(connCollectionPasteSchema.safeParse({ ...input, documentsEjson: [] }).success).toBe(false);
    for (const documentsEjson of [
      [...input.documentsEjson, '{}'],
      [JSON.stringify({ value: 'é'.repeat(MAX_PASTE_BYTES / 2) })],
    ]) {
      expect(() => parsePaste(documentsEjson.join('\n'))).toThrow(/500 documents.*8 MiB/);
      expect(connCollectionPasteSchema.safeParse({ ...input, documentsEjson }).success).toBe(false);
    }
  });
});
