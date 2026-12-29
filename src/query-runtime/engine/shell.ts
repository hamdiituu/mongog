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
  const stats = (options: number | Document = {}) =>
    db.command({ collStats: name, ...(typeof options === 'number' ? { scale: options } : options) });
  const setIndexHidden = (index: string | Document, hidden: boolean) => db.command({
    collMod: name,
    index: { ...(typeof index === 'string' ? { name: index } : { keyPattern: index }), hidden },
  });
  // Unlike in mongosh, a find here cannot be chained. find().sort().explain() can.
  const explainable = (verbosity: string) => {
    const explain = (command: Document) => db.command({ explain: command, verbosity });
    return {
      find: (filter = {}, projection?: Document, options?: Document) =>
        collection.find(filter, findOptions(projection, options)).explain(verbosity),
      aggregate: (pipeline: Document[], options?: Document) =>
        collection.aggregate(pipeline, options).explain(verbosity),
      count: (query = {}) => explain({ count: name, query }),
      distinct: (key: string, query = {}) => explain({ distinct: name, key, query }),
      update(q: Document, u: Document | Document[], { multi = false, upsert = false }: Document = {}) {
        requireDocument(q, 'update filter');
        return explain({ update: name, updates: [{ q, u, multi, upsert }] });
      },
      remove(q: Document, { justOne = false }: Document = {}) {
        requireDocument(q, 'remove filter');
        return explain({ delete: name, deletes: [{ q, limit: justOne ? 1 : 0 }] });
      },
    };
  };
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
    stats,
    dataSize: async () => (await stats()).size,
    storageSize: async () => (await stats()).storageSize,
    totalIndexSize: async () => (await stats()).totalIndexSize,
    async totalSize() {
      const { storageSize, totalIndexSize } = await stats();
      return Number(storageSize) + Number(totalIndexSize);
    },
    validate: (options: boolean | Document = {}) =>
      db.command({ validate: name, ...(typeof options === 'boolean' ? { full: options } : options) }),
    hideIndex: (index: string | Document) => setIndexHidden(index, true),
    unhideIndex: (index: string | Document) => setIndexHidden(index, false),
    explain: (verbosity: string = 'queryPlanner') => explainable(verbosity),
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
  const admin = (command: string | Document) => db.admin().command(commandDocument(command));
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
    adminCommand: admin,
    version: async () => (await admin('buildInfo')).version,
    hello: () => admin('hello'),
    hostInfo: () => admin('hostInfo'),
    serverStatus: (options: Document = {}) => admin({ serverStatus: 1, ...options }),
    currentOp: (options: boolean | Document = {}) =>
      admin({ currentOp: 1, ...(typeof options === 'boolean' ? { $all: options } : options) }),
    killOp: (op: unknown) => admin({ killOp: 1, op }),
    getUsers: async (options: Document = {}) => (await db.command({ usersInfo: 1, ...options })).users,
    getRoles: async (options: Document = {}) => (await db.command({ rolesInfo: 1, ...options })).roles,
    async createView(name: string, viewOn: string, pipeline: Document | Document[] = [], options: Document = {}) {
      await db.createCollection(name, {
        ...options, viewOn, pipeline: Array.isArray(pipeline) ? pipeline : [pipeline],
      });
      return { ok: 1 };
    },
  }, getCollection);
}

/** What `show dbs`, `show collections` and the other mongosh subjects print. */
export async function showSubject(db: Db, subject: string): Promise<unknown> {
  switch (subject) {
    case 'dbs':
    case 'databases':
      return (await db.admin().listDatabases()).databases;
    case 'collections':
    case 'tables': {
      const infos = await db.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
      return infos.map(({ name, type }) => ({ name, type })).sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    case 'users':
      return (await db.command({ usersInfo: 1 })).users;
    case 'roles':
      return (await db.command({ rolesInfo: 1, showBuiltinRoles: true })).roles;
    case 'profile':
      return db.collection('system.profile').find().sort({ $natural: -1 }).limit(5).toArray();
    default:
      throw new Error(`"show ${subject}" is not supported.`);
  }
}
