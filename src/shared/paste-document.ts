import { BSON, Double, EJSON, Int32, Long, type Document } from 'bson';

const wrappers = new Set([
  '$numberInt', '$numberLong', '$numberDouble', '$numberDecimal', '$oid', '$date', '$binary',
  '$regularExpression', '$timestamp', '$minKey', '$maxKey', '$uuid', '$symbol',
]);

function invalid(): never {
  throw new Error('Invalid Extended JSON document.');
}

// Some malformed wrappers otherwise silently become zero, NaN or truncated binary.
function checkData(value: unknown, depth = 0): void {
  if (depth > 100) invalid();
  if (typeof value === 'number' && !Number.isFinite(value)) invalid();
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) checkData(item, depth + 1);
    return;
  }
  const entries = Object.entries(value);
  for (const [key, field] of entries) {
    if (key.includes('\0') || ['$where', '$function', '$accumulator'].includes(key)) invalid();
    if (wrappers.has(key) && (entries.length !== 1 || field === null)) invalid();
    switch (key) {
      case '$numberInt':
      case '$numberLong':
      case '$numberDouble':
        if (typeof field !== 'string') invalid();
        if (key === '$numberInt') Int32.fromString(field);
        if (key === '$numberLong') Long.fromStringStrict(field);
        if (key === '$numberDouble') Double.fromString(field);
        break;
      case '$date':
        if (typeof field === 'string') {
          if (!Number.isFinite(Date.parse(field))) invalid();
        } else if (typeof field !== 'object' || !(Math.abs(Number(field.$numberLong)) <= 8.64e15)) invalid();
        break;
      case '$binary':
        if (!field || typeof field.base64 !== 'string' || typeof field.subType !== 'string' ||
          Object.keys(field).length !== 2 || !/^[0-9a-f]{2}$/iu.test(field.subType) ||
          !/^[A-Za-z0-9+/]*={0,2}$/u.test(field.base64) || field.base64.length % 4 !== 0) invalid();
        break;
      case '$code':
        if (typeof field !== 'string' || entries.some(([name]) => !['$code', '$scope'].includes(name))) invalid();
        break;
      case '$minKey':
      case '$maxKey':
        if (field !== 1) invalid();
        break;
    }
    checkData(field, depth + 1);
  }
}

export function decodePasteDocument(data: unknown): Document {
  checkData(data);
  const value: unknown = EJSON.deserialize(data as Document, { relaxed: false });
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  BSON.serialize(value);
  return value as Document;
}
