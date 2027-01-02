<div align="center">

<img src="assets/mongog-icon.png" alt="MongoG app icon" width="112" height="112">

# MongoG: open-source MongoDB GUI

**A free MongoDB client for macOS, Windows and Linux.**<br>
Browse and edit documents, run mongosh-style scripts, and query collections with SQL.

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Quality](https://github.com/hamdiituu/mongog/actions/workflows/quality.yml/badge.svg)](https://github.com/hamdiituu/mongog/actions/workflows/quality.yml)
![Platforms: macOS, Windows, Linux](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-blue)

[Download](https://mongog.com/releases) · [Website](https://mongog.com) · [Features](#features) · [Build from source](#build-from-source) · [Contributing](#contributing)

</div>

MongoG is a desktop MongoDB GUI for developers who want a code editor and a data
browser in one window. It is built with Tauri, Rust, React and the Monaco editor,
and is released under the MIT license.

## Features

### Browse and edit MongoDB documents

- View results as a **table, tree or JSON**.
- Edit cells in place while keeping their BSON type. A document that changed
  on the server in the meantime is never overwritten.
- Filter by column or by the value of a cell, then open the filter as a query.
- Pin, hide and reorder columns, or expand embedded objects into columns.
- Copy documents and paste them into another collection.

### Write queries with autocomplete

- A Monaco query editor with MongoDB suggestions.
- Paste mongosh syntax such as `db.users.find()`, `show dbs` and `use`.
- Database calls wait automatically, so scripts do not need `await`.
- Run a selection, the whole script or only the statement at the cursor.
- See which index a query used with **Explain**.

### Query MongoDB with SQL (beta)

Write `SELECT`, `INSERT`, `UPDATE` and `DELETE` in MySQL syntax, including
`INNER` and `LEFT` joins and `GROUP BY`. MongoG translates them to MongoDB
queries. [See what is supported](docs/sql.md).

### Manage databases and collections

- Create, rename and empty databases and collections, and duplicate collections.
- Create, hide and remove indexes, and edit validation rules and views.
- Import **CSV and Excel** files, and export to **Excel, CSV or text**.
- Work with GridFS files and watch change streams.

### Stay organized and safe

- Open tabs side by side, each with the color of its connection.
- Save queries and notes, and find them again with global search.
- Mark a connection as read-only to refuse writes from MongoG.
- Passwords are encrypted with a key kept in the system credential store.

## Download

Get the latest version from **[mongog.com/releases](https://mongog.com/releases)**.

| Platform | Package |
|---|---|
| macOS 12 or later, Apple silicon and Intel | DMG, signed and notarized |
| Windows x64 | EXE installer, unsigned |
| Linux x64 | RPM |

Windows may show a SmartScreen warning because the installer is not signed. See
the [code signing policy](#code-signing-policy) for plans to sign it.

To uninstall, use **Settings > Apps** on Windows, move MongoG from Applications
to the Trash on macOS, or run `sudo rpm -e mongo-g` on Linux.

## Quick start

1. Install MongoG and choose **New Connection**.
2. Enter your MongoDB connection string, for example `mongodb://localhost:27017`.
3. Open a collection to browse its documents, or open a **Query** tab:

```js
const users = db.collection("users");
const user = users.findOne({ name: "Ada" });
print(user?.name);

db.orders.aggregate([
  { $match: { status: "open" } },
  { $group: { _id: "$customerId", total: { $sum: "$amount" } } },
]);
```

Learn more in the [query script guide](docs/query-scripts.md).

## Build from source

You need Node.js 22.13 or later, Rust 1.95 or later, and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/hamdiituu/mongog.git
cd mongog
npm install
npm run tauri dev
```

Create an installer for your system with `npm run tauri build`. Tests, packaging
and releases are covered in the [development guide](docs/development.md).

## FAQ

### Is MongoG free?

Yes. MongoG is free and open source under the MIT license.

### Is MongoG an alternative to MongoDB Compass?

Yes. Like Compass, it is a desktop GUI for browsing, querying and managing
MongoDB data. MongoG also runs multi-statement scripts and accepts SQL (beta).

### Does MongoG work with MongoDB Atlas?

MongoG accepts `mongodb://` and `mongodb+srv://` connection strings, which is the
format Atlas provides.

### Does MongoG send data anywhere?

MongoG connects to the MongoDB servers you add. It also contacts `mongog.com` to
check for updates, and sends a random installation ID with that request so
installations can be counted. The ID is not based on your hardware, and you can
turn it off in the Windows installer or in **Settings > About & updates**. Read
the [privacy policy](PRIVACY.md).

## Code signing policy

The Windows installer is not signed yet. MongoG plans to apply to the SignPath
Foundation program for open-source projects. Once it is accepted, this applies:

Free code signing provided by [SignPath.io](https://signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

- **Authors, reviewers and approvers:** [Hamdi Tuğ](https://github.com/hamdiituu)
- **Builds:** GitHub Actions builds every release from the source code in this
  repository. An approver confirms each signing request.
- **Privacy:** Read the [privacy policy](PRIVACY.md).

## Documentation

- [Query scripts](docs/query-scripts.md)
- [SQL support](docs/sql.md)
- [Viewing and editing results](docs/results.md)
- [Architecture](docs/architecture.md) and [Tauri backend](docs/tauri.md)
- [Security model](docs/security-model.md)

## Contributing

Bug reports, ideas and pull requests are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) before you start, and
[open an issue](https://github.com/hamdiituu/mongog/issues) to report a problem.
Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Hamdi Tuğ

MongoG is an independent project and is not affiliated with MongoDB, Inc.
