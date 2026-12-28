import { FindCursor, type AbstractCursor, type Collection, type Db, type Document } from 'mongodb';

/** The target may already be guarded. Keep it as the receiver (private fields
 * in the embedded driver) and keep fluent calls on the shell proxy. */
function withHelpers<T extends object>(
  target: T,
  helpers: Record<string, unknown>,
  collection?: (name: string) => unknown,
): T {
  return new Proxy(target, {
    get(target, key, receiver) {
      if (typeof key === 'string' && Object.hasOwn(helpers, key)) return helpers[key];
      if (collection && typeof key === 'string' && !(key in target) &&
          key !== 'then' && !key.startsWith('_')) return collection(key);
      const member = Reflect.get(target, key, target);
      if (typeof member !== 'function' || key === 'constructor') return member;
      return (...args: unknown[]) => {
        const result = Reflect.apply(member, target, args);
        return result === target ? receiver : result;
      };
    },
  });
}

function shellCursor(cursor: AbstractCursor): AbstractCursor {
  const result = withHelpers(cursor, {
    pretty: () => result,
    async itcount() {
      let count = 0;
      while (await cursor.next() !== null) count++;
      return count;
    },
    ...(cursor instanceof FindCursor ? {
      count: () => cursor.count(),
      size: () => cursor.count(),
      projection: (fields: Document) => {
        cursor.project(fields);
        return result;
      },
    } : {}),
  });
  return result;
}

function findOptions(projection?: Document | null, options?: Document) {
  return projection == null ? options : { ...options, projection };
}

function requireDocument(value: Document, label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} requires a document.`);
  }
}

function shellCollection(db: Db, name: string): Collection {
  if (typeof name !== 'string' || !name) throw new TypeError('Expected a non-empty collection name.');
  const collection = db.collection(name);
  return withHelpers(collection, {
    find: (filter = {}, projection?: Document, options?: Document) =>
      shellCursor(collection.find(filter, findOptions(projection, options))),
    findOne: (filter = {}, projection?: Document, options?: Document) =>
      collection.findOne(filter, findOptions(projection, options)),
    aggregate(...args: Document[]) {
      const [first, options] = args;
      return shellCursor(Array.isArray(first)
        ? collection.aggregate(first, options)
        : collection.aggregate(args));
    },
    insert: (docs: Document | Document[], options?: Document) =>
      Array.isArray(docs) ? collection.insertMany(docs, options) : collection.insertOne(docs, options),
    update(filter: Document, update: Document | Document[], options: Document = {}) {
      requireDocument(filter, 'update filter');
      requireDocument(options, 'update options');
      const { multi, ...rest } = options;
      if (multi !== undefined && typeof multi !== 'boolean') throw new TypeError('multi must be a boolean.');
      if (!Array.isArray(update) && !Object.keys(update)[0]?.startsWith('$')) {
        if (multi) throw new TypeError('A replacement update cannot use multi.');
        return collection.replaceOne(filter, update, rest);
      }
      return multi ? collection.updateMany(filter, update, rest) : collection.updateOne(filter, update, rest);
    },
    remove(filter: Document, options: boolean | Document = {}) {
      requireDocument(filter, 'remove filter');
      if (typeof options !== 'boolean') requireDocument(options, 'remove options');
      const { justOne, ...rest } = typeof options === 'boolean' ? { justOne: options } : options;
      if (justOne !== undefined && typeof justOne !== 'boolean') throw new TypeError('justOne must be a boolean.');
      return justOne ? collection.deleteOne(filter, rest) : collection.deleteMany(filter, rest);
    },
    save(document: Document, options?: Document) {
      requireDocument(document, 'save');
      return document._id != null
        ? collection.replaceOne({ _id: document._id }, document, { ...options, upsert: true })
        : collection.insertOne(document, options);
    },
    async findAndModify(spec: Document) {
      const reply = await db.command({ findAndModify: name, ...spec });
      return reply.value;
    },
    getIndexes: () => collection.indexes(),
    stats: (options: number | Document = {}) =>
      db.command({ collStats: name, ...(typeof options === 'number' ? { scale: options } : options) }),
    async renameCollection(target: string, dropTarget = false) {
      await collection.rename(target, { dropTarget });
      return { ok: 1 };
    },
  }, (suffix) => shellCollection(db, `${name}.${suffix}`));
}

function commandDocument(command: string | Document): Document {
  return typeof command === 'string' ? { [command]: 1 } : command;
}

export function shellDatabase(db: Db, sibling: (name: string) => Db): Db {
  const getCollection = (name: string) => shellCollection(db, name);
  const getCollectionInfos = (filter = {}, options = {}) => db.listCollections(filter, options).toArray();
  return withHelpers(db, {
    getCollection,
    getSiblingDB(name: string) {
      if (typeof name !== 'string' || !name) {
        throw new Error('getSiblingDB(databaseName: string) requires a non-empty string.');
      }
      return sibling(name);
    },
    getName: () => db.databaseName,
    getCollectionInfos,
    async getCollectionNames() {
      const infos = await getCollectionInfos({}, { nameOnly: true, authorizedCollections: true });
      return infos.map(info => info.name);
    },
    runCommand: (command: string | Document, options?: Document) => db.command(commandDocument(command), options),
    adminCommand: (command: string | Document) => db.admin().command(commandDocument(command)),
  }, getCollection);
}
