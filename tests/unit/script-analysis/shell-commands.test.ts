import { describe, expect, it } from 'vitest';
import { buildInstrumentedSource, explainSource, parseScript } from '../../../src/features/script-analysis/index.js';
import { buildAutoAwaitProjection } from '../../../src/features/script-analysis/auto-await-projection.js';
import { SHOW_COMMAND, USE_COMMAND } from '../../../src/features/script-analysis/shell-commands.js';

describe('mongosh commands that are no JavaScript', () => {
  it.each([
    ['use shop', `${USE_COMMAND}.shop`],
    ['  use  my-shop ; // go', `  ${USE_COMMAND}. my\uA7F7shop ; // go`],
    ['show dbs', `${SHOW_COMMAND}.dbs`],
    ['show\tcollections;\r', `${SHOW_COMMAND}.collections;\r`],
  ])('reads %j as a statement and keeps every position', (source, rewritten) => {
    const script = `const a = 1;\n${source}\ndb.users.find();`;
    const parsed = parseScript(script);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.sourceFile.text).toBe(`const a = 1;\n${rewritten}\ndb.users.find();`);
    expect(parsed.sourceFile.text).toHaveLength(script.length);
    expect(parsed.statements).toHaveLength(3);
    expect(parsed.statements[1]!.range.startLine).toBe(2);
    expect(parsed.statements[1]!.text).toMatch(/^(use|show)\s/);
    expect(parsed.statements[2]!.text).toBe('db.users.find();');
    expect(buildInstrumentedSource(script, parsed).code).not.toMatch(/\b(use|show)\b/);
    expect(buildAutoAwaitProjection(script).diagnostics).toEqual([]);
  });

  it.each([
    '// text\n/*\nuse shop\nshow dbs\n*/',
    'const text = `\nuse shop\n`;',
    'function f() {\n  return 1;\n}',
    'use("shop");\nuse\n("shop");',
  ])('leaves %j alone', (source) => {
    expect(parseScript(source).sourceFile.text).toBe(source);
  });

  it('still reports unknown subjects and commands inside a block', () => {
    expect(parseScript('show nothing').diagnostics).not.toEqual([]);
    expect(parseScript('if (true) {\nuse shop\n}').diagnostics).not.toEqual([]);
  });
});

describe('explainSource', () => {
  it.each([
    ['db.users.find({ a: 1 }).sort({ a: 1 });', 'db.users.find({ a: 1 }).sort({ a: 1 })'],
    ['db.collection("users").aggregate([]).toArray()', 'db.collection("users").aggregate([])'],
    ['const rows = await db.users.find().pretty().toArray();', 'db.users.find()'],
    ['db.users.find().explain()', 'db.users.find()'],
  ])('explains %j', (source, cursor) => {
    expect(explainSource(source)).toBe(`${cursor}.explain("executionStats")`);
  });

  it.each([
    'db.users.deleteMany({})', 'db.users.insertMany(db.old.find().toArray())', 'const a = 1, b = 2;',
    'for (const user of db.users.find()) print(user)', 'db.users.count()', 'db.users.find(',
  ])('has no plan for %j', (source) => {
    expect(explainSource(source)).toBeNull();
  });
});
