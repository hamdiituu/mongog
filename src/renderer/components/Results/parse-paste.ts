import { parseValueExpression } from '../../../features/script-analysis/index.js';
import { MAX_PASTE_BYTES, MAX_PASTE_DOCUMENTS, pasteExceedsLimit, PASTE_LIMIT_MESSAGE } from '../../../shared/collection-paste.js';
import { byteLength, renderEjson } from '../../../shared/ejson/index.js';
import { decodePasteDocument } from '../../../shared/paste-document.js';

const INVALID = 'Paste a document, an array of documents, or one document per line in Extended JSON or MongoG shell syntax.';

function literal(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(parseValueExpression(text, 'Clipboard').json);
  }
}

function entries(text: string): unknown[] {
  try {
    const value = literal(text);
    return Array.isArray(value) ? value : [value];
  } catch {
    const lines = text.split(/\r?\n/u).filter((line) => line.trim());
    if (lines.length < 2) throw new Error(INVALID);
    if (lines.length > MAX_PASTE_DOCUMENTS) throw new Error(PASTE_LIMIT_MESSAGE);
    try {
      return lines.map(literal);
    } catch {
      throw new Error(INVALID);
    }
  }
}

export function parsePaste(text: string) {
  if (byteLength(text) > MAX_PASTE_BYTES) throw new Error(PASTE_LIMIT_MESSAGE);
  const values = entries(text.trim());
  if (values.length === 0) throw new Error(INVALID);
  if (values.length > MAX_PASTE_DOCUMENTS) throw new Error(PASTE_LIMIT_MESSAGE);
  let hasId = false;
  const documentsEjson = values.map((value, index) => {
    try {
      const document = decodePasteDocument(value);
      if (Object.hasOwn(document, '_id')) hasId = true;
      return renderEjson(document, 'canonical', false);
    } catch {
      throw new Error(`Invalid document ${index + 1}. ${INVALID}`);
    }
  });
  if (pasteExceedsLimit(documentsEjson)) throw new Error(PASTE_LIMIT_MESSAGE);
  return { documentsEjson, hasId };
}
