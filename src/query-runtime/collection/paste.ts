import { MongoServerError, ObjectId, type Document, type MongoClient } from 'mongodb';
import { pasteExceedsLimit, PASTE_LIMIT_MESSAGE } from '../../shared/collection-paste.js';
import type { CollectionPasteInput, CollectionPasteResult } from '../../shared/domain/index.js';
import { appError } from '../../shared/errors/index.js';
import { decodePasteDocument } from '../../shared/paste-document.js';

function isIdConflict(error: unknown): boolean {
  if (!(error instanceof MongoServerError) || Number(error.code) !== 11000) return false;
  const keys = error.keyPattern;
  return !!keys && Object.keys(keys).length === 1 && Object.hasOwn(keys, '_id');
}

// Never return a server message containing the rejected key or document.
function failureMessage(error: unknown): string {
  const code = error instanceof MongoServerError ? Number(error.code) : NaN;
  if (code === 11000) return 'Duplicate key on a unique index (11000).';
  if (code === 121) return 'Document failed validation (121).';
  if (Number.isInteger(code)) return `MongoDB rejected the insert (code ${code}).`;
  return 'Insert could not be confirmed. Check the collection before retrying.';
}

export async function pasteCollectionDocuments(
  client: MongoClient, input: Omit<CollectionPasteInput, 'connectionId'>,
): Promise<CollectionPasteResult> {
  const { documentsEjson, onDuplicateId } = input;
  if (!documentsEjson.length || pasteExceedsLimit(documentsEjson)) throw appError('Validation', PASTE_LIMIT_MESSAGE);
  if (!['skip', 'newId'].includes(onDuplicateId)) throw appError('Validation', 'Invalid conflict choice.');
  const documents = documentsEjson.map((source, index) => {
    try {
      return decodePasteDocument(JSON.parse(source));
    } catch {
      throw appError('Validation', `Invalid Extended JSON document ${index + 1}.`);
    }
  });
  const collection = client.db(input.database).collection(input.collection);
  if (collection.writeConcern?.w === 0) throw appError('Validation', 'Pasting requires acknowledged writes.');

  const insert = async (document: Document) => {
    try {
      // Preserve an explicit null ID.
      return await collection.insertOne(document, { forceServerObjectId: true });
    } catch (error) {
      if (!Object.hasOwn(document, '_id') || !isIdConflict(error)) throw error;
      if (onDuplicateId === 'skip') return null;
      return collection.insertOne({ ...document, _id: new ObjectId() });
    }
  };

  let insertedCount = 0;
  let skippedCount = 0;
  let firstError: string | null = null;
  // Let MongoDB compare IDs in clipboard order, including numerically equivalent types.
  for (const [index, document] of documents.entries()) {
    try {
      const result = await insert(document);
      if (!result) skippedCount++;
      else if (result.acknowledged) insertedCount++;
      else firstError ??= `Document ${index + 1}: ${failureMessage(null)}`;
    } catch (error) {
      firstError ??= `Document ${index + 1}: ${failureMessage(error)}`;
    }
  }
  const requestedCount = documents.length;
  return { requestedCount, insertedCount, skippedCount, failedCount: requestedCount - insertedCount - skippedCount, firstError };
}
