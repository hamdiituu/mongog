import { Int32, ObjectId } from 'bson';
import { describe, expect, it } from 'vitest';

import { createDocumentRow } from '../../../src/renderer/components/Results/document-rows.js';
import {
  bsonTypeName, jsonLines, nodeText, searchLines, searchTree, setExpanded, visibleNodes, type TreeExpansion,
} from '../../../src/renderer/components/Results/page-tree.js';
import { serializeToEjson } from '../../../src/shared/ejson/index.js';

const rows = [
  createDocumentRow(serializeToEjson({ _id: 1, address: { city: 'Izmir', tags: ['sea', {}] } }), 0),
  createDocumentRow({ ejson: '{"_id', byteSize: 90, truncated: true, fullValueId: 'v' }, 1),
];
const closed: TreeExpansion = { all: false, exceptions: new Set() };
const open: TreeExpansion = { all: true, exceptions: new Set() };
const names = (expansion: TreeExpansion) => visibleNodes(rows, expansion).map(({ name, depth }) => `${depth}:${name}`);

describe('page tree', () => {
  it('lists documents, then opened levels in order', () => {
    expect(names(closed)).toEqual(['0:1', '0:2']);
    expect(names(open)).toEqual(['0:1', '1:_id', '1:address', '2:city', '2:tags', '3:0', '3:1', '0:2']);
  });

  it('collapses one node of a fully expanded tree and opens it again', () => {
    const address = visibleNodes(rows, open).find(({ name }) => name === 'address')!;
    const collapsed = setExpanded(open, [address.id], false);
    expect(names(collapsed)).toEqual(['0:1', '1:_id', '1:address', '0:2']);
    expect(names(setExpanded(collapsed, [address.id], true))).toEqual(names(open));
  });

  it('finds values inside closed nodes and reports the way to them', () => {
    const [match, ...others] = searchTree(rows, 'SEA', 'mongosh');
    expect(others).toEqual([]);
    expect(names(setExpanded(closed, match!.ancestors, true))).toContain('3:0');
    expect(searchTree(rows, 'city', 'mongosh')).toHaveLength(1);
    expect(searchTree(rows, '', 'mongosh')).toEqual([]);
  });

  it('describes values and types', () => {
    const nodes = visibleNodes(rows, open);
    const text = (name: string) => nodeText(nodes.find((node) => node.name === name && !node.row)!, 'mongosh');
    expect(text('address')).toBe('2 fields');
    expect(text('tags')).toBe('2 items');
    expect(text('city')).toBe('"Izmir"');
    expect(nodeText(nodes.at(-1)!, 'mongosh')).toBe('Shortened document');
    expect([null, [], {}, new Int32(1), new ObjectId(), new Date(), 'x', true].map(bsonTypeName))
      .toEqual(['Null', 'Array', 'Object', 'Int32', 'ObjectId', 'Date', 'String', 'Boolean']);
  });
});

describe('page JSON', () => {
  it('marks shortened documents and leaves them out of the search', () => {
    const lines = jsonLines(rows, 'mongosh');
    expect(lines[0]!.text).toBe('{');
    expect(lines.at(-1)).toMatchObject({ text: '/* Document 2 is shortened */', shortened: { key: rows[1]!.key } });
    expect(searchLines(lines, 'izmir')).toHaveLength(1);
    expect(searchLines(lines, 'shortened')).toEqual([]);
  });
});
