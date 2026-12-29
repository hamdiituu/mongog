# Query scripts and automatic await

Query mode and Trusted Script mode both wait for Promise results automatically.
No preference or special execution mode is needed. Database work remains
asynchronous in the per-connection runtime; the application UI remains responsive.

```js
const users = db.collection("users");
const user = users.findOne({ name: "Ada" });
print(user?.name);

if (users.countDocuments({ active: true }) > 0) {
  print("Active users exist");
}
```

Assignments finish before the next statement starts. Results also resolve inside
arguments, conditions, operators, destructuring defaults, loops, and returns.
Ordinary helper functions, arrows, getters, and methods work the same way:

```js
function userName(id) {
  return users.findOne({ _id: id })?.name;
}
const names = ids.map(id => userName(id));
```

A helper with no asynchronous work on its executed path still returns a normal
synchronous value. Array `map`, `forEach`, `filter`, `reduce`, `find`, `some`,
`every`, and `flatMap` callbacks wait sequentially. These adaptations belong to
this script's VM; host application array prototypes and driver objects are not
modified.

## Running one statement

`Cmd/Ctrl+Enter` runs the selection or the whole editor.
`Cmd/Ctrl+Shift+Enter`, or **Statement** in the toolbar, runs only the
top-level statement at the cursor. Variables declared in other statements are
not available to it.

## Explain and history

**Explain** runs the find or aggregate statement at the cursor with
`explain("executionStats")`. The line above the plan names the scan or index and
the documents and index keys it read. Like **Statement**, it does not see
variables of other statements.

**History** lists the latest scripts of the connection from the activity log and
opens one in a new tab. Scripts that the log had to shorten are not listed.

## Pasting mongosh queries

Both desktop engines accept the following forms in Query and Trusted Script
mode. The SQL view’s **Copy mongosh** output can be pasted directly.

```js
db.ai_uses.find({ active: true }, { owner: 1, _id: 0 }).limit(20).pretty();
db.getCollection("ai_uses").findOne({}, { owner: 1 }, { sort: { createdAt: -1 } });
db["name with-dots"].find();
db.app.logs.find(); // collection "app.logs"
db.getSiblingDB("archive").getCollection("logs").find();
```

A driver member or shell helper wins over a collection with the same name.
Use `db.getCollection("stats")` for a collision, including a method name in
a dotted path. Symbols, `then` and names beginning with `_` never trigger
collection lookup. Use `getCollection` for those string names too. After
`db.` the editor offers collections and inserts a quoted `getCollection`
call when needed.

The second argument of shell [find](https://www.mongodb.com/docs/manual/reference/method/db.collection.find/)
and [findOne](https://www.mongodb.com/docs/manual/reference/method/db.collection.findOne/)
is always the projection. Pass `null` to skip it and put options third.
`db.collection(name)` keeps the Node driver signatures, including its options
object in the second position.

```js
db.users.find({}, { name: 1 }, { limit: 5 });
db.collection("users").find({}, { projection: { name: 1 }, limit: 5 });
```

- Return a cursor to open the paged table. `pretty()` leaves that cursor
  intact. On a find cursor, `projection(fields)` sets the projection.
  [count()](https://www.mongodb.com/docs/manual/reference/method/cursor.count/)
  and `size()` include skip and limit. As in current mongosh, the old boolean
  argument to `count()` has no effect. `itcount()` consumes the remaining rows.
- `aggregate([stage, ...], options)` also accepts separate stages as
  `aggregate(stage1, stage2)`. Use the array form to supply options.
- `insert` accepts one document or an array. `update` accepts operators,
  an update pipeline or a single replacement. Use `{ multi: true }` for
  multiple matches and `{ upsert: true }` for upsert. `remove(filter)`
  deletes all matches. Pass `true` or `{ justOne: true }` to delete one.
  Legacy `save` inserts a document without an `_id` and replaces or upserts
  by `_id` otherwise. These operations return driver write results for
  the results panel and audit log.
- `findAndModify({ query, update, new: true })` returns the changed document.
  Omit `new` for the original or use `remove: true` instead of an update.
  Other helpers include `count`, `distinct`, `getIndexes()`, `stats(scale)`
  (the server’s `collStats` command), `renameCollection(name, dropTarget)`
  and `drop()`.
- `db.getName()`, `db.getCollectionNames()` and
  `db.getCollectionInfos(filter, options)` inspect the current database.
  `db.runCommand(command, options)` runs there and `db.adminCommand(command)`
  runs on `admin`. Both accept a document or a command name such as `"ping"`.
  Read-only connections allow only recognized read commands and reject
  writing pipelines, including `$out` and `$merge`.

- `use archive`, `show dbs`, `show collections`, `show users`, `show roles` and
  `show profile` work on a line of their own, outside blocks. A database name
  that starts with a digit needs `use("2024")`.
- `db.version()`, `hello()`, `hostInfo()`, `serverStatus()`, `currentOp(all)`,
  `killOp(id)`, `getUsers()`, `getRoles()` and `createView(name, source, pipeline)`
  wrap the server commands of the same purpose.
- Collections also have `dataSize()`, `storageSize()`, `totalIndexSize()`,
  `totalSize()`, `validate(full)`, `hideIndex(index)` and `unhideIndex(index)`.
- `collection.explain(verbosity)` offers `find`, `aggregate`, `count`,
  `distinct`, `update` and `remove`. Each returns the plan and changes nothing.
  Its `find` cannot be chained. Use `find().sort().explain()` instead.
- `EJSON`, `version()` and `sleep(milliseconds)` are global. Cancelling a
  script also ends its sleep.

These helpers do not emulate shell display formatting, legacy write-result
classes or positional boolean update flags.

## Parallel work

Use an explicit Promise combinator to start independent jobs together:

```js
const [active, archived] = Promise.all([
  users.countDocuments({ active: true }),
  users.countDocuments({ archived: true }),
]);
const records = Promise.all(ids.map(id => users.findOne({ _id: id })));
```

`Promise.allSettled`, `Promise.race`, and `Promise.any` also start their inputs
without serially waiting for them. Separate assignments remain sequential:

```js
const active = users.countDocuments({ active: true }); // finishes first
const archived = users.countDocuments({ archived: true });
```

Existing `async`, `await`, and `.then/.catch/.finally` scripts continue to work.
Uncaught failures stop subsequent statements. Rejections inside a `try` block
can be handled with ordinary `catch`; `finally` finishes before a function returns.

## Cursors and transactions

Iterate a cursor with `for...of`; MongoG uses its async iterator and closes it on
early exit. Returning a cursor still creates a paged result. Nothing calls
`toArray()` implicitly.

```js
for (const user of users.find({ active: true })) {
  users.updateOne({ _id: user._id }, { $set: { reviewed: true } });
}
users.find({ reviewed: true }); // paged result

const session = client.startSession();
try {
  session.withTransaction(() => {
    users.updateOne({ name: "Ada" }, { $set: { active: true } }, { session });
    users.updateOne({ name: "Grace" }, { $set: { active: true } }, { session });
  });
} finally {
  session.endSession();
}
```

Transactions require a MongoDB deployment that supports them and a callback
which returns a Promise (an awaited database operation in its execution path
provides one; an explicit `async` callback remains supported).

## Synchronous boundaries

Constructors, setters, synchronous generators, parameter defaults, class field
initializers, and `sort` comparators cannot suspend. A Promise result in these
contexts produces an explanatory error; obtain the value before entering the
context or move work to a normal helper. Purely synchronous comparators and
constructors continue to work.

Driver callbacks must actually consume their returned Promise. In particular,
`cursor.forEach` does not await an asynchronous callback. Use `for...of` for
callbacks that perform database work. This follows the distinction described in
[MongoDB shell scripting considerations](https://www.mongodb.com/docs/mongodb-shell/write-scripts/considerations/).

Cancellation is checked at automatic waits, calls and loop boundaries. User
`catch` blocks cannot swallow cancellation. Parallel operations stay registered
until their underlying promises settle, including losing `race` jobs and jobs
left by a rejected `all`. Cancellation acknowledgement does not claim that a
still-running driver operation has finished; the supervisor's hard-stop fallback
still applies to blocked operations and CPU-bound scripts.

The editor, saved scripts and history retain exactly the source you wrote. The
language worker uses a type-only virtual projection with source mappings, so
completions use resolved values and errors refer to the original code or selected
range. Formatting and code edits use the original source. Query policy and the
early read-only scan also inspect the original AST; the runtime driver-object
guard supplies in-app enforcement. Automatic await is not a security boundary
or a replacement for MongoDB authorization.
